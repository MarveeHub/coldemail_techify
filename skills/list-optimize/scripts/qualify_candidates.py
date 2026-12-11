#!/usr/bin/env python3
"""Apply campaign-configured, local pre-Harvest qualification gates."""

import argparse
import csv
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlparse


FREE_EMAIL_DOMAINS = {
    "gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.uk", "yahoo.ca", "yahoo.com.au",
    "yahoo.co.in", "ymail.com", "rocketmail.com", "outlook.com", "outlook.co.uk",
    "hotmail.com", "hotmail.co.uk", "live.com", "live.co.uk", "msn.com", "icloud.com", "me.com",
    "mac.com", "proton.me", "protonmail.com", "pm.me", "aol.com",
}

ADDED_FIELDS = [
    "source_email_raw", "work_email_status", "source_identity_status",
    "source_identity_reason_codes_json", "company_sector_status", "defense_relationship_status",
    "cui_gate_status", "company_independence_status", "independence_gate_status",
    "company_gate_status", "title_gate_status",
    "initial_qualification_status", "initial_qualification_reason_codes_json",
    "initial_qualification_blocking_codes_json",
]


def clean(value):
    return str(value or "").strip()


def normalized_email(value):
    value = clean(value).lower()
    return value if re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", value) else ""


def email_domain(value):
    value = normalized_email(value)
    return value.rsplit("@", 1)[1] if value else ""


def words(value):
    return [part for part in re.findall(r"[a-z]+", clean(value).casefold()) if len(part) > 1]


def normalized_phrase(value):
    return " ".join(words(value))


def truthy(value):
    return clean(value).casefold() in {"1", "true", "yes"}


def optional_number(value):
    value = clean(value).replace(",", "")
    if not value or not re.fullmatch(r"\d+(?:\.\d+)?", value):
        return None
    number = float(value)
    return int(number) if number.is_integer() else number


def linkedin_slug(value):
    value = clean(value)
    if not value:
        return []
    parsed = urlparse(value if "://" in value else f"https://{value}")
    if "linkedin.com" not in (parsed.hostname or "").casefold():
        return []
    match = re.fullmatch(r"/in/([^/]+)/?", parsed.path, re.I)
    return words(match.group(1)) if match else []


def email_supports_name(email, name_parts):
    if len(name_parts) < 2:
        return False
    local = normalized_email(email).split("@", 1)[0] if normalized_email(email) else ""
    tokens = words(local)
    first, last = name_parts[0], name_parts[-1]
    return (
        first in tokens and last in tokens
        or re.sub(r"[^a-z]", "", local.casefold()) in {first + last, first[:1] + last, last + first[:1]}
    )


def source_identity(row):
    supplied = words(clean(row.get("full_name")) or f"{clean(row.get('first_name'))} {clean(row.get('last_name'))}")
    linked = linkedin_slug(row.get("linkedin_url"))
    reasons = []
    if len(supplied) >= 2 and len(linked) >= 2:
        supplied_matches = supplied[0] in linked and supplied[-1] in linked
        if not supplied_matches and email_supports_name(row.get("email"), linked):
            reasons.append("linkedin_and_email_conflict_with_supplied_person")
    return ("conflict" if reasons else "consistent"), reasons


def contains_term(text, configured):
    normalized = f" {normalized_phrase(text)} "
    return any(f" {normalized_phrase(term)} " in normalized for term in configured if normalized_phrase(term))


def configured_status(value):
    return normalized_phrase(value).replace(" ", "_")


def title_has_authorized_role(value, contacts):
    components = re.split(contacts["compound_separators_pattern"], clean(value).casefold())
    patterns = contacts["authorized_role_component_patterns"]
    return any(
        any(re.fullmatch(pattern, normalized_phrase(component), re.I) for pattern in patterns)
        for component in components if normalized_phrase(component)
    )


