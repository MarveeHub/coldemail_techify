#!/usr/bin/env python3
"""Lint Instantly copy, merge variables, fallbacks, and pre-launch variants."""

import argparse
import json
import re
import sys
from pathlib import Path


# A link destination: a scheme, a www host, or a bare host with a path. It matches the shape of
# a destination, never a word, so "check your calendar" stays legal and "calendly.com/steph"
# does not. pipeline/src/instantly-campaign-preparation.ts applies the identical rule at the
# preparation stage; neither may be relaxed on its own.
URL_RE = re.compile(r"https?://|www\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/\S", re.IGNORECASE)
HTML_RE = re.compile(r"<(?:html|body|img|a|div|table|span)\b", re.IGNORECASE)
BRACKET_PLACEHOLDER_RE = re.compile(r"\[[^\]\n]+\]")
RANDOM_RE = re.compile(r"\{\{RANDOM\s*\|([^{}]+)\}\}")
TOKEN_RE = re.compile(r"\{\{([^{}]+)\}\}")
VARIABLE_RE = re.compile(r"[A-Za-z][A-Za-z0-9_]*")
UNSAFE_CLAIM_PATTERNS = {
    "guaranteed outcome": re.compile(r"\b(?:guarantee(?:d)?|you will pass|you will be certified|you are compliant)\b", re.IGNORECASE),
    "outdated November deadline": re.compile(r"\bNovember\s+10,\s+2026\b", re.IGNORECASE),
    "False Claims Act language": re.compile(r"\bFalse Claims Act\b", re.IGNORECASE),
    "CMMC case-study claim": re.compile(r"\bCMMC\s+case\s+stud(?:y|ies)\b", re.IGNORECASE),
}


def load_object(path: Path, label: str):
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"{label} must be a JSON object")
    return value


def prohibited_terms(metadata, extra_terms):
    identity = metadata.get("confirmed_decisions", {}).get("external_identity", {})
    terms = list(extra_terms)
    internal_identity = identity.get("internal_only_prohibited_external_identity")
    if isinstance(internal_identity, str) and internal_identity.strip():
        terms.append(internal_identity.strip())
    return sorted(set(terms), key=str.casefold)


def validate_variable_contract(contract, metadata):
    failures = []
    if contract.get("schema_version") != 1:
        failures.append("variable contract schema_version must be 1")
    if contract.get("platform") != "instantly":
        failures.append("variable contract platform must be instantly")
    if contract.get("campaign_slug") != metadata.get("campaign_name"):
        failures.append("variable contract campaign does not match metadata")
    policy = contract.get("materialization_policy")
    if not isinstance(policy, dict) or policy.get("all_rendered_variables_must_be_nonblank_before_upload") is not True:
        failures.append("variable contract must require nonblank materialized values")
    if not isinstance(policy, dict) or policy.get("instantly_missing_value_behavior_is_not_a_fallback") is not True:
        failures.append("variable contract must not rely on Instantly missing-value behavior")
    if not isinstance(policy, dict) or policy.get("personalization_provider_neutral") is not True:
        failures.append("personalization contract must remain provider-neutral")

    variables = contract.get("variables")
    if not isinstance(variables, dict) or not variables:
        failures.append("variable contract variables must be a non-empty object")
        return {}, failures
    for name, definition in variables.items():
        if not VARIABLE_RE.fullmatch(name) or not isinstance(definition, dict):
            failures.append(f"invalid variable definition: {name}")
            continue
        for field in ("kind", "source", "example", "required", "used_in_copy", "fallback"):
            if field not in definition:
                failures.append(f"variable {name} is missing {field}")
        fallback = definition.get("fallback")
        if not isinstance(fallback, dict) or fallback.get("mode") not in {"block", "derive", "omit", "literal"}:
            failures.append(f"variable {name} has an invalid fallback")
        if definition.get("used_in_copy") is True:
            if not isinstance(fallback, dict) or fallback.get("mode") != "literal" or not isinstance(fallback.get("value"), str) or not fallback["value"].strip():
                failures.append(f"rendered variable {name} requires a nonblank literal fallback")

    personalization = variables.get("personalization")
    if not isinstance(personalization, dict):
        failures.append("personalization variable is required")
    else:
        fallback = personalization.get("fallback")
        if not isinstance(fallback, dict) or fallback.get("basis") != "category":
            failures.append("personalization fallback must use category basis")
        provenance = fallback.get("provenance_key") if isinstance(fallback, dict) else None
        if not isinstance(provenance, str) or not provenance.startswith("strategy:"):
            failures.append("personalization fallback requires strategy provenance")
    return variables, failures


