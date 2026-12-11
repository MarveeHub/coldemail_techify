#!/usr/bin/env python3
"""Apply Harvest identity, current-employment, and current-role validation locally."""

import argparse
import csv
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlparse


OUTPUT_FIELDS = [
    "first_name_trusted",
    "sourced_email",
    "sourced_job_title",
    "sourced_company_name",
    "sourced_company_domain",
    "sourced_company_linkedin_url",
    "sourced_company_linkedin_uid",
    "employment_validation_status",
    "employment_review_status",
    "employment_reason_codes_json",
    "harvest_profile_id",
    "harvest_profile_url",
    "harvest_artifact_path",
    "validated_job_title",
    "validated_company_name",
    "validated_company_domain",
    "validated_company_linkedin_url",
    "validated_company_id",
    "validated_title_gate_status",
    "validated_title_reason_code",
    "current_company_requalification_required",
    "candidate_email_provenance_json",
    "selected_work_email",
    "selected_email_provenance_json",
    "email_route",
]


def clean(value):
    return str(value or "").strip()


def normalized_email(value):
    value = clean(value).lower()
    return value if re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", value) else ""


def email_domain(value):
    email = normalized_email(value)
    return email.rsplit("@", 1)[1] if email else ""


def normalized_domain(value):
    value = clean(value).lower()
    if not value:
        return ""
    parsed = urlparse(value if "://" in value else f"https://{value}")
    host = (parsed.hostname or "").lower().rstrip(".")
    if host.startswith("www."):
        host = host[4:]
    return host if re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}", host) else ""


def normalized_linkedin(value):
    value = clean(value)
    if not value:
        return ""
    parsed = urlparse(value if "://" in value else f"https://{value}")
    host = (parsed.hostname or "").lower()
    path = re.sub(r"/+", "/", parsed.path).rstrip("/").lower()
    return f"linkedin.com{path}" if "linkedin.com" in host and path else ""


def normalized_name(value):
    return re.sub(r"[^a-z0-9]+", "", clean(value).lower())


def words(value):
    return [part for part in re.findall(r"[a-z]+", clean(value).casefold()) if len(part) > 1]


def normalized_phrase(value):
    return " ".join(words(value))


def load_json_records(path):
    value = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(value, list):
        return value
    if isinstance(value, dict) and isinstance(value.get("items"), list):
        return value["items"]
    raise ValueError("Harvest JSON must be an array or an object containing items")


def as_list(value):
    if isinstance(value, list):
        return value
    if isinstance(value, dict):
        return [value]
    return []


def original_query_url(value):
    if isinstance(value, str):
        return normalized_linkedin(value)
    if isinstance(value, dict):
        for key in ("linkedinUrl", "url", "query"):
            result = normalized_linkedin(value.get(key))
            if result:
                return result
    return ""


def harvest_company_domains(record):
    domains = set()
    for item in as_list(record.get("companyWebsites")):
        if not isinstance(item, dict):
            continue
        domain = normalized_domain(item.get("domain") or item.get("url"))
        if domain:
            domains.add(domain)
    return sorted(domains)


def position_company(position, fallback_domains=()):
    company = position.get("company") if isinstance(position.get("company"), dict) else {}
    return {
        "name": clean(position.get("companyName") or company.get("name")),
        "linkedin": clean(position.get("companyLinkedinUrl") or company.get("linkedinUrl")),
        "id": clean(position.get("companyId") or company.get("id")),
        "domain": normalized_domain(company.get("website")) or (fallback_domains[0] if len(fallback_domains) == 1 else ""),
        "employee_count": company.get("employeeCount"),
        "employee_range": company.get("employeeCountRange"),
        "description": clean(company.get("description")),
        "industries": company.get("industries"),
        "specialities": company.get("specialities"),
        "location": company.get("location"),
    }


def raw_value(value):
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, sort_keys=True)
    return clean(value)