def title_gate(row, contacts):
    title = next((clean(row.get(field)) for field in contacts["reliable_source_fields"] if clean(row.get(field))), "")
    headline = next((clean(row.get(field)) for field in contacts.get("context_only_fields", []) if clean(row.get(field))), "")
    evidence_status = configured_status(row.get(contacts.get("evidence_status_field", "")))
    if evidence_status in contacts.get("provisional_evidence_statuses", []):
        return "continue_provisionally", "title_evidence_not_current_and_unambiguous"
    if title and title_has_authorized_role(title, contacts):
        return "continue", "title_qualified"
    normalized_title = normalized_phrase(title)
    if any(re.fullmatch(pattern, normalized_title, re.I) for pattern in contacts.get("ambiguous_scope_patterns", [])):
        return "continue_provisionally", "title_scope_ambiguous"
    if any(re.fullmatch(pattern, normalized_title, re.I) for pattern in contacts.get("reliable_non_target_patterns", [])):
        return "reject", "source_title_non_target"
    if not title or contains_term(title, contacts.get("ambiguous_title_terms", [])):
        return "continue_provisionally", "title_missing_or_ambiguous"
    if headline and title_has_authorized_role(headline, contacts):
        return "continue_provisionally", "title_evidence_conflicting"
    return "reject", "source_title_non_target"


def numeric_gate(row, raw_field, min_field, max_field, policy, label, missing_is_neutral=False):
    observed_min = optional_number(row.get(min_field))
    observed_max = optional_number(row.get(max_field))
    raw = clean(row.get(raw_field)).casefold()
    approximate = any(marker in raw for marker in policy.get("approximate_markers", []))
    if observed_min is None and observed_max is None:
        if missing_is_neutral:
            return "continue", f"{label}_not_reported"
        return "review", f"{label}_insufficient_evidence"
    if observed_min is not None and observed_max is not None and observed_min > observed_max:
        return "review", f"{label}_invalid_range"
    configured_min, configured_max = policy.get("min"), policy.get("max")
    if policy.get("target_is_approximate"):
        if approximate:
            return "review", f"{label}_approximate"
        if observed_min is None or observed_max is None:
            return "review", f"{label}_incomplete_range"
        overlaps_target = (
            (configured_max is None or observed_min <= configured_max)
            and (configured_min is None or observed_max >= configured_min)
        )
        if overlaps_target:
            return "continue", f"{label}_within_target_range"
        clear_below = policy.get("clear_reject_below")
        clear_above = policy.get("clear_reject_above")
        if clear_below is not None and observed_max < clear_below:
            return "reject", f"{label}_clearly_below_target"
        if clear_above is not None and observed_min > clear_above:
            return "reject", f"{label}_clearly_above_target"
        return "review", f"{label}_outside_approximate_target"
    if configured_max is not None and observed_min is not None and observed_min > configured_max:
        return "reject", f"{label}_above_max"
    if configured_min is not None and observed_max is not None and observed_max < configured_min:
        return "reject", f"{label}_below_min"
    if approximate:
        return "review", f"{label}_approximate"
    if configured_max is not None and observed_max is not None and observed_max > configured_max:
        return "review", f"{label}_range_straddles_max"
    if configured_min is not None and observed_min is not None and observed_min < configured_min:
        return "review", f"{label}_range_straddles_min"
    if observed_min is None or observed_max is None:
        return "review", f"{label}_incomplete_range"
    return "continue", f"{label}_within_range"


def company_relevance_gate(row, config):
    relevant = config["company_relevance"]
    naics = clean(row.get("naics_code"))
    context = " ".join(clean(row.get(field)) for field in (
        "industry", "company_industries_raw", "company_description", "keywords"
    ))
    naics_supported = any(naics.startswith(prefix) for prefix in relevant["naics_prefixes"])
    text_supported = contains_term(context, relevant["supporting_terms"])
    explicit_non_fit = contains_term(clean(row.get("industry")), relevant["clear_non_fit_terms"])
    if explicit_non_fit and naics_supported:
        return "review", "company_relevance_conflicting_evidence"
    if explicit_non_fit:
        return "reject", "company_relevance_clear_non_fit"
    # An industry-code match is a specialist requirement: many sources never return one, so
    # demanding it everywhere would hold every campaign to a standard its own data cannot
    # meet. The campaign says whether it requires one through
    # `naics_family_required_for_automatic_continue`, which defaults to not requiring it.
    naics_required = bool(relevant.get("naics_family_required_for_automatic_continue", False))
    if not naics_supported:
        if text_supported and not naics_required:
            return "continue", "company_relevance_supported"
        if text_supported:
            return "review", "company_naics_missing_supporting_terms_only"
        return "review", "company_relevance_insufficient_evidence"
    return "continue", "company_naics_supported"


