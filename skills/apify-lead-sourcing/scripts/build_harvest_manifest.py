#!/usr/bin/env python3
"""Build a local, capped Harvest request manifest without calling Apify."""

import argparse
import csv
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlparse


def truthy(value):
    return str(value or "").strip().lower() in {"1", "true", "yes"}


def normalized_linkedin_profile_url(value):
    value = str(value or "").strip()
    if not value:
        return ""
    parsed = urlparse(value if "://" in value else f"https://{value}")
    if parsed.scheme.lower() not in {"http", "https"}:
        return ""
    hostname = (parsed.hostname or "").lower().rstrip(".")
    if hostname not in {"linkedin.com", "www.linkedin.com"}:
        return ""
    path = re.sub(r"/+", "/", parsed.path).rstrip("/")
    match = re.fullmatch(r"/in/([^/]+)", path, re.IGNORECASE)
    if not match:
        return ""
    identifier = match.group(1).strip().lower()
    if not identifier:
        return ""
    return f"https://www.linkedin.com/in/{identifier}"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--candidates", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--cap", required=True, type=int)
    args = parser.parse_args()
    if args.cap <= 0:
        raise ValueError("cap must be positive")

    with args.candidates.open(encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    eligible, excluded = [], []
    seen = set()
    for row in rows:
        source_key = row.get("source_key", "")
        raw_linkedin = row.get("linkedin_url", "").strip()
        linkedin = normalized_linkedin_profile_url(raw_linkedin)
        status = row.get("initial_qualification_status", "")
        title_status = row.get("title_gate_status", "")
        identity_status = row.get("source_identity_status", "")
        if row.get("merge_status", "").strip().lower() == "review_required":
            excluded.append({"source_key": source_key, "reason": "merge_review_required"})
        elif status != "shortlisted":
            excluded.append({"source_key": source_key, "reason": "not_shortlisted"})
        elif title_status not in {"continue", "continue_provisionally"}:
            excluded.append({"source_key": source_key, "reason": "title_gate_not_eligible"})
        elif identity_status != "consistent":
            excluded.append({"source_key": source_key, "reason": "source_identity_not_consistent"})
        elif truthy(row.get("suppressed")):
            excluded.append({"source_key": source_key, "reason": "suppressed"})
        elif not raw_linkedin:
            excluded.append({"source_key": source_key, "reason": "missing_linkedin_url"})
        elif not linkedin:
            excluded.append({"source_key": source_key, "reason": "invalid_linkedin_url"})
        elif linkedin in seen:
            excluded.append({"source_key": source_key, "reason": "duplicate_linkedin_url"})
        else:
            seen.add(linkedin)
            eligible.append({"linkedin_url": linkedin, "source_key": source_key})

    if len(eligible) > args.cap:
        raise ValueError(f"eligible Harvest requests ({len(eligible)}) exceed approved cap ({args.cap})")
    manifest = {
        "actor_id": "harvestapi/linkedin-profile-scraper",
        "mode": "dry_run_manifest_only",
        "approved_cap": args.cap,
        "requested_count": len(eligible),
        "requests": eligible,
        "excluded": excluded,
        "external_call_approved": False,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"requested_count": len(eligible), "excluded_count": len(excluded)}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"build_harvest_manifest: {exc}", file=sys.stderr)
        sys.exit(1)