def source_identity(row):
    return {
        "name": clean(row.get("company_name")),
        "linkedin": normalized_linkedin(row.get("company_linkedin_url")),
        "id": clean(row.get("company_linkedin_uid")),
        "domain": normalized_domain(row.get("company_domain") or row.get("company_website")),
    }


def person_identity_conflict(row, record):
    source_linkedin = normalized_linkedin(row.get("linkedin_url"))
    harvested_linkedin = normalized_linkedin(record.get("linkedinUrl"))
    queried_linkedin = original_query_url(record.get("originalQuery"))
    if (
        source_linkedin and harvested_linkedin and source_linkedin != harvested_linkedin
        and source_linkedin != queried_linkedin
    ):
        return True
    source_first = normalized_name(row.get("first_name"))
    source_last = normalized_name(row.get("last_name"))
    harvested_first = normalized_name(record.get("firstName"))
    harvested_last = normalized_name(record.get("lastName"))
    return bool(
        source_first and source_last and harvested_first and harvested_last
        and (source_first != harvested_first or source_last != harvested_last)
    )


def corroborated_first_name(row, record):
    """Trust a sourced name only when the matched profile confirms the same person."""
    source_profile = normalized_linkedin(row.get("linkedin_url"))
    harvested_profile = normalized_linkedin(record.get("linkedinUrl"))
    profile_matches = source_profile and (
        source_profile == harvested_profile
        or (not harvested_profile and source_profile == original_query_url(record.get("originalQuery")))
    )
    source_first = normalized_name(row.get("first_name"))
    source_last = normalized_name(row.get("last_name"))
    return bool(
        profile_matches and source_first and source_last
        and source_first == normalized_name(record.get("firstName"))
        and source_last == normalized_name(record.get("lastName"))
    )


def match_strength(source, current):
    if source["id"] and current["id"] and source["id"] == current["id"]:
        return "strong"
    if source["linkedin"] and normalized_linkedin(current["linkedin"]) == source["linkedin"]:
        return "strong"
    if source["domain"] and current["domain"] == source["domain"]:
        return "strong"
    if normalized_name(source["name"]) and normalized_name(source["name"]) == normalized_name(current["name"]):
        return "name_only"
    return "none"


def end_date_review_reason(value):
    """Return None only for values explicitly compatible with a current role."""
    if value is None:
        return None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        return None if text.casefold() == "present" else "current_position_has_end_date"
    if isinstance(value, dict):
        if set(value) == {"text"} and isinstance(value.get("text"), str):
            text = value["text"].strip()
            if text.casefold() == "present":
                return None
            if text:
                return "current_position_has_end_date"
        return "current_position_end_date_ambiguous"
    return "current_position_end_date_ambiguous"


def parse_email_provenance(row):
    try:
        value = json.loads(row.get("candidate_email_provenance_json") or "[]")
    except json.JSONDecodeError:
        return []
    return value if isinstance(value, list) else []


def choose_source_email(row, current_domain):
    entries = parse_email_provenance(row)
    candidates = []
    for entry in entries:
        email = normalized_email(entry.get("email"))
        state = "candidate" if email and current_domain and email_domain(email) == current_domain else "rejected"
        reason = "current_company_domain_match" if state == "candidate" else "old_or_mismatched_company_email"
        updated = {**entry, "email": email, "state": state, "reason": reason}
        candidates.append(updated)

    usable = {}
    for entry in candidates:
        if entry["state"] == "candidate" and entry["email"]:
            usable.setdefault(entry["email"], []).append(entry)
    if len(usable) == 1:
        selected = next(iter(usable))
        for entry in candidates:
            if entry["email"] == selected and entry["state"] == "candidate":
                entry["state"] = "selected"
        return candidates, selected, usable[selected], "email_verification"
    if len(usable) > 1:
        return candidates, "", [], "blocked_email_review"
    return candidates, "", [], "needs_email_enrichment"


