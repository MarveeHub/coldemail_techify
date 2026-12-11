#!/usr/bin/env python3
"""Normalize an Apify JSON or JSONL dataset with an explicit field mapping."""

import argparse
import csv
from datetime import datetime, timezone
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlparse


CANONICAL_FIELDS = [
    "source_id",
    "email",
    "personal_email_raw",
    "first_name",
    "last_name",
    "full_name",
    "job_title",
    "headline",
    "seniority_level",
    "functional_level",
    "linkedin_url",
    "mobile_phone_raw",
    "company_name",
    "company_domain",
    "company_website",
    "company_linkedin_url",
    "company_linkedin_uid",
    "company_phone_raw",
    "city",
    "region",
    "country",
    "company_city",
    "company_region",
    "company_country",
    "company_postal_code",
    "company_full_address",
    "company_employee_count_raw",
    "company_employee_count_min",
    "company_employee_count_max",
    "company_revenue_raw",
    "company_revenue_clean_raw",
    "company_revenue_usd_min",
    "company_revenue_usd_max",
    "industry",
    "company_description",
    "keywords",
    "company_technologies_raw",
    "company_founded_year_raw",
    "company_total_funding_raw",
    "company_total_funding_clean_raw",
    "company_industries_raw",
    "company_sic_raw",
    "naics_code",
    "sam_uei",
    "sam_registration_source_url",
    "defense_relationship_type",
    "defense_exposure_evidence",
    "defense_exposure_source_url",
    "company_independence_status",
    "company_independence_evidence",
    "source_title_evidence_status",
    "cui_status",
    "cui_evidence",
    "cui_source_url",
    "intent_signals",
    "evidence_observed_at",
]

CUI_STATUSES = {"confirmed", "strong_indicator", "unknown", "confirmed_no"}
NUMERIC_FIELDS = {
    "company_employee_count_min",
    "company_employee_count_max",
    "company_revenue_usd_min",
    "company_revenue_usd_max",
}
NUMERIC_PATTERN = re.compile(r"^-?(?:0|[1-9]\d*)(?:\.\d+)?$")


def load_records(path: Path):
    text = path.read_text(encoding="utf-8")
    if not text.strip():
        return []
    if path.suffix.lower() == ".jsonl":
        return [json.loads(line) for line in text.splitlines() if line.strip()]
    value = json.loads(text)
    if isinstance(value, list):
        return value
    if isinstance(value, dict) and isinstance(value.get("items"), list):
        return value["items"]
    raise ValueError("input JSON must be an array or an object containing an items array")


def lookup(record, path):
    value = record
    for part in path.split("."):
        if not isinstance(value, dict) or part not in value:
            return ""
        value = value[part]
    if value is None:
        return ""
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, sort_keys=True)
    return str(value).strip()


def mapped_value(record, paths):
    if isinstance(paths, str):
        paths = [paths]
    for path in paths:
        value = lookup(record, path)
        if value:
            return value
    return ""


def normalized_number(value, field):
    """Retain exact numbers and explicit employee ranges; never infer prose values."""
    if not value:
        return ""
    if NUMERIC_PATTERN.fullmatch(value):
        number = float(value)
        return str(int(number)) if number.is_integer() else str(number)
    if field.startswith("company_employee_count_"):
        match = re.fullmatch(r"\s*([0-9][0-9,]*)\s*[-–]\s*([0-9][0-9,]*)\s*(?:employees?)?\s*", value, re.I)
        if match:
            start, end = (int(part.replace(",", "")) for part in match.groups())
            if start <= end:
                return str(start if field.endswith("_min") else end)
    return ""


def normalized_timestamp(value):
    """Convert a numeric or ISO-8601 evidence time to Unix milliseconds."""
    if not value:
        return ""
    if NUMERIC_PATTERN.fullmatch(value):
        number = float(value)
        milliseconds = number * 1000 if abs(number) < 100_000_000_000 else number
        return str(int(milliseconds))
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("evidence_observed_at must be numeric or ISO-8601") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return str(int(parsed.timestamp() * 1000))


def normalized_domain_from_website(value):
    """Derive only a syntactically clear hostname; never guess from arbitrary text."""
    if not value:
        return ""
    candidate = value if "://" in value else f"https://{value}"
    parsed = urlparse(candidate)
    hostname = (parsed.hostname or "").lower().rstrip(".")
    if hostname.startswith("www."):
        hostname = hostname[4:]
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}", hostname):
        return ""
    return hostname


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--mapping", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--actor-id", required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--dataset-id", required=True)
    args = parser.parse_args()

    mapping = json.loads(args.mapping.read_text(encoding="utf-8"))
    mapping_actor_id = mapping.get("actor_id")
    if mapping_actor_id is not None and mapping_actor_id != args.actor_id:
        raise ValueError("mapping actor_id does not match --actor-id")
    fields = mapping.get("fields")
    if not isinstance(fields, dict) or "source_id" not in fields:
        raise ValueError("mapping.fields.source_id is required")
    unknown = sorted(set(fields) - set(CANONICAL_FIELDS))
    if unknown:
        raise ValueError("unknown canonical fields: " + ", ".join(unknown))
    observed_fields = mapping.get("observed_output_fields")
    if observed_fields is not None:
        if not isinstance(observed_fields, list) or not all(isinstance(field, str) for field in observed_fields):
            raise ValueError("observed_output_fields must be an array of strings")
        observed = set(observed_fields)
        mapped_paths = {
            path
            for paths in fields.values()
            for path in ([paths] if isinstance(paths, str) else paths)
        }
        invented = sorted(mapped_paths - observed)
        if invented:
            raise ValueError("mapping paths not present in observed_output_fields: " + ", ".join(invented))

    rows = []
    seen = set()
    rejected = 0
    for record in load_records(args.input):
        if not isinstance(record, dict):
            rejected += 1
            continue
        row = {field: mapped_value(record, fields.get(field, [])) for field in CANONICAL_FIELDS}
        row["email"] = row["email"].lower()
        row["company_domain"] = row["company_domain"].lower()
        if not row["company_domain"]:
            row["company_domain"] = normalized_domain_from_website(row["company_website"])
        for field in NUMERIC_FIELDS:
            row[field] = normalized_number(row[field], field)
        row["evidence_observed_at"] = normalized_timestamp(row["evidence_observed_at"])
        row["cui_status"] = row["cui_status"].lower() or "unknown"
        if row["cui_status"] not in CUI_STATUSES:
            raise ValueError("invalid cui_status: " + row["cui_status"])
        source_id = row["source_id"]
        if not source_id or source_id in seen:
            rejected += 1
            continue
        seen.add(source_id)
        # A client's own file is named `import:<label>`; its people keep that as their source.
        imported = args.actor_id.startswith("import:")
        row.update({
            "source": "import" if imported else "apify",
            "source_key": f"{args.actor_id}:{source_id}" if imported else f"apify:{args.actor_id}:{source_id}",
            "apify_actor_id": args.actor_id,
            "apify_run_id": args.run_id,
            "apify_dataset_id": args.dataset_id,
        })
        rows.append(row)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    columns = ["source", "source_key", "apify_actor_id", "apify_run_id", "apify_dataset_id", *CANONICAL_FIELDS]
    with args.output.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=columns)
        writer.writeheader()
        writer.writerows(rows)

    print(json.dumps({"written": len(rows), "rejected_or_duplicate": rejected, "output": str(args.output)}))
    return 0 if rows else 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"normalize_apify: {exc}", file=sys.stderr)
        sys.exit(1)
