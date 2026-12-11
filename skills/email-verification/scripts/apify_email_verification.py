#!/usr/bin/env python3
"""Prepare and normalize independent Apify email-verification artifacts locally.

This tool has no network client and cannot run an Actor.
"""

import argparse
import csv
import hashlib
import json
import math
import re
import sys
from pathlib import Path
from urllib.parse import urlparse


QUALIFIED = {"qualified", "qualified_cui_unknown"}
EMAIL_PATTERN = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
OPERATION = "email_verification"
PROVIDER = "apify"
ENVIRONMENTS = {"development", "staging", "production"}


def clean(value):
    return str(value or "").strip()


def normalize_email(value):
    email = clean(value).lower()
    return email if EMAIL_PATTERN.fullmatch(email) else ""


def normalize_person_name(row):
    return re.sub(
        r"[^a-z0-9]+", "",
        f"{clean(row.get('first_name'))}{clean(row.get('last_name'))}".casefold(),
    )


def normalize_linkedin(value):
    value = clean(value)
    if not value:
        return ""
    parsed = urlparse(value if "://" in value else f"https://{value}")
    hostname = (parsed.hostname or "").lower()
    path = re.sub(r"/+", "/", parsed.path).rstrip("/").lower()
    if "linkedin.com" not in hostname or not path.startswith("/in/"):
        return ""
    return f"linkedin.com{path}"


def normalize_domain(value):
    value = clean(value).lower()
    if not value:
        return ""
    parsed = urlparse(value if "://" in value else f"https://{value}")
    host = (parsed.hostname or "").lower().rstrip(".")
    if host.startswith("www."):
        host = host[4:]
    return host if re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}", host) else ""


def parse_bool(value, field):
    normalized = clean(value).lower()
    if normalized in {"true", "1", "yes"}:
        return True
    if normalized in {"false", "0", "no"}:
        return False
    raise ValueError(f"{field} must be true or false")


def parse_optional_false_bool(value, field):
    if clean(value) == "":
        return False
    return parse_bool(value, field)


