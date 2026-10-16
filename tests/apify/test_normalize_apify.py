import csv
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
NORMALIZER = ROOT / "skills/apify-lead-sourcing/scripts/normalize_apify.py"
PRIMARY_MAPPING = ROOT / "tests/fixtures/campaigns/example-campaign/leads/apify-mapping.json"
OBSERVED_LEADS_FINDER_FIELDS = {
    "city", "company_annual_revenue", "company_annual_revenue_clean", "company_city",
    "company_country", "company_description", "company_domain", "company_founded_year",
    "company_full_address", "company_linkedin", "company_linkedin_uid", "company_name",
    "company_phone", "company_postal_code", "company_size", "company_state",
    "company_street_address", "company_technologies", "company_total_funding",
    "company_total_funding_clean", "company_website", "country", "email", "first_name",
    "full_name", "functional_level", "headline", "industry", "job_title", "keywords",
    "last_name", "linkedin", "mobile_number", "personal_email", "seniority_level", "state",
}


class NormalizeApifyTest(unittest.TestCase):
    def run_normalizer(self, records, mapping_path=PRIMARY_MAPPING, actor_id="code_crafter/leads-finder"):
        temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(temp_dir.cleanup)
        temp = Path(temp_dir.name)
        input_path = temp / "raw.json"
        output_path = temp / "candidates.csv"
        input_path.write_text(json.dumps(records), encoding="utf-8")
        result = subprocess.run([
            sys.executable, str(NORMALIZER),
            "--input", str(input_path),
            "--mapping", str(mapping_path),
            "--output", str(output_path),
            "--actor-id", actor_id,
            "--run-id", "synthetic-run",
            "--dataset-id", "synthetic-dataset",
        ], check=False, capture_output=True, text=True)
        rows = []
        if output_path.exists():
            with output_path.open(encoding="utf-8", newline="") as handle:
                rows = list(csv.DictReader(handle))
        return result, rows

    def test_preserves_raw_evidence_and_normalizes_only_unambiguous_values(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            temp = Path(temp_dir)
            input_path = temp / "raw.json"
            mapping_path = temp / "mapping.json"
            output_path = temp / "candidates.csv"
            input_path.write_text(json.dumps([
                {
                    "id": "synthetic-1",
                    "email": "FAKE@EXAMPLE.INVALID",
                    "domain": "EXAMPLE.INVALID",
                    "employees": "20-300 employees",
                    "employeesMin": 20,
                    "employeesMax": "about 300",
                    "revenue": "under $50M",
                    "revenueMax": 50000000,
                    "samUei": "SYNTHETICUEI123",
                    "samSource": "https://sam.gov/entity/synthetic",
                    "relationshipType": "dod_award",
                    "defenseEvidence": "Synthetic retained award",
                    "defenseSource": "https://usaspending.gov/award/synthetic",
                    "independenceStatus": "unknown",
                    "independenceEvidence": "",
                    "titleEvidenceStatus": "reliable",
                    "observedAt": "2026-08-09T00:00:00Z",
                }
            ]), encoding="utf-8")
            mapping_path.write_text(json.dumps({"fields": {
                "source_id": "id",
                "email": "email",
                "company_domain": "domain",
                "company_employee_count_raw": "employees",
                "company_employee_count_min": "employeesMin",
                "company_employee_count_max": "employeesMax",
                "company_revenue_raw": "revenue",
                "company_revenue_usd_max": "revenueMax",
                "sam_uei": "samUei",
                "sam_registration_source_url": "samSource",
                "defense_relationship_type": "relationshipType",
                "defense_exposure_evidence": "defenseEvidence",
                "defense_exposure_source_url": "defenseSource",
                "company_independence_status": "independenceStatus",
                "company_independence_evidence": "independenceEvidence",
                "source_title_evidence_status": "titleEvidenceStatus",
                "evidence_observed_at": "observedAt",
            }}), encoding="utf-8")

            result = subprocess.run([
                sys.executable, str(NORMALIZER),
                "--input", str(input_path),
                "--mapping", str(mapping_path),
                "--output", str(output_path),
                "--actor-id", "synthetic/actor",
                "--run-id", "synthetic-run",
                "--dataset-id", "synthetic-dataset",
            ], check=False, capture_output=True, text=True)

            self.assertEqual(result.returncode, 0, result.stderr)
            with output_path.open(encoding="utf-8", newline="") as handle:
                row = next(csv.DictReader(handle))
            self.assertEqual(row["email"], "fake@example.invalid")
            self.assertEqual(row["company_domain"], "example.invalid")
            self.assertEqual(row["company_employee_count_raw"], "20-300 employees")
            self.assertEqual(row["company_employee_count_min"], "20")
            self.assertEqual(row["company_employee_count_max"], "")
            self.assertEqual(row["company_revenue_raw"], "under $50M")
            self.assertEqual(row["company_revenue_usd_max"], "50000000")
            self.assertEqual(row["sam_uei"], "SYNTHETICUEI123")
            self.assertEqual(row["sam_registration_source_url"], "https://sam.gov/entity/synthetic")
            self.assertEqual(row["defense_relationship_type"], "dod_award")
            self.assertEqual(row["company_independence_status"], "unknown")
            self.assertEqual(row["source_title_evidence_status"], "reliable")
            self.assertEqual(row["evidence_observed_at"], "1786233600000")
            self.assertEqual(row["cui_status"], "unknown")
            self.assertEqual(row["source_key"], "apify:synthetic/actor:synthetic-1")

    def test_primary_mapping_uses_only_exact_observed_actor_fields(self):
        mapping = json.loads(PRIMARY_MAPPING.read_text(encoding="utf-8"))
        self.assertEqual(set(mapping["observed_output_fields"]), OBSERVED_LEADS_FINDER_FIELDS)
        mapped_paths = {
            path
            for paths in mapping["fields"].values()
            for path in ([paths] if isinstance(paths, str) else paths)
        }
        self.assertLessEqual(mapped_paths, OBSERVED_LEADS_FINDER_FIELDS)
        self.assertNotIn("personal_email", mapping["fields"]["source_id"])
        self.assertEqual(mapping["fields"]["email"], "email")

    def test_primary_mapping_preserves_filter_leakage_context_without_qualifying(self):
        result, rows = self.run_normalizer([{
            "linkedin": "https://www.linkedin.com/in/synthetic-candidate",
            "email": "SYNTHETIC@EXAMPLE.INVALID",
            "personal_email": "private-synthetic@example.invalid",
            "first_name": "Synthetic",
            "last_name": "Candidate",
            "full_name": "Synthetic Candidate",
            "job_title": "Sales Manager",
            "headline": "Synthetic non-qualifying profile",
            "seniority_level": "Manager",
            "functional_level": "Sales",
            "mobile_number": "+1-555-0100",
            "city": "Toronto",
            "state": "Ontario",
            "country": "Canada",
            "company_name": "Synthetic Example Company",
            "company_domain": "EXAMPLE.INVALID",
            "company_website": "https://example.invalid",
            "company_linkedin": "https://www.linkedin.com/company/synthetic-example",
            "company_linkedin_uid": "synthetic-company-uid",
            "company_phone": "+1-555-0101",
            "company_city": "Toronto",
            "company_state": "Ontario",
            "company_country": "Canada",
            "company_postal_code": "A0A 0A0",
            "company_full_address": "100 Synthetic Way, Toronto",
            "company_size": "51-200 employees",
            "company_annual_revenue": "42000000",
            "company_annual_revenue_clean": "42M",
            "industry": "Retail",
            "company_description": "Synthetic retail company with no asserted defense relevance.",
            "keywords": "retail, consumer",
            "company_technologies": "synthetic-crm",
            "company_founded_year": "2001",
            "company_total_funding": "$2M",
            "company_total_funding_clean": "2000000",
        }])

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["email"], "synthetic@example.invalid")
        self.assertEqual(row["personal_email_raw"], "private-synthetic@example.invalid")
        self.assertEqual(row["company_country"], "Canada")
        self.assertEqual(row["job_title"], "Sales Manager")
        self.assertEqual(row["industry"], "Retail")
        self.assertEqual(row["company_description"], "Synthetic retail company with no asserted defense relevance.")
        self.assertEqual(row["keywords"], "retail, consumer")
        self.assertEqual(row["company_employee_count_raw"], "51-200 employees")
        self.assertEqual(row["company_employee_count_min"], "51")
        self.assertEqual(row["company_employee_count_max"], "200")
        self.assertEqual(row["company_revenue_raw"], "42000000")
        self.assertEqual(row["company_revenue_usd_min"], "42000000")
        self.assertEqual(row["company_revenue_usd_max"], "42000000")
        self.assertEqual(row["defense_exposure_evidence"], "")
        self.assertEqual(row["cui_status"], "unknown")

    def test_personal_email_never_fills_missing_work_email(self):
        result, rows = self.run_normalizer([{
            "linkedin": "https://www.linkedin.com/in/synthetic-personal-only",
            "email": "",
            "personal_email": "personal-only@example.invalid",
            "first_name": "Personal",
            "last_name": "Only",
            "company_name": "Synthetic Personal Only Company",
        }])

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["email"], "")
        self.assertEqual(rows[0]["personal_email_raw"], "personal-only@example.invalid")
        self.assertEqual(rows[0]["source_id"], "https://www.linkedin.com/in/synthetic-personal-only")


if __name__ == "__main__":
    unittest.main()