def title_has_authorized_role(value, contacts):
    components = re.split(contacts["compound_separators_pattern"], clean(value).casefold())
    patterns = contacts["authorized_role_component_patterns"]
    return any(
        any(re.fullmatch(pattern, normalized_phrase(component), re.I) for pattern in patterns)
        for component in components if normalized_phrase(component)
    )


def current_title_gate(value, contacts):
    title = normalized_phrase(value)
    if title_has_authorized_role(value, contacts):
        return "continue", "current_title_qualified"
    if any(re.fullmatch(pattern, title, re.I) for pattern in contacts.get("ambiguous_scope_patterns", [])):
        return "continue_provisionally", "current_title_scope_ambiguous"
    if any(re.fullmatch(pattern, title, re.I) for pattern in contacts.get("reliable_non_target_patterns", [])):
        return "reject", "current_title_non_target"
    if not title or any(
        f" {normalized_phrase(term)} " in f" {title} "
        for term in contacts.get("ambiguous_title_terms", []) if normalized_phrase(term)
    ):
        return "continue_provisionally", "current_title_missing_or_ambiguous"
    return "reject", "current_title_non_target"


def companies_same(left, right):
    strong_fields = ("id", "linkedin", "domain")
    for field in strong_fields:
        if left[field] and right[field] and left[field] != right[field]:
            return False
    if any(left[field] and left[field] == right[field] for field in strong_fields):
        return True
    return bool(normalized_name(left["name"]) and normalized_name(left["name"]) == normalized_name(right["name"]))


def current_roles(record):
    roles = []
    issues = []
    seen = set()
    for collection in ("currentPosition", "experience"):
        for position in as_list(record.get(collection)):
            if not isinstance(position, dict):
                continue
            end_reason = end_date_review_reason(position.get("endDate"))
            if end_reason:
                if collection == "currentPosition" or end_reason.endswith("ambiguous"):
                    issues.append(end_reason)
                continue
            company = position_company(position, harvest_company_domains(record))
            signature = (
                normalized_phrase(position.get("position")), company["id"],
                normalized_linkedin(company["linkedin"]), company["domain"], normalized_name(company["name"]),
            )
            if signature in seen:
                continue
            seen.add(signature)
            roles.append((position, company))
    return roles, sorted(set(issues))


