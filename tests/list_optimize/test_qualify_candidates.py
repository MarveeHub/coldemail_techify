import csv
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "skills/list-optimize/scripts/qualify_candidates.py"
HARVEST_SCRIPT = ROOT / "skills/apify-lead-sourcing/scripts/build_harvest_manifest.py"
CONFIG = ROOT / "tests/fixtures/campaigns/example-campaign/leads/apify-source-config.json"
FIELDS = [
    "source_key", "email", "personal_email_raw", "first_name", "last_name", "full_name",
    "linkedin_url", "job_title", "headline", "company_name", "company_domain",
    "company_country", "country", "company_employee_count_raw", "company_employee_count_min",
    "company_employee_count_max", "company_revenue_raw", "company_revenue_usd_min",
    "company_revenue_usd_max", "industry", "company_industries_raw", "company_description",
    "keywords", "naics_code", "sam_uei", "sam_registration_source_url",
    "defense_relationship_type", "defense_exposure_evidence", "defense_exposure_source_url",
    "cui_status", "company_independence_status", "company_independence_evidence",
    "source_title_evidence_status", "merge_status",
    "suppressed", "unsubscribed", "prior_excluded", "prior_contact_excluded", "already_deployed",
]


class CheapQualificationTest(unittest.TestCase):
    def candidate(self, **updates):
        row = {
            "source_key": "apify:code_crafter/leads-finder:synthetic-1",
            "email": "alex@precision-defense.invalid",
            "first_name": "Alex", "last_name": "Rivera", "full_name": "Alex Rivera",
            "linkedin_url": "https://linkedin.com/in/alex-rivera",
            "job_title": "Owner", "headline": "Owner at Precision Defense",
            "company_name": "Precision Defense", "company_domain": "precision-defense.invalid",
            "company_country": "United States", "country": "Canada",
            "company_employee_count_raw": "125", "company_employee_count_min": "125",
            "company_employee_count_max": "125", "company_revenue_raw": "20000000",
            "company_revenue_usd_min": "20000000", "company_revenue_usd_max": "20000000",
            "industry": "Defense Manufacturing", "company_description": "Precision aerospace manufacturer",
            "keywords": "defense machining", "naics_code": "332710",
            "sam_uei": "SYNTHETICUEI123", "sam_registration_source_url": "https://sam.gov/entity/synthetic",
            "defense_relationship_type": "dod_award", "defense_exposure_evidence": "Synthetic DoD award",
            "defense_exposure_source_url": "https://usaspending.gov/award/synthetic", "cui_status": "unknown",
            "company_independence_status": "unknown", "company_independence_evidence": "",
            "source_title_evidence_status": "reliable",
            "merge_status": "merged", "suppressed": "false", "unsubscribed": "false",
            "prior_excluded": "false", "prior_contact_excluded": "false", "already_deployed": "false",
        }
        row.update(updates)
        return row

    def run_qualification(self, rows, config_path=CONFIG):
        temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(temp_dir.cleanup)
        temp = Path(temp_dir.name)
        source = temp / "candidates.csv"
        output, review, rejected = temp / "all.csv", temp / "review.csv", temp / "rejected.csv"
        with source.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=FIELDS)
            writer.writeheader()
            writer.writerows(rows)
        result = subprocess.run([
            sys.executable, str(SCRIPT), "--input", str(source), "--config", str(config_path),
            "--output", str(output), "--review-output", str(review), "--reject-output", str(rejected),
        ], check=False, capture_output=True, text=True)
        def read(path):
            with path.open(encoding="utf-8", newline="") as handle:
                return list(csv.DictReader(handle))
        return result, read(output), read(review), read(rejected)

    def test_clean_code_crafter_candidate_qualifies_using_company_not_person_geography(self):
        result, rows, reviews, rejected = self.run_qualification([self.candidate(country="Canada")])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(rows[0]["initial_qualification_status"], "shortlisted")
        self.assertEqual(rows[0]["title_gate_status"], "continue")
        self.assertEqual(reviews, [])
        self.assertEqual(rejected, [])

    def test_two_signal_source_identity_contradiction_requires_review(self):
        result, rows, reviews, _ = self.run_qualification([self.candidate(
            first_name="Manish", last_name="Talele", full_name="Manish Talele",
            linkedin_url="https://linkedin.com/in/douglas-greig", email="douglas.greig@tarus.invalid",
        )])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(rows[0]["source_identity_status"], "conflict")
        self.assertEqual(rows[0]["initial_qualification_status"], "insufficient_evidence")
        self.assertEqual(len(reviews), 1)

    def test_email_naming_alone_does_not_create_identity_conflict(self):
        _, rows, _, _ = self.run_qualification([self.candidate(email="unexpected.alias@precision-defense.invalid")])
        self.assertEqual(rows[0]["source_identity_status"], "consistent")
        self.assertEqual(rows[0]["initial_qualification_status"], "shortlisted")

    def test_us_person_with_non_us_company_is_rejected(self):
        _, rows, _, rejected = self.run_qualification([self.candidate(country="United States", company_country="Germany")])
        self.assertEqual(rows[0]["initial_qualification_status"], "disqualified")
        self.assertEqual(len(rejected), 1)

    def test_missing_company_country_requires_review_even_when_person_is_us_based(self):
        for company_country in ("", "unknown"):
            with self.subTest(company_country=company_country):
                _, rows, reviews, _ = self.run_qualification([self.candidate(country="United States", company_country=company_country)])
                self.assertEqual(rows[0]["initial_qualification_status"], "insufficient_evidence")
                self.assertIn("company_country_insufficient_evidence", json.loads(rows[0]["initial_qualification_reason_codes_json"]))
                self.assertEqual(len(reviews), 1)

    def test_employee_target_is_approximate_without_unapproved_hard_edges(self):
        cases = [
            ({"company_employee_count_raw": "25", "company_employee_count_min": "25", "company_employee_count_max": "25"}, "shortlisted"),
            ({"company_employee_count_raw": "125", "company_employee_count_min": "125", "company_employee_count_max": "125"}, "shortlisted"),
            ({"company_employee_count_raw": "250", "company_employee_count_min": "250", "company_employee_count_max": "250"}, "shortlisted"),
            ({"company_employee_count_raw": "24", "company_employee_count_min": "24", "company_employee_count_max": "24"}, "insufficient_evidence"),
            ({"company_employee_count_raw": "251", "company_employee_count_min": "251", "company_employee_count_max": "251"}, "insufficient_evidence"),
            ({"company_employee_count_raw": "1000", "company_employee_count_min": "1000", "company_employee_count_max": "1000"}, "insufficient_evidence"),
            ({"company_employee_count_raw": "51-200 employees", "company_employee_count_min": "51", "company_employee_count_max": "200"}, "shortlisted"),
            ({"company_employee_count_raw": "roughly 125", "company_employee_count_min": "125", "company_employee_count_max": "125"}, "insufficient_evidence"),
            ({"company_employee_count_raw": "200-300", "company_employee_count_min": "200", "company_employee_count_max": "300"}, "shortlisted"),
            ({"company_employee_count_raw": "1-10", "company_employee_count_min": "1", "company_employee_count_max": "10"}, "insufficient_evidence"),
        ]
        for update, expected in cases:
            with self.subTest(update=update):
                _, rows, _, _ = self.run_qualification([self.candidate(**update)])
                self.assertEqual(rows[0]["initial_qualification_status"], expected)

    def test_revenue_within_above_and_approximate(self):
        cases = [
            ({"company_revenue_raw": "25000000", "company_revenue_usd_min": "25000000", "company_revenue_usd_max": "25000000"}, "shortlisted"),
            ({"company_revenue_raw": "26000000", "company_revenue_usd_min": "26000000", "company_revenue_usd_max": "26000000"}, "disqualified"),
            ({"company_revenue_raw": "about $24M", "company_revenue_usd_min": "24000000", "company_revenue_usd_max": "24000000"}, "insufficient_evidence"),
        ]
        for update, expected in cases:
            with self.subTest(update=update):
                _, rows, _, _ = self.run_qualification([self.candidate(**update)])
                self.assertEqual(rows[0]["initial_qualification_status"], expected)

    def test_missing_revenue_does_not_drop_an_otherwise_qualified_company(self):
        _, rows, reviews, rejected = self.run_qualification([self.candidate(
            company_revenue_raw="",
            company_revenue_usd_min="",
            company_revenue_usd_max="",
        )])
        self.assertEqual(rows[0]["initial_qualification_status"], "shortlisted")
        self.assertIn("revenue_not_reported", json.loads(rows[0]["initial_qualification_reason_codes_json"]))
        self.assertEqual(reviews, [])
        self.assertEqual(rejected, [])

    def test_company_relevance_outcomes(self):
        cases = [
            ({"industry": "Aerospace Manufacturing"}, "shortlisted"),
            ({"industry": "Aerospace Manufacturing", "naics_code": ""}, "insufficient_evidence"),
            ({"industry": "Restaurant", "company_description": "Restaurant", "keywords": "hospitality", "naics_code": ""}, "disqualified"),
            ({"industry": "", "company_description": "", "keywords": "", "naics_code": ""}, "insufficient_evidence"),
            ({"defense_exposure_evidence": ""}, "insufficient_evidence"),
            ({"defense_exposure_evidence": "unknown"}, "insufficient_evidence"),
        ]
        for update, expected in cases:
            with self.subTest(update=update):
                _, rows, _, _ = self.run_qualification([self.candidate(**update)])
                self.assertEqual(rows[0]["initial_qualification_status"], expected)

    def test_source_backed_roles_and_authorized_compounds_continue(self):
        for title in (
            "Owner", "Co-Owner", "Minority Owner", "Majority Owner", "Managing Owner",
            "President", "General Manager", "GM", "Owner / President", "President / Owner",
            "Owner / Founder", "President & CEO",
        ):
            with self.subTest(title=title):
                _, rows, _, _ = self.run_qualification([self.candidate(job_title=title)])
                self.assertEqual(rows[0]["title_gate_status"], "continue")
                self.assertEqual(rows[0]["initial_qualification_status"], "shortlisted")

    def test_clear_non_target_title_rejects_but_missing_vague_or_conflicting_is_provisional(self):
        cases = [
            ({"job_title": "Sales Manager", "headline": "Sales Manager"}, "reject", "disqualified"),
            ({"job_title": "Vice President", "headline": "Vice President"}, "reject", "disqualified"),
            ({"job_title": "Product Owner", "headline": "Product Owner"}, "reject", "disqualified"),
            ({"job_title": "CEO", "headline": "CEO"}, "reject", "disqualified"),
            ({"job_title": "Chief Executive Officer", "headline": "Chief Executive Officer"}, "reject", "disqualified"),
            ({"job_title": "Founder", "headline": "Founder"}, "reject", "disqualified"),
            ({"job_title": "COO", "headline": "COO"}, "reject", "disqualified"),
            ({"job_title": "Plant General Manager", "headline": "Plant General Manager"}, "continue_provisionally", "shortlisted"),
            ({"job_title": "Site General Manager", "headline": "Site General Manager"}, "continue_provisionally", "shortlisted"),
            ({"job_title": "", "headline": "Senior Account Manager"}, "continue_provisionally", "shortlisted"),
            ({"job_title": "Executive", "headline": "Executive"}, "continue_provisionally", "shortlisted"),
            ({"job_title": "Sales Manager", "headline": "Minority Owner"}, "continue_provisionally", "shortlisted"),
            ({"job_title": "Owner", "source_title_evidence_status": "stale"}, "continue_provisionally", "shortlisted"),
            ({"job_title": "Owner", "source_title_evidence_status": "conflicting"}, "continue_provisionally", "shortlisted"),
        ]
        for update, title_status, qualification in cases:
            with self.subTest(update=update):
                _, rows, _, _ = self.run_qualification([self.candidate(**update)])
                self.assertEqual(rows[0]["title_gate_status"], title_status)
                self.assertEqual(rows[0]["initial_qualification_status"], qualification)

    def test_cui_state_is_preserved_and_harvest_cannot_resolve_it(self):
        cases = [
            ("confirmed", "continue", "shortlisted"),
            ("strong_indicator", "continue", "shortlisted"),
            ("unknown", "continue_provisionally", "shortlisted"),
            ("confirmed_no", "reject", "disqualified"),
        ]
        for cui_status, gate_status, qualification in cases:
            with self.subTest(cui_status=cui_status):
                _, rows, _, _ = self.run_qualification([self.candidate(cui_status=cui_status)])
                self.assertEqual(rows[0]["cui_status"], cui_status)
                self.assertEqual(rows[0]["cui_gate_status"], gate_status)
                self.assertEqual(rows[0]["initial_qualification_status"], qualification)

    def test_independence_confirmed_non_independent_and_unknown(self):
        cases = [
            ({"company_independence_status": "confirmed_independent", "company_independence_evidence": "Reviewed ownership record"}, "continue", "shortlisted"),
            ({"company_independence_status": "confirmed_non_independent", "company_independence_evidence": "Reviewed ownership record"}, "reject", "disqualified"),
            ({"company_independence_status": "unknown", "company_independence_evidence": ""}, "continue_provisionally", "shortlisted"),
            ({"company_description": "A wholly owned subsidiary of Synthetic Holdings"}, "reject", "disqualified"),
        ]
        for update, gate_status, qualification in cases:
            with self.subTest(update=update):
                _, rows, _, _ = self.run_qualification([self.candidate(**update)])
                self.assertEqual(rows[0]["independence_gate_status"], gate_status)
                self.assertEqual(rows[0]["initial_qualification_status"], qualification)
        _, rows, _, _ = self.run_qualification([self.candidate()])
        self.assertEqual(rows[0]["company_independence_status"], "unknown")

    def test_sam_and_award_or_prime_evidence_are_both_required(self):
        cases = [
            ({}, "shortlisted"),
            ({"sam_uei": "", "sam_registration_source_url": ""}, "insufficient_evidence"),
            ({"sam_registration_source_url": "not-a-url"}, "insufficient_evidence"),
            ({"defense_relationship_type": "", "defense_exposure_evidence": "", "defense_exposure_source_url": ""}, "insufficient_evidence"),
            ({"defense_relationship_type": "generic_defense_keyword"}, "insufficient_evidence"),
            ({"defense_exposure_source_url": "not-a-url"}, "insufficient_evidence"),
            ({"defense_relationship_type": "credible_prime_contract", "defense_exposure_evidence": "Retained prime contract", "defense_exposure_source_url": "https://prime.invalid/contract/synthetic"}, "shortlisted"),
        ]
        for update, expected in cases:
            with self.subTest(update=update):
                _, rows, _, _ = self.run_qualification([self.candidate(**update)])
                self.assertEqual(rows[0]["initial_qualification_status"], expected)

    def test_personal_or_free_source_email_is_never_canonical(self):
        _, rows, _, _ = self.run_qualification([self.candidate(email="alex@gmail.com")])
        self.assertEqual(rows[0]["email"], "")
        self.assertEqual(rows[0]["personal_email_raw"], "alex@gmail.com")
        self.assertEqual(rows[0]["work_email_status"], "missing_personal_or_free_only")
        self.assertEqual(rows[0]["initial_qualification_status"], "shortlisted")

    def test_distinct_people_at_same_company_remain_distinct(self):
        second = self.candidate(
            source_key="apify:code_crafter/leads-finder:synthetic-2", email="jamie@precision-defense.invalid",
            first_name="Jamie", last_name="Chen", full_name="Jamie Chen",
            linkedin_url="https://linkedin.com/in/jamie-chen",
        )
        _, rows, _, _ = self.run_qualification([self.candidate(), second])
        self.assertEqual(len(rows), 2)
        self.assertEqual({row["source_key"] for row in rows}, {
            "apify:code_crafter/leads-finder:synthetic-1", "apify:code_crafter/leads-finder:synthetic-2",
        })

    def test_suppression_and_history_flags_block_harvest_eligibility(self):
        for field in ("suppressed", "unsubscribed", "prior_excluded", "prior_contact_excluded", "already_deployed"):
            with self.subTest(field=field):
                _, rows, _, rejected = self.run_qualification([self.candidate(**{field: "true"})])
                self.assertEqual(rows[0]["initial_qualification_status"], "do_not_contact")
                self.assertEqual(len(rejected), 1)

    def test_employee_bounds_clear_reject_thresholds_and_titles_come_from_campaign_config(self):
        temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(temp_dir.cleanup)
        config_path = Path(temp_dir.name) / "source-config.json"
        config = json.loads(CONFIG.read_text(encoding="utf-8"))
        config["canonical_input"]["company_profile"]["employee_count_approximate"] = {"min": 50, "max": 100}
        config["cheap_qualification"]["company_profile"]["employee_count"]["clear_reject_above"] = 110
        config["cheap_qualification"]["contacts"]["authorized_role_component_patterns"] = ["^director$"]
        config_path.write_text(json.dumps(config), encoding="utf-8")
        _, rows, _, _ = self.run_qualification([self.candidate(job_title="Director")], config_path)
        self.assertEqual(rows[0]["title_gate_status"], "continue")
        self.assertEqual(rows[0]["initial_qualification_status"], "disqualified")
        self.assertIn("employee_count_clearly_above_target", json.loads(rows[0]["initial_qualification_reason_codes_json"]))

    def test_only_company_eligible_and_title_eligible_or_provisional_rows_reach_harvest(self):
        candidates = [
            self.candidate(source_key="qualified", linkedin_url="https://linkedin.com/in/qualified"),
            self.candidate(source_key="provisional", linkedin_url="https://linkedin.com/in/provisional", job_title="", headline="Senior Account Manager"),
            self.candidate(source_key="non-us", linkedin_url="https://linkedin.com/in/non-us", company_country="Germany"),
            self.candidate(source_key="identity-conflict", first_name="Manish", last_name="Talele", full_name="Manish Talele", linkedin_url="https://linkedin.com/in/douglas-greig", email="douglas.greig@tarus.invalid"),
        ]
        result, rows, _, _ = self.run_qualification(candidates)
        self.assertEqual(result.returncode, 0, result.stderr)
        temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(temp_dir.cleanup)
        temp = Path(temp_dir.name)
        qualified, manifest_path = temp / "qualified.csv", temp / "manifest.json"
        with qualified.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=rows[0].keys())
            writer.writeheader()
            writer.writerows(rows)
        manifest_result = subprocess.run([
            sys.executable, str(HARVEST_SCRIPT), "--candidates", str(qualified),
            "--output", str(manifest_path), "--cap", "2",
        ], check=False, capture_output=True, text=True)
        self.assertEqual(manifest_result.returncode, 0, manifest_result.stderr)
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual({item["source_key"] for item in manifest["requests"]}, {"qualified", "provisional"})


if __name__ == "__main__":
    unittest.main()