def has_public_url(value):
    parsed = urlparse(clean(value))
    return parsed.scheme in {"http", "https"} and bool(parsed.hostname)


def defense_relationship_gate(row, policy):
    """Federal registration and defense-contract evidence, when the campaign requires them.

    These are specialist requirements, not general ones: most campaigns have no view on
    whether a prospect holds a federal registration. The campaign says which it requires
    through `sam_registration_required` and `award_or_prime_contract_required`, and a
    campaign that requires neither is not asked about either.

    Both flags default to false, so a campaign that says nothing about federal evidence is
    not silently held to a defense campaign's standard. A campaign that does require them
    behaves exactly as this gate always has.
    """
    sam_required = bool(policy.get("sam_registration_required", False))
    award_required = bool(policy.get("award_or_prime_contract_required", False))
    if not sam_required and not award_required:
        return "continue", "federal_evidence_not_required"

    insufficient = {normalized_phrase(value) for value in policy.get("insufficient_evidence_values", [])}
    sam_present = bool(clean(row.get("sam_uei"))) and has_public_url(row.get("sam_registration_source_url"))
    relationship_type = configured_status(row.get("defense_relationship_type"))
    evidence = normalized_phrase(row.get("defense_exposure_evidence"))
    award_present = (
        relationship_type in policy["accepted_relationship_types"]
        and bool(evidence)
        and evidence not in insufficient
        and has_public_url(row.get("defense_exposure_source_url"))
    )
    sam_missing = sam_required and not sam_present
    award_missing = award_required and not award_present
    if sam_missing and award_missing:
        return "review", "sam_and_dod_relationship_evidence_missing"
    if sam_missing:
        return "review", "sam_registration_evidence_missing"
    if award_missing:
        return "review", "dod_award_or_prime_contract_evidence_missing"
    return "continue", "sam_and_dod_relationship_supported"


def cui_gate(row, policy):
    # Like federal evidence, sensitive-data handling is a specialist requirement: a campaign
    # without a `cui` section does not ask about it.
    if policy is None:
        return "not_required", "continue", "cui_not_required"
    status = configured_status(row.get(policy["status_field"])) or "unknown"
    if status in policy["continue"]:
        return status, "continue", f"cui_{status}"
    if status in policy["continue_provisionally"]:
        return status, "continue_provisionally", f"cui_{status}_provisional"
    if status in policy["reject"]:
        return status, "reject", f"cui_{status}"
    return status, "review", "cui_status_unrecognized"


def independence_gate(row, policy):
    # A campaign without an `independence` section accepts companies that belong to a group.
    if policy is None:
        return "not_required", "continue", "company_independence_not_required"
    status_field = policy["status_field"]
    evidence_field = policy["evidence_field"]
    status = configured_status(row.get(status_field)) or "unknown"
    evidence = clean(row.get(evidence_field))
    explicit_non_independent = contains_term(row.get("company_description"), policy["explicit_non_independent_terms"])
    if explicit_non_independent:
        return "confirmed_non_independent", "reject", "company_explicitly_non_independent"
    if status in policy["continue"] and evidence:
        return status, "continue", "company_independence_confirmed"
    if status in policy["reject"] and evidence:
        return status, "reject", "company_non_independence_confirmed"
    if status in policy["continue_provisionally"] or not evidence:
        return "unknown", "continue_provisionally", "company_independence_unknown"
    return status, "review", "company_independence_evidence_conflicting"