def group_current_roles(roles):
    groups = []
    for role in roles:
        for group in groups:
            if companies_same(role[1], group[0][1]):
                group.append(role)
                break
        else:
            groups.append([role])
    return groups


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--candidates", required=True, type=Path)
    parser.add_argument("--harvest-results", required=True, type=Path)
    parser.add_argument("--mapping", required=True, type=Path)
    parser.add_argument("--source-config", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--review-output", required=True, type=Path)
    args = parser.parse_args()

    mapping = json.loads(args.mapping.read_text(encoding="utf-8"))
    if mapping.get("actor_id") != "harvestapi/linkedin-profile-scraper":
        raise ValueError("Harvest mapping actor_id mismatch")
    observed = set(mapping.get("observed_output_fields", []))
    required = {"id", "linkedinUrl", "currentPosition", "emails", "originalQuery"}
    if not required.issubset(observed):
        raise ValueError("Harvest mapping is missing required observed fields")
    source_config = json.loads(args.source_config.read_text(encoding="utf-8"))
    contacts = source_config.get("cheap_qualification", {}).get("contacts")
    if not isinstance(contacts, dict):
        raise ValueError("source config cheap_qualification.contacts is required")
    if not isinstance(contacts.get("authorized_role_component_patterns"), list):
        raise ValueError("source config authorized title patterns are required")
    re.compile(contacts["compound_separators_pattern"])
    for field in ("authorized_role_component_patterns", "ambiguous_scope_patterns", "reliable_non_target_patterns"):
        for pattern in contacts.get(field, []):
            re.compile(pattern)

    harvest = load_json_records(args.harvest_results)
    by_profile = {}
    for record in harvest:
        if not isinstance(record, dict):
            continue
        for key in (normalized_linkedin(record.get("linkedinUrl")), original_query_url(record.get("originalQuery"))):
            if key:
                by_profile[key] = record

    with args.candidates.open(encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        input_fields = reader.fieldnames or []
        candidates = list(reader)

    output, reviews = [], []
    for row in candidates:
        record = by_profile.get(normalized_linkedin(row.get("linkedin_url")))
        reasons = []
        result = dict(row)
        result.update({field: "" for field in OUTPUT_FIELDS})
        result["first_name_trusted"] = "false"
        result["sourced_email"] = row.get("email", "")
        result["sourced_job_title"] = row.get("job_title", "")
        result["sourced_company_name"] = row.get("company_name", "")
        result["sourced_company_domain"] = row.get("company_domain", "")
        result["sourced_company_linkedin_url"] = row.get("company_linkedin_url", "")
        result["sourced_company_linkedin_uid"] = row.get("company_linkedin_uid", "")
        result["candidate_email_provenance_json"] = row.get("candidate_email_provenance_json", "[]")
        result["harvest_artifact_path"] = str(args.harvest_results)
        if record is None:
            result.update({
                "email": "",
                "employment_validation_status": "unresolved",
                "employment_review_status": "required",
                "employment_reason_codes_json": json.dumps(["profile_not_found"]),
                "email_route": "blocked_employment_review",
            })
            output.append(result)
            reviews.append(result)
            continue

        result["harvest_profile_id"] = clean(record.get("id") or record.get("publicIdentifier"))
        result["harvest_profile_url"] = clean(record.get("linkedinUrl"))
        if person_identity_conflict(row, record):
            result.update({
                "email": "",
                "employment_validation_status": "unresolved",
                "employment_review_status": "required",
                "employment_reason_codes_json": json.dumps(["person_identity_conflict"]),
                "email_route": "blocked_employment_review",
            })
            output.append(result)
            reviews.append(result)
            continue
        roles, role_issues = current_roles(record)
        source = source_identity(row)
        groups = group_current_roles(roles)
        chosen = None
        title_status, title_reason = "continue_provisionally", "current_title_missing_or_ambiguous"
        if not groups:
            status, review = "unresolved", "required"
            reasons.extend(role_issues or ["no_current_position"])
        else:
            groups_with_strengths = [
                (group, [match_strength(source, company) for _position, company in group])
                for group in groups
            ]
            strong_groups = [group for group, strengths in groups_with_strengths if "strong" in strengths]
            name_only_groups = [group for group, strengths in groups_with_strengths if "name_only" in strengths]
            if len(strong_groups) == 1:
                # The question is whether this person still works at the sourced company.
                # Concurrent roles at other companies are common for owners and partners and
                # do not make a strong target-company identity match ambiguous.
                group = strong_groups[0]
                evaluated = [(position, company, *current_title_gate(position.get("position"), contacts)) for position, company in group]
                qualifying = [item for item in evaluated if item[2] == "continue"]
                provisional = [item for item in evaluated if item[2] == "continue_provisionally"]
                chosen = qualifying[0] if qualifying else provisional[0] if provisional else evaluated[0]
                position, company, title_status, title_reason = chosen
                chosen = (position, company, "strong")
                status = "confirmed"
                review = "required" if title_status == "continue_provisionally" else "not_required"
                reasons.append(title_reason)
            elif len(strong_groups) > 1:
                status, review = "unresolved", "required"
                reasons.append("multiple_target_company_matches")
            elif len(name_only_groups) == 1 and not source["id"] and not source["linkedin"]:
                # The source named the company without its LinkedIn identity, so its name is
                # all there is to compare, even beside other current roles. The pipeline keeps
                # such a lead with its job not confirmed.
                chosen = (*name_only_groups[0][0], "name_only")
                status, review = "unresolved", "required"
                reasons.append("company_identity_name_only")
            elif len(groups) > 1:
                status, review = "unresolved", "required"
                reasons.append("multiple_current_companies")
            elif name_only_groups:
                chosen = (*name_only_groups[0][0], "name_only")
                status, review = "unresolved", "required"
                reasons.append("company_identity_name_only")
            else:
                chosen = (*groups[0][0], "none")
                status, review = "mismatch", "required"
                reasons.append("current_company_changed")

        result["employment_validation_status"] = status
        result["employment_review_status"] = review
        result["first_name_trusted"] = (
            "true" if status == "confirmed" and corroborated_first_name(row, record) else "false"
        )
        if chosen:
            position, company, strength = chosen
            result["validated_job_title"] = clean(position.get("position"))
            result["validated_company_name"] = company["name"]
            # Harvest's live profile-details output can identify the company by its stable
            # LinkedIn ID/URL while omitting the nested company website object. Once that
            # strong identity match is established, keep the sourced company domain rather
            # than turning a confirmed employer back into an unresolved one.
            result["validated_company_domain"] = (
                company["domain"] or (source["domain"] if strength == "strong" else "")
            )
            result["validated_company_linkedin_url"] = company["linkedin"]
            result["validated_company_id"] = company["id"]
            result["validated_title_gate_status"] = title_status
            result["validated_title_reason_code"] = title_reason
            if result["validated_job_title"] and normalized_name(result["validated_job_title"]) != normalized_name(row.get("job_title")):
                reasons.append("title_refreshed")

        if result["employment_validation_status"] == "mismatch":
            result["current_company_requalification_required"] = "true"
            result["email"] = ""
            result["email_route"] = "blocked_current_company_requalification"
        elif result["employment_validation_status"] == "confirmed":
            result["current_company_requalification_required"] = "false"
            if title_status == "reject":
                result["email"] = ""
                result["email_route"] = "blocked_title_not_eligible"
                result["selected_work_email"] = ""
                result["selected_email_provenance_json"] = "[]"
            elif title_status == "continue_provisionally":
                result["email"] = ""
                result["email_route"] = "blocked_title_ambiguous"
                result["selected_work_email"] = ""
                result["selected_email_provenance_json"] = "[]"
            else:
                email_entries, selected, selected_provenance, candidate_route = choose_source_email(
                    row, result["validated_company_domain"]
                )
                result["candidate_email_provenance_json"] = json.dumps(email_entries, sort_keys=True)
                result["selected_work_email"] = selected
                result["selected_email_provenance_json"] = json.dumps(selected_provenance, sort_keys=True)
                result["email_route"] = candidate_route
                result["email"] = selected
            if result["validated_job_title"]:
                result["job_title"] = result["validated_job_title"]
            if result["validated_company_name"]:
                result["company_name"] = result["validated_company_name"]
            if result["validated_company_domain"]:
                result["company_domain"] = result["validated_company_domain"]
            if result["validated_company_linkedin_url"]:
                result["company_linkedin_url"] = result["validated_company_linkedin_url"]
            if result["validated_company_id"]:
                result["company_linkedin_uid"] = result["validated_company_id"]
            if result["email_route"] == "blocked_email_review":
                reasons.append("multiple_current_company_emails")
                result["employment_review_status"] = "required"
        else:
            result["email"] = ""
            result["email_route"] = "blocked_employment_review"

        result["employment_reason_codes_json"] = json.dumps(sorted(set(reasons)))
        output.append(result)
        if result["employment_review_status"] == "required" or result["email_route"].startswith("blocked"):
            reviews.append(result)

    canonical_updates = [
        "email", "job_title", "company_name", "company_domain", "company_linkedin_url",
        "company_linkedin_uid", "company_employee_count_raw", "company_employee_count_min",
        "company_employee_count_max",
    ]
    fields = input_fields + [field for field in canonical_updates + OUTPUT_FIELDS if field not in input_fields]
    for path, rows in ((args.output, output), (args.review_output, reviews)):
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=fields, extrasaction="ignore")
            writer.writeheader()
            writer.writerows(rows)
    print(json.dumps({"validated": len(output), "review_required": len(reviews)}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"validate_current_employment: {exc}", file=sys.stderr)
        sys.exit(1)