def validate_tokens(text, variables, label, require_spintax):
    failures = []
    if text.count("{{") != text.count("}}"):
        failures.append(f"{label}: unbalanced Instantly braces")
    random_count = 0
    for match in TOKEN_RE.finditer(text):
        token = match.group(1).strip()
        if token.startswith("RANDOM"):
            valid = RANDOM_RE.fullmatch(match.group(0))
            options = [] if valid is None else [part.strip() for part in valid.group(1).split("|") if part.strip()]
            if valid is None or len(options) < 2:
                failures.append(f"{label}: invalid RANDOM spintax")
            random_count += 1
            continue
        if not VARIABLE_RE.fullmatch(token):
            failures.append(f"{label}: invalid merge variable token")
            continue
        definition = variables.get(token)
        if not isinstance(definition, dict) or definition.get("used_in_copy") is not True:
            failures.append(f"{label}: undeclared rendered variable {token}")
    if require_spintax and random_count == 0:
        failures.append(f"{label}: valid RANDOM spintax is required")
    return failures


def validate_copy(text, metadata, variables, extra_terms, label, first_email=False, require_spintax=False):
    failures = []
    for term in prohibited_terms(metadata, extra_terms):
        if re.search(re.escape(term), text, re.IGNORECASE):
            failures.append(f"{label}: prohibited external term found: {term}")
    if HTML_RE.search(text):
        failures.append(f"{label}: HTML content found")
    if first_email and URL_RE.search(text):
        failures.append(f"{label}: Email 1 contains a URL")
    placeholders = BRACKET_PLACEHOLDER_RE.findall(text)
    if placeholders:
        failures.append(f"{label}: bracketed placeholders found: " + ", ".join(sorted(set(placeholders))))
    if "—" in text:
        failures.append(f"{label}: em dash found")
    for claim, pattern in UNSAFE_CLAIM_PATTERNS.items():
        if pattern.search(text):
            failures.append(f"{label}: unsupported {claim}")
    failures.extend(validate_tokens(text, variables, label, require_spintax))
    return failures


def normalized_role(value):
    return re.sub(r"[^a-z0-9]+", "_", value.strip().lower()).strip("_")


def configured_sequence(config, metadata):
    failures = []
    if config.get("schema_version") != 1:
        failures.append("campaign config schema_version must be 1")
    if config.get("campaign_slug") != metadata.get("campaign_name"):
        failures.append("campaign config campaign does not match metadata")
    sequence = config.get("sequence")
    if not isinstance(sequence, dict):
        return [], {}, [*failures, "campaign config sequence must be an object"]
    steps = sequence.get("steps")
    if not isinstance(steps, list) or not steps:
        return [], {}, [*failures, "campaign config sequence steps must be non-empty"]
    configured = []
    for index, step in enumerate(steps, start=1):
        if not isinstance(step, dict):
            failures.append(f"campaign sequence step {index} must be an object")
            continue
        role = step.get("role")
        if step.get("position") != index or not isinstance(role, str) or not normalized_role(role):
            failures.append(f"campaign sequence step {index} has invalid position or role")
            continue
        if step.get("active") is not True:
            failures.append(f"campaign sequence step {index} must be active")
        configured.append({"position": index, "role": normalized_role(role)})
    ab_testing = config.get("ab_testing")
    if not isinstance(ab_testing, dict) or ab_testing.get("winner_selection") != "manual":
        failures.append("campaign A/B winner selection must be manual")
        minimums = {}
    else:
        minimums = ab_testing.get("minimum_variants_per_step")
        if not isinstance(minimums, dict):
            failures.append("campaign A/B minimums must be an object")
            minimums = {}
    expected_roles = {step["role"] for step in configured}
    if set(minimums) != expected_roles:
        failures.append("campaign A/B minimums must match configured sequence roles")
    for role, minimum in minimums.items():
        if not isinstance(minimum, int) or isinstance(minimum, bool) or minimum < 0:
            failures.append(f"campaign A/B minimum for {role} must be a nonnegative integer")
    return configured, minimums, failures


def sequence_sections(text, configured):
    matches = list(re.finditer(r"(?im)^##\s+Email\s+(\d+):\s*([^\n]+)$", text))
    found = [
        {"position": int(match.group(1)), "role": normalized_role(match.group(2))}
        for match in matches
    ]
    if found != configured:
        return []
    return [text[match.start() : matches[index + 1].start() if index + 1 < len(matches) else len(text)] for index, match in enumerate(matches)]