def load_json(path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def read_csv(path):
    with path.open(encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames is None:
            raise ValueError("candidate CSV requires a header")
        return reader.fieldnames, list(reader)


def parse_domain_set(row):
    raw = row.get("approved_company_domains_json")
    if clean(raw):
        try:
            values = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError("approved_company_domains_json must be valid JSON") from exc
        if not isinstance(values, list):
            raise ValueError("approved_company_domains_json must be an array")
    else:
        values = [row.get("validated_company_domain")]
    return sorted({domain for value in values if (domain := normalize_domain(value))})


def parse_provenance(row, field):
    raw = row.get(field)
    if raw is None or clean(raw) == "":
        return None, f"missing_{field}"
    try:
        values = json.loads(raw)
    except json.JSONDecodeError:
        return None, f"malformed_{field}"
    if not isinstance(values, list) or any(not isinstance(value, dict) for value in values):
        return None, f"invalid_{field}_structure"
    return values, ""


def has_selected_email_provenance(values, email):
    return any(
        isinstance(value, dict) and normalize_email(value.get("email")) == email
        for value in values
    )


def request_id(environment, campaign_slug, actor_id, build_id, email):
    return hashlib.sha256("\0".join([environment, campaign_slug, OPERATION, actor_id, build_id, email]).encode()).hexdigest()


def identity_review_reason(row):
    if clean(row.get("merge_status")).lower() == "review_required":
        return "merge_review_required"
    raw_flags = clean(row.get("conflict_flags_json"))
    if raw_flags:
        try:
            flags = json.loads(raw_flags)
        except json.JSONDecodeError:
            return "malformed_identity_conflict_flags"
        if not isinstance(flags, list) or any(not isinstance(flag, str) for flag in flags):
            return "invalid_identity_conflict_flags_structure"
        if {"person_name_conflict", "person_identity_conflict"}.intersection(flags):
            return "person_identity_conflict"
    return ""


def duplicate_identity_is_safe(primary, duplicate):
    if identity_review_reason(primary) or identity_review_reason(duplicate):
        return False
    primary_linkedin = normalize_linkedin(primary.get("linkedin_url"))
    duplicate_linkedin = normalize_linkedin(duplicate.get("linkedin_url"))
    primary_name = normalize_person_name(primary)
    duplicate_name = normalize_person_name(duplicate)
    if primary_linkedin and duplicate_linkedin:
        return primary_linkedin == duplicate_linkedin and (
            not primary_name or not duplicate_name or primary_name == duplicate_name
        )
    return bool(
        clean(primary.get("merge_status")).lower() == "merged"
        and clean(duplicate.get("merge_status")).lower() == "merged"
        and primary_name and primary_name == duplicate_name
    )


def prepare(args):
    if args.actor_id != "account56/email-verifier":
        raise ValueError("unreviewed verification actor")
    fieldnames, rows = read_csv(args.input)
    required = {
        "source_key", "qualification_status", "suppressed", "employment_validation_status",
        "current_company_requalification_required", "email_route", "selected_email_provenance_json",
    }
    missing = sorted(required - set(fieldnames))
    if missing:
        raise ValueError("missing candidate columns: " + ", ".join(missing))
    eligible, excluded, duplicates, duplicate_review, integrity_blocked = [], [], [], [], []
    by_email = {}
    seen_sources = set()
    for row in rows:
        source_key = clean(row.get("source_key"))
        if not source_key or source_key in seen_sources:
            raise ValueError("source_key must be non-blank and unique")
        seen_sources.add(source_key)
        reason = None
        if clean(row.get("qualification_status")).lower() not in QUALIFIED:
            reason = "qualification_not_eligible"
        elif parse_bool(row.get("suppressed"), "suppressed"):
            reason = "suppressed"
        # `not_checked`: the source gave no LinkedIn link to check the job against. The email
        # must still belong to the company the source named (the approved domain set below).
        elif clean(row.get("employment_validation_status")).lower() not in ("confirmed", "not_checked"):
            reason = "employment_not_confirmed"
        elif parse_optional_false_bool(row.get("current_company_requalification_required"), "current_company_requalification_required"):
            reason = "current_company_requalification_required"
        elif clean(row.get("email_route")) != "email_verification":
            reason = "email_route_not_eligible"
        email = normalize_email(row.get("selected_work_email") or row.get("email"))
        domains = parse_domain_set(row)
        candidate_provenance, candidate_provenance_error = parse_provenance(row, "candidate_email_provenance_json")
        selected_provenance, selected_provenance_error = parse_provenance(row, "selected_email_provenance_json")
        row_identity_error = identity_review_reason(row)
        if reason is None and not email:
            reason = "missing_work_email"
        if reason is None and candidate_provenance_error:
            reason = candidate_provenance_error
            integrity_blocked.append({"source_key": source_key, "reason": reason})
        if reason is None and selected_provenance_error:
            reason = selected_provenance_error
            integrity_blocked.append({"source_key": source_key, "reason": reason})
        if reason is None and not has_selected_email_provenance(selected_provenance, email):
            reason = "missing_or_invalid_email_provenance"
            integrity_blocked.append({"source_key": source_key, "reason": reason})
        if reason is None and row_identity_error:
            reason = row_identity_error
            integrity_blocked.append({"source_key": source_key, "reason": reason})
        if reason is None and (not domains or email.rsplit("@", 1)[1] not in domains):
            reason = "email_domain_not_approved"
        if reason:
            excluded.append({"source_key": source_key, "reason": reason})
            continue
        if email in by_email:
            primary = by_email[email]
            if duplicate_identity_is_safe(primary["candidate"], row):
                duplicates.append({"source_key": source_key, "email": email, "duplicate_of": primary["source_key"]})
            else:
                duplicate_review.append({
                    "source_key": source_key, "email": email,
                    "duplicate_of": primary["source_key"], "reason": "duplicate_email_person_identity_unresolved",
                })
            continue
        key = request_id(args.environment, args.campaign_slug, args.actor_id, args.build_id, email)
        item = {"source_key": source_key, "email": email, "approved_company_domains": domains, "request_id": key}
        by_email[email] = {**item, "candidate": row}
        eligible.append(item)
    estimated_max_cost = round(args.actor_start_cost_usd + len(eligible) * args.max_cost_per_email_usd, 6) if eligible else 0
    blocked = (
        bool(integrity_blocked) or bool(duplicate_review) or len(eligible) > args.max_records
        or estimated_max_cost > args.max_total_charge_usd
    )
    manifest = {
        "schema_version": 2, "environment": args.environment,
        "campaign_slug": args.campaign_slug, "provider": PROVIDER,
        "actor_id": args.actor_id, "build_id": args.build_id, "operation": OPERATION,
        "network_calls_enabled": False, "status": "blocked" if blocked else "ready",
        "input_candidates": len(rows), "requested_count": len(eligible),
        "record_cap": args.max_records, "max_total_charge_usd": args.max_total_charge_usd,
        "estimated_max_cost_usd": estimated_max_cost,
        "actor_input": {"emails": [item["email"] for item in eligible]},
        "eligible": eligible, "excluded": excluded, "duplicates": duplicates,
        "duplicate_review": duplicate_review,
        "duplicate_paid_request_contract": "Convex providerRuns owns deterministic request reuse. Attempted or uncertain requests must be reviewed and never blindly repeated.",
        "integrity_blocked": integrity_blocked,
    }
    write_json(args.output, manifest)
    print(json.dumps({
        "status": manifest["status"], "requested_count": len(eligible), "excluded": len(excluded),
        "duplicates": len(duplicates), "duplicate_review": len(duplicate_review),
        "integrity_blocked": len(integrity_blocked),
    }))
    return 2 if blocked else 0


def classify(response, expected_email, approved_domains):
    """Fail closed on the pinned Million Verifier result contract."""
    if not isinstance(response, dict):
        return "unknown", "malformed_response"
    email = normalize_email(response.get("email"))
    if email != expected_email or email.rsplit("@", 1)[-1] not in approved_domains:
        return "unknown", "response_identity_mismatch"
    result = clean(response.get("result")).lower()
    codes = {"ok": 1, "catch_all": 2, "unknown": 3, "error": 4, "disposable": 5, "invalid": 6}
    if result not in codes or type(response.get("resultcode")) is not int or response["resultcode"] != codes[result]:
        return "unknown", "result_code_mismatch"
    if result == "invalid" or result == "disposable":
        return "invalid", ""
    if result == "catch_all":
        return "risky", ""
    if result in {"unknown", "error"}:
        return "unknown", clean(response.get("subresult")) or result
    if not isinstance(response.get("free"), bool) or not isinstance(response.get("role"), bool):
        return "unknown", "missing_or_invalid_flag"
    if response["free"] or response["role"]:
        return "risky", "free_or_role_address"
    if clean(response.get("didyoumean")) or clean(response.get("error")):
        return "unknown", "verification_correction_or_error"
    if clean(response.get("quality")).lower() != "good" or clean(response.get("subresult")).lower() != "ok":
        return "unknown", "positive_result_not_confirmed"
    return "safe", ""


def normalize(args):
    fieldnames, candidates = read_csv(args.candidates)
    candidate_by_source = {clean(row.get("source_key")): row for row in candidates}
    manifest = load_json(args.manifest)
    if manifest.get("status") != "ready" or manifest.get("operation") != OPERATION:
        raise ValueError("verification manifest is not ready")
    if manifest.get("actor_id") != "account56/email-verifier":
        raise ValueError("unreviewed verification actor")
    if manifest.get("environment") != args.environment:
        raise ValueError("verification manifest environment mismatch")
    responses = load_json(args.responses)
    if not isinstance(responses, list):
        raise ValueError("responses must be a JSON array")
    response_by_email = {}
    malformed = []
    for response in responses:
        email = normalize_email(response.get("email")) if isinstance(response, dict) else ""
        if not email:
            malformed.append(response)
            continue
        if email in response_by_email:
            raise ValueError(f"duplicate response email: {email}")
        response_by_email[email] = response
    expected = {item["email"] for item in manifest.get("eligible", [])}
    unexpected = sorted(set(response_by_email) - expected)
    if unexpected:
        raise ValueError("unexpected response emails: " + ", ".join(unexpected))
    output, counts = [], {"safe": 0, "risky": 0, "invalid": 0, "unknown": 0}
    requires_review = bool(malformed)
    primary_rows = {}
    for item in manifest.get("eligible", []):
        candidate = candidate_by_source.get(item["source_key"])
        if candidate is None:
            raise ValueError(f"manifest candidate not found: {item['source_key']}")
        current_email = normalize_email(candidate.get("selected_work_email") or candidate.get("email"))
        current_domains = parse_domain_set(candidate)
        candidate_provenance, candidate_provenance_error = parse_provenance(candidate, "candidate_email_provenance_json")
        selected_provenance, selected_provenance_error = parse_provenance(candidate, "selected_email_provenance_json")
        integrity_reason = (
            candidate_provenance_error or selected_provenance_error or identity_review_reason(candidate)
            or ("candidate_email_changed_after_manifest" if current_email != item["email"] else "")
            or ("approved_domains_changed_after_manifest" if current_domains != item["approved_company_domains"] else "")
            or ("missing_or_invalid_email_provenance" if not has_selected_email_provenance(selected_provenance or [], item["email"]) else "")
        )
        response = response_by_email.get(item["email"])
        if integrity_reason:
            classification, reason = "unknown", integrity_reason
        else:
            classification, reason = classify(response, item["email"], set(item["approved_company_domains"])) if response else ("unknown", "missing_response")
        requires_review = requires_review or bool(reason)
        counts[classification] += 1
        evidence_fields = {"quality", "result", "resultcode", "subresult", "free", "role", "didyoumean", "error"}
        evidence = {key: response.get(key) for key in sorted(evidence_fields)} if isinstance(response, dict) else {}
        row = {
            **candidate,
            "verification_provider": PROVIDER,
            "verification_environment": args.environment,
            "verification_actor_id": manifest["actor_id"],
            "verification_build_id": manifest["build_id"],
            "verification_run_id": args.run_id,
            "verification_dataset_id": args.dataset_id,
            "verification_request_id": item["request_id"],
            "verification_status_raw": clean(response.get("result")) if isinstance(response, dict) else "",
            "verification_status": classification,
            "verification_evidence_json": json.dumps(evidence, sort_keys=True),
            "verified_at": args.verified_at,
            "verification_review_reason": reason,
            "deployable_verification": str(classification == "safe"),
            "verification_reused_from_source_key": "",
        }
        output.append(row)
        primary_rows[item["source_key"]] = row
    for duplicate in manifest.get("duplicates", []):
        source = primary_rows.get(duplicate.get("duplicate_of"))
        candidate = candidate_by_source.get(duplicate.get("source_key"))
        source_candidate = candidate_by_source.get(duplicate.get("duplicate_of"))
        if source is None or source_candidate is None or candidate is None:
            raise ValueError("duplicate manifest candidate not found")
        if not duplicate_identity_is_safe(source_candidate, candidate):
            output.append({
                **candidate,
                "verification_provider": PROVIDER,
                "verification_environment": args.environment,
                "verification_actor_id": manifest["actor_id"],
                "verification_build_id": manifest["build_id"],
                "verification_run_id": args.run_id,
                "verification_dataset_id": args.dataset_id,
                "verification_request_id": source["verification_request_id"],
                "verification_status_raw": "",
                "verification_status": "unknown",
                "verification_evidence_json": "{}",
                "verified_at": args.verified_at,
                "verification_review_reason": "duplicate_identity_changed_after_manifest",
                "deployable_verification": "False",
                "verification_reused_from_source_key": "",
            })
            counts["unknown"] += 1
            requires_review = True
        else:
            output.append({**candidate, **{key: value for key, value in source.items() if key.startswith("verification_") or key in {"verified_at", "deployable_verification"}}, "verification_reused_from_source_key": duplicate["duplicate_of"]})
    extra = [
        "verification_provider", "verification_environment", "verification_actor_id", "verification_build_id", "verification_run_id",
        "verification_dataset_id", "verification_request_id",
        "verification_status_raw", "verification_status", "verification_evidence_json", "verified_at",
        "verification_review_reason", "deployable_verification", "verification_reused_from_source_key",
    ]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames + [field for field in extra if field not in fieldnames], extrasaction="ignore")
        writer.writeheader()
        writer.writerows(output)
    summary = {
        "schema_version": 2, "environment": args.environment,
        "provider": PROVIDER, "actor_id": manifest["actor_id"],
        "build_id": manifest["build_id"], "provider_run_id": args.run_id,
        "provider_dataset_id": args.dataset_id, "operation": OPERATION,
        "status": "requires_review" if requires_review else "normalized", "verification_requested": len(manifest.get("eligible", [])),
        "responses_received": len(response_by_email), "candidate_rows_written": len(output), "classifications": counts,
        "verified_at": args.verified_at,
    }
    write_json(args.summary, summary)
    print(json.dumps(summary))
    return 3 if requires_review else 0


def parser():
    value = argparse.ArgumentParser(description=__doc__)
    commands = value.add_subparsers(dest="command", required=True)
    prepare_parser = commands.add_parser("prepare")
    prepare_parser.add_argument("--input", required=True, type=Path)
    prepare_parser.add_argument("--output", required=True, type=Path)
    prepare_parser.add_argument("--environment", required=True, choices=sorted(ENVIRONMENTS))
    prepare_parser.add_argument("--campaign-slug", required=True)
    prepare_parser.add_argument("--actor-id", default="account56/email-verifier")
    prepare_parser.add_argument("--build-id", required=True)
    prepare_parser.add_argument("--max-records", required=True, type=int)
    prepare_parser.add_argument("--max-total-charge-usd", required=True, type=float)
    prepare_parser.add_argument("--max-cost-per-email-usd", required=True, type=float)
    prepare_parser.add_argument("--actor-start-cost-usd", default=0.0001, type=float)
    prepare_parser.set_defaults(handler=prepare)
    normalize_parser = commands.add_parser("normalize")
    normalize_parser.add_argument("--candidates", required=True, type=Path)
    normalize_parser.add_argument("--manifest", required=True, type=Path)
    normalize_parser.add_argument("--responses", required=True, type=Path)
    normalize_parser.add_argument("--output", required=True, type=Path)
    normalize_parser.add_argument("--summary", required=True, type=Path)
    normalize_parser.add_argument("--environment", required=True, choices=sorted(ENVIRONMENTS))
    normalize_parser.add_argument("--verified-at", required=True, type=int)
    normalize_parser.add_argument("--run-id", required=True)
    normalize_parser.add_argument("--dataset-id", required=True)
    normalize_parser.set_defaults(handler=normalize)
    return value


def main():
    args = parser().parse_args()
    for name in ("max_records", "max_total_charge_usd", "max_cost_per_email_usd", "actor_start_cost_usd"):
        if hasattr(args, name) and (not math.isfinite(getattr(args, name)) or getattr(args, name) < 0):
            raise ValueError(f"{name} must be finite and non-negative")
    if hasattr(args, "verified_at") and args.verified_at <= 0:
        raise ValueError("verified_at must be a positive Unix-millisecond timestamp")
    return args.handler(args)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"apify_email_verification: {exc}", file=sys.stderr)
        sys.exit(1)