def qualify(row, config):
    reasons = []
    result = dict(row)
    source_email = normalized_email(row.get("email"))
    result["source_email_raw"] = source_email
    personal_domains = FREE_EMAIL_DOMAINS | {clean(value).casefold() for value in config["email_policy"]["personal_or_free_domains"]}
    if source_email and email_domain(source_email) in personal_domains:
        result["email"] = ""
        if not clean(result.get("personal_email_raw")):
            result["personal_email_raw"] = source_email
        result["work_email_status"] = "missing_personal_or_free_only"
        reasons.append("personal_or_free_email_not_canonical")
    elif source_email:
        result["email"] = source_email
        result["work_email_status"] = "candidate_work_email"
    else:
        result["email"] = ""
        result["work_email_status"] = "missing"

    suppressed = any(truthy(row.get(field)) for field in config["history_policy"]["blocking_fields"])
    identity_status, identity_reasons = source_identity(row)
    result["source_identity_status"] = identity_status
    result["source_identity_reason_codes_json"] = json.dumps(identity_reasons)

    company_failures, company_reviews, company_provisional = [], [], []
    country = normalized_phrase(row.get("company_country"))
    allowed_countries = {normalized_phrase(value) for value in config["geography"]["company_country_aliases"]}
    ambiguous_countries = {
        normalized_phrase(value) for value in config["geography"].get("ambiguous_country_values", [])
    }
    if not country or country in ambiguous_countries:
        company_reviews.append("company_country_insufficient_evidence")
    elif country not in allowed_countries:
        company_failures.append("company_country_non_us")

    sector_gate = company_relevance_gate(row, config)
    defense_gate = defense_relationship_gate(row, config.get("defense_exposure", {}))
    cui_status, cui_state, cui_reason = cui_gate(row, config.get("cui"))
    independence_status, independence_state, independence_reason = independence_gate(row, config.get("independence"))
    result["company_sector_status"] = sector_gate[0]
    result["defense_relationship_status"] = defense_gate[0]
    result["cui_status"] = cui_status
    result["cui_gate_status"] = cui_state
    result["company_independence_status"] = independence_status
    result["independence_gate_status"] = independence_state

    for gate in (
        numeric_gate(row, "company_employee_count_raw", "company_employee_count_min", "company_employee_count_max", config["company_profile"]["employee_count"], "employee_count"),
        numeric_gate(row, "company_revenue_raw", "company_revenue_usd_min", "company_revenue_usd_max", config["company_profile"]["revenue_usd"], "revenue", missing_is_neutral=True),
        sector_gate,
        defense_gate,
        (cui_state, cui_reason),
        (independence_state, independence_reason),
    ):
        state, reason = gate
        if state == "reject":
            company_failures.append(reason)
        elif state == "review":
            company_reviews.append(reason)
        elif state == "continue_provisionally":
            company_provisional.append(reason)
        else:
            reasons.append(reason)

    title_status, title_reason = title_gate(row, config["contacts"])
    result["title_gate_status"] = title_status
    reasons.append(title_reason)
    # The codes that decided the status, apart from the passes recorded beside them. Client
    # wording is built from these, so a pass such as `cui_unknown` is never given as a reason.
    title_blocking = [title_reason] if title_status == "reject" else []

    if suppressed:
        status, company_status = "do_not_contact", "reject"
        reasons.append("suppressed_or_prior_excluded")
        blocking = ["suppressed_or_prior_excluded"]
    elif identity_status == "conflict" or clean(row.get("merge_status")).casefold() == "review_required":
        status, company_status = "insufficient_evidence", "review"
        reasons.extend(identity_reasons or ["merge_review_required"])
        blocking = identity_reasons or ["merge_review_required"]
    elif company_failures:
        status, company_status = "disqualified", "reject"
        reasons.extend(company_failures)
        blocking = company_failures + title_blocking
    elif company_reviews:
        status, company_status = "insufficient_evidence", "review"
        reasons.extend(company_reviews)
        blocking = company_reviews + title_blocking
    elif title_status == "reject":
        status, company_status = "disqualified", "continue"
        blocking = title_blocking
    else:
        status = "shortlisted"
        company_status = "continue_provisionally" if company_provisional else "continue"
        reasons.extend(company_provisional)
        blocking = []

    result["company_gate_status"] = company_status
    result["initial_qualification_status"] = status
    result["initial_qualification_reason_codes_json"] = json.dumps(sorted(set(reasons)))
    result["initial_qualification_blocking_codes_json"] = json.dumps(sorted(set(blocking)))
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--review-output", required=True, type=Path)
    parser.add_argument("--reject-output", required=True, type=Path)
    args = parser.parse_args()
    source_config = json.loads(args.config.read_text(encoding="utf-8"))
    source_of_truth = source_config.get("source_of_truth", {})
    if not clean(source_of_truth.get("path")) or not clean(source_of_truth.get("authority")):
        raise ValueError("campaign source_of_truth path and authority are required")
    config = source_config.get("cheap_qualification")
    if not isinstance(config, dict):
        raise ValueError("source config cheap_qualification is required")
    canonical_profile = source_config.get("canonical_input", {}).get("company_profile", {})
    employee_bounds = canonical_profile.get("employee_count_approximate")
    revenue_bounds = canonical_profile.get("revenue_usd_approximate")
    if not isinstance(employee_bounds, dict) or not isinstance(revenue_bounds, dict):
        raise ValueError("canonical company employee and revenue bounds are required")
    if config["company_profile"]["employee_count"].get("bounds_source") != "canonical_input.company_profile.employee_count_approximate":
        raise ValueError("employee bounds source is invalid")
    if config["company_profile"]["revenue_usd"].get("bounds_source") != "canonical_input.company_profile.revenue_usd_approximate":
        raise ValueError("revenue bounds source is invalid")
    config["company_profile"]["employee_count"].update(employee_bounds)
    config["company_profile"]["revenue_usd"].update(revenue_bounds)
    employee_policy = config["company_profile"]["employee_count"]
    clear_below = employee_policy.get("clear_reject_below")
    clear_above = employee_policy.get("clear_reject_above")
    if clear_below is not None and clear_below >= employee_policy["min"]:
        raise ValueError("employee clear_reject_below must be below the approximate target minimum")
    if clear_above is not None and clear_above <= employee_policy["max"]:
        raise ValueError("employee clear_reject_above must be above the approximate target maximum")
    configured_free = config.setdefault("email_policy", {}).get("personal_or_free_domains")
    if configured_free is None:
        config["email_policy"]["personal_or_free_domains"] = sorted(FREE_EMAIL_DOMAINS)
    elif not isinstance(configured_free, list):
        raise ValueError("personal_or_free_domains must be an array")

    with args.input.open(encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        fields = reader.fieldnames or []
        rows = [qualify(row, config) for row in reader]
    output_fields = fields + [field for field in ADDED_FIELDS if field not in fields]
    selections = (
        (args.output, rows),
        (args.review_output, [row for row in rows if row["initial_qualification_status"] == "insufficient_evidence"]),
        (args.reject_output, [row for row in rows if row["initial_qualification_status"] in {"disqualified", "do_not_contact"}]),
    )
    for path, selected in selections:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=output_fields, extrasaction="ignore")
            writer.writeheader()
            writer.writerows(selected)
    summary = {
        "candidates": len(rows),
        "shortlisted": sum(row["initial_qualification_status"] == "shortlisted" for row in rows),
        "review": sum(row["initial_qualification_status"] == "insufficient_evidence" for row in rows),
        "rejected": sum(row["initial_qualification_status"] in {"disqualified", "do_not_contact"} for row in rows),
    }
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, json.JSONDecodeError, re.error) as exc:
        print(f"qualify_candidates: {exc}", file=sys.stderr)
        sys.exit(1)