def validate_variants(value, metadata, variables, extra_terms, configured, minimums):
    failures = []
    if value.get("schema_version") != 1 or value.get("platform") != "instantly":
        failures.append("variant schema must be version 1 for instantly")
    if value.get("campaign_slug") != metadata.get("campaign_name"):
        failures.append("variant campaign does not match metadata")
    tracking = value.get("tracking")
    if not isinstance(tracking, dict) or tracking.get("winner_selection") != "manual":
        failures.append("variant winner selection must remain manual")
    variants = value.get("variants")
    if not isinstance(variants, list):
        return [*failures, "variants must be an array"], 0
    positions = {step["role"]: step["position"] for step in configured}
    counts = {role: 0 for role in positions}
    selected_counts = {role: 0 for role in positions}
    ids = set()
    required = {
        "sequence_position", "role", "variant_id", "subject", "body", "hypothesis", "primary_metric",
        "changed_factor", "relevance_basis", "proof_type", "intended_icp_segment", "enabled_for_launch",
    }
    for index, variant in enumerate(variants):
        label = f"variant {index + 1}"
        if not isinstance(variant, dict):
            failures.append(f"{label}: must be an object")
            continue
        missing = sorted(required - set(variant))
        if missing:
            failures.append(f"{label}: missing fields: {', '.join(missing)}")
            continue
        role = variant.get("role")
        position = variant.get("sequence_position")
        expected_position = positions.get(role)
        if expected_position is None or position != expected_position:
            failures.append(f"{label}: role and sequence position do not match")
        else:
            counts[role] += 1
        variant_id = variant.get("variant_id")
        if not isinstance(variant_id, str) or not variant_id.strip() or variant_id in ids:
            failures.append(f"{label}: variant_id must be unique and nonblank")
        else:
            ids.add(variant_id)
        if not isinstance(variant.get("enabled_for_launch"), bool):
            failures.append(f"{label}: enabled_for_launch must be boolean")
        elif variant.get("enabled_for_launch") is True and role in selected_counts:
            selected_counts[role] += 1
        if variant.get("primary_metric") not in {"reply_rate", "positive_reply_rate"}:
            failures.append(f"{label}: invalid primary metric")
        basis = variant.get("relevance_basis")
        if not isinstance(basis, list) or not basis or not set(basis).issubset({"category", "prospect_specific", "combined"}):
            failures.append(f"{label}: invalid relevance basis")
        subject, body = variant.get("subject"), variant.get("body")
        if not isinstance(subject, str) or not subject.strip() or not isinstance(body, str) or not body.strip():
            failures.append(f"{label}: subject and body must be nonblank")
            continue
        if re.match(r"(?i)^(?:re|fwd):", subject.strip()):
            failures.append(f"{label}: deceptive subject prefix")
        failures.extend(validate_copy(
            subject + "\n" + body, metadata, variables, extra_terms, label,
            first_email=position == 1, require_spintax=True,
        ))
    for role, minimum in minimums.items():
        if counts[role] < minimum:
            failures.append(f"variant count for {role} must be at least {minimum}")
        expected_selected = 1 if minimum > 0 else 0
        if selected_counts[role] != expected_selected:
            failures.append(f"selected B variant count for {role} must equal {expected_selected}")
    return failures, len(variants)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--sequence", required=True, type=Path)
    parser.add_argument("--campaign-config", required=True, type=Path)
    parser.add_argument("--metadata", required=True, type=Path)
    parser.add_argument("--variables", required=True, type=Path)
    parser.add_argument("--variants", type=Path)
    parser.add_argument("--forbidden-term", action="append", default=[])
    args = parser.parse_args()

    text = args.sequence.read_text(encoding="utf-8")
    metadata = load_object(args.metadata, "metadata")
    config = load_object(args.campaign_config, "campaign config")
    contract = load_object(args.variables, "variable contract")
    variables, failures = validate_variable_contract(contract, metadata)
    configured, minimums, config_failures = configured_sequence(config, metadata)
    failures.extend(config_failures)
    sections = sequence_sections(text, configured)
    if not sections:
        failures.append("sequence sections must exactly match the configured active steps")
    else:
        for position, section in enumerate(sections, start=1):
            for required_label in ("Instantly ID", "Subject", "Purpose", "CTA", "Approximate length", "Relevance basis", "Static", "Dynamic"):
                if not re.search(rf"(?im)^- {re.escape(required_label)}:", section):
                    failures.append(f"Email {position}: missing {required_label}")
            if len(re.findall(r"(?im)^- CTA:", section)) != 1:
                failures.append(f"Email {position}: must declare exactly one CTA")
            failures.extend(validate_copy(
                section, metadata, variables, args.forbidden_term, f"Email {position}",
                first_email=position == 1, require_spintax=False,
            ))
    if "Platform: `instantly`" not in text:
        failures.append("sequence platform must be instantly")

    variant_count = 0
    if args.variants is not None:
        variant_value = load_object(args.variants, "variant schema")
        variant_failures, variant_count = validate_variants(
            variant_value, metadata, variables, args.forbidden_term, configured, minimums,
        )
        failures.extend(variant_failures)

    external_identity = metadata.get("confirmed_decisions", {}).get("external_identity", {})
    brand = external_identity.get("brand")
    sender = external_identity.get("sender")
    if not isinstance(brand, str) or not brand.strip():
        failures.append("metadata external brand is missing")
    if not isinstance(sender, str) or not sender.strip():
        failures.append("metadata sender is missing")

    if failures:
        for failure in failures:
            print(f"lint-sequence: {failure}", file=sys.stderr)
        return 1

    print(json.dumps({"status": "pass", "sequence": str(args.sequence), "variants": variant_count}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"lint-sequence: {exc}", file=sys.stderr)
        sys.exit(2)
