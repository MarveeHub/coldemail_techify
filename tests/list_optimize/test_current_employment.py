import csv
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "skills/list-optimize/scripts/validate_current_employment.py"
MAPPING = ROOT / "tests/fixtures/campaigns/example-campaign/leads/apify-harvest-mapping.json"
SOURCE_CONFIG = ROOT / "tests/fixtures/campaigns/example-campaign/leads/apify-source-config.json"
FIELDS = [
    "source_key", "email", "first_name", "last_name", "linkedin_url", "job_title", "company_name", "company_domain",
    "company_website", "company_linkedin_url", "company_linkedin_uid",
    "candidate_email_provenance_json",
]


class CurrentEmploymentTest(unittest.TestCase):
    def run_validation(self, candidate, harvest):
        temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(temp_dir.cleanup)
        temp = Path(temp_dir.name)
        candidates, results = temp / "candidates.csv", temp / "harvest.json"
        output, review = temp / "validated.csv", temp / "review.csv"
        with candidates.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=FIELDS)
            writer.writeheader()
            writer.writerow(candidate)
        results.write_text(json.dumps(harvest), encoding="utf-8")
        result = subprocess.run([
            sys.executable, str(SCRIPT), "--candidates", str(candidates), "--harvest-results", str(results),
            "--mapping", str(MAPPING), "--source-config", str(SOURCE_CONFIG),
            "--output", str(output), "--review-output", str(review),
        ], check=False, capture_output=True, text=True)
        with output.open(encoding="utf-8", newline="") as handle:
            row = next(csv.DictReader(handle))
        with review.open(encoding="utf-8", newline="") as handle:
            reviews = list(csv.DictReader(handle))
        return result, row, reviews

    def candidate(self, email="old@old-company.invalid"):
        provenance = [{
            "email": email, "actor_id": "code_crafter/leads-finder", "source_key": "source-1",
            "source_type": "code_crafter", "company_name": "Synthetic Current Co",
            "company_domain": "old-company.invalid", "state": "candidate",
        }]
        return {
            "source_key": "source-1",
            "email": email,
            "first_name": "Synthetic",
            "last_name": "Person",
            "linkedin_url": "https://linkedin.com/in/synthetic-current-person",
            "job_title": "General Manager",
            "company_name": "Synthetic Current Co",
            "company_domain": "current-company.invalid",
            "company_website": "https://current-company.invalid",
            "company_linkedin_url": "https://linkedin.com/company/synthetic-current",
            "company_linkedin_uid": "company-123",
            "candidate_email_provenance_json": json.dumps(provenance),
        }

    def harvest(self, emails=None, company_name="Synthetic Current Co", domain="current-company.invalid", title="President"):
        return [{
            "id": "harvest-profile-1",
            "publicIdentifier": "synthetic-current-person",
            "linkedinUrl": "https://www.linkedin.com/in/synthetic-current-person/",
            "firstName": "Synthetic",
            "lastName": "Person",
            "companyWebsites": [{"url": f"https://{domain}", "domain": domain, "validEmailServer": True}],
            "emails": emails or [],
            "headline": "Synthetic profile",
            "location": "United States",
            "verified": True,
            "currentPosition": [{
                "position": title,
                "companyName": company_name,
                "companyLinkedinUrl": "https://linkedin.com/company/synthetic-current",
                "companyId": "company-123",
                "endDate": {"text": "Present"},
                "company": {
                    "id": "company-123", "linkedinUrl": "https://linkedin.com/company/synthetic-current",
                    "name": company_name, "website": f"https://{domain}",
                    "employeeCountRange": {"start": 51, "end": 200},
                },
            }],
            "experience": [],
            "originalQuery": "https://linkedin.com/in/synthetic-current-person",
        }]

    def test_employment_stage_ignores_email_and_routes_missing_address_to_separate_search(self):
        emails = [
            {"email": "current@current-company.invalid", "deliverable": True, "catchAllDomain": False,
             "validEmailServer": True, "free": False, "status": "good", "qualityScore": 99},
            {"email": "personal@example.invalid", "deliverable": True, "catchAllDomain": False,
             "validEmailServer": True, "free": True, "status": "good", "qualityScore": 100},
        ]
        result, row, reviews = self.run_validation(self.candidate(), self.harvest(emails=emails))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "confirmed")
        self.assertEqual(row["first_name_trusted"], "true")
        self.assertEqual(row["validated_job_title"], "President")
        self.assertEqual(row["job_title"], "President")
        self.assertEqual(row["sourced_job_title"], "General Manager")
        self.assertIn("title_refreshed", json.loads(row["employment_reason_codes_json"]))
        self.assertEqual(row["validated_title_gate_status"], "continue")
        self.assertEqual(row["selected_work_email"], "")
        self.assertEqual(row["email"], "")
        self.assertEqual(row["email_route"], "needs_email_enrichment")
        self.assertEqual(json.loads(row["selected_email_provenance_json"]), [])
        all_emails = json.loads(row["candidate_email_provenance_json"])
        self.assertFalse(any(item.get("source_type") == "harvest" for item in all_emails))
        self.assertEqual(reviews, [])
        self.assertNotIn("deployable", row)

    def test_missing_harvest_name_keeps_confirmed_employment_but_not_name_trust(self):
        harvest = self.harvest()
        harvest[0]["firstName"] = ""
        result, row, _reviews = self.run_validation(
            self.candidate(email="same@current-company.invalid"), harvest
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "confirmed")
        self.assertEqual(row["first_name_trusted"], "false")

    def test_original_query_can_identify_a_profile_without_a_returned_url(self):
        harvest = self.harvest()
        harvest[0]["linkedinUrl"] = ""
        result, row, _reviews = self.run_validation(
            self.candidate(email="same@current-company.invalid"), harvest
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "confirmed")
        self.assertEqual(row["first_name_trusted"], "true")

    def test_query_match_does_not_trust_a_different_returned_profile_url(self):
        harvest = self.harvest()
        harvest[0]["linkedinUrl"] = "https://linkedin.com/in/different-person"
        result, row, _reviews = self.run_validation(
            self.candidate(email="same@current-company.invalid"), harvest
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "confirmed")
        self.assertEqual(row["first_name_trusted"], "false")

    def test_string_present_end_date_is_current_compatible(self):
        harvest = self.harvest()
        harvest[0]["currentPosition"][0]["endDate"] = "Present"
        result, row, reviews = self.run_validation(self.candidate(email="same@current-company.invalid"), harvest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "confirmed")
        self.assertEqual(reviews, [])

    def test_null_and_missing_end_date_are_current_compatible(self):
        for mode in ("null", "missing"):
            with self.subTest(mode=mode):
                harvest = self.harvest()
                if mode == "null":
                    harvest[0]["currentPosition"][0]["endDate"] = None
                else:
                    del harvest[0]["currentPosition"][0]["endDate"]
                result, row, reviews = self.run_validation(self.candidate(email="same@current-company.invalid"), harvest)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(row["employment_validation_status"], "confirmed")
                self.assertEqual(reviews, [])

    def test_genuine_ended_position_is_unresolved_for_review(self):
        harvest = self.harvest()
        harvest[0]["currentPosition"][0]["endDate"] = {"text": "May 2024"}
        result, row, reviews = self.run_validation(self.candidate(), harvest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "unresolved")
        self.assertEqual(row["email_route"], "blocked_employment_review")
        self.assertIn("current_position_has_end_date", json.loads(row["employment_reason_codes_json"]))
        self.assertEqual(len(reviews), 1)

    def test_ambiguous_populated_end_date_fails_safely_to_review(self):
        harvest = self.harvest()
        harvest[0]["currentPosition"][0]["endDate"] = {"unexpected": "value"}
        result, row, reviews = self.run_validation(self.candidate(), harvest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "unresolved")
        self.assertIn("current_position_end_date_ambiguous", json.loads(row["employment_reason_codes_json"]))
        self.assertEqual(len(reviews), 1)

    def test_harvest_company_icp_fields_do_not_overwrite_source_facts(self):
        harvest = self.harvest()
        harvest[0]["currentPosition"][0]["company"]["employeeCountRange"] = {"start": 200, "end": 51}
        result, row, _reviews = self.run_validation(self.candidate(email="same@current-company.invalid"), harvest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("validated_company_employee_count_raw", row)
        self.assertNotIn("validated_company_description", row)

    def test_source_work_email_is_retained_and_harvest_provenance_is_not_added(self):
        candidate = self.candidate(email="same@current-company.invalid")
        emails = [{"email": "same@current-company.invalid", "free": False, "catchAllDomain": False,
                   "deliverable": False, "status": "unknown", "qualityScore": 1}]
        result, row, _reviews = self.run_validation(candidate, self.harvest(emails=emails))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["selected_work_email"], "same@current-company.invalid")
        self.assertEqual(row["email_route"], "email_verification")
        selected = json.loads(row["selected_email_provenance_json"])
        self.assertEqual({item["source_type"] for item in selected}, {"code_crafter"})
        self.assertFalse(any(item.get("source_type") == "harvest" for item in json.loads(row["candidate_email_provenance_json"])))

    def test_employment_stage_ignores_multiple_emails_and_routes_to_separate_search(self):
        emails = [
            {"email": "one@current-company.invalid", "free": False, "catchAllDomain": False},
            {"email": "two@current-company.invalid", "free": False, "catchAllDomain": False},
        ]
        result, row, reviews = self.run_validation(self.candidate(email=""), self.harvest(emails=emails))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["selected_work_email"], "")
        self.assertEqual(row["email_route"], "needs_email_enrichment")
        self.assertEqual(reviews, [])

    def test_company_mismatch_blocks_email_and_requires_requalification(self):
        harvest = self.harvest(
            emails=[{"email": "current@different.invalid", "free": False, "catchAllDomain": False}],
            company_name="Different Current Co",
            domain="different.invalid",
        )
        harvest[0]["currentPosition"][0]["companyLinkedinUrl"] = "https://linkedin.com/company/different"
        harvest[0]["currentPosition"][0]["companyId"] = "different-456"
        harvest[0]["currentPosition"][0]["company"]["linkedinUrl"] = "https://linkedin.com/company/different"
        harvest[0]["currentPosition"][0]["company"]["id"] = "different-456"
        result, row, reviews = self.run_validation(self.candidate(), harvest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "mismatch")
        self.assertEqual(row["current_company_requalification_required"], "true")
        self.assertEqual(row["email_route"], "blocked_current_company_requalification")
        self.assertFalse(any(
            item.get("source_type") == "harvest"
            for item in json.loads(row["candidate_email_provenance_json"])
        ))
        self.assertEqual(row["selected_work_email"], "")
        self.assertEqual(len(reviews), 1)

    def test_employment_stage_ignores_catch_all_email_and_routes_to_separate_search(self):
        emails = [{"email": "catchall@current-company.invalid", "free": False, "catchAllDomain": True}]
        result, row, reviews = self.run_validation(self.candidate(email=""), self.harvest(emails=emails))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["email_route"], "needs_email_enrichment")
        self.assertEqual(row["selected_work_email"], "")
        self.assertEqual(reviews, [])

    def test_null_free_flag_cannot_be_assumed_non_personal(self):
        emails = [{"email": "unknown@current-company.invalid", "free": None, "catchAllDomain": False}]
        result, row, _reviews = self.run_validation(self.candidate(email=""), self.harvest(emails=emails))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["email_route"], "needs_email_enrichment")
        self.assertFalse(any(
            item.get("source_type") == "harvest"
            for item in json.loads(row["candidate_email_provenance_json"])
        ))

    def test_same_company_multiple_current_roles_continue_on_qualifying_role(self):
        harvest = self.harvest(title="Senior Account Manager")
        owner = json.loads(json.dumps(harvest[0]["currentPosition"][0]))
        owner["position"] = "Minority Owner"
        harvest[0]["currentPosition"].append(owner)
        result, row, reviews = self.run_validation(self.candidate(email="same@current-company.invalid"), harvest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "confirmed")
        self.assertEqual(row["validated_job_title"], "Minority Owner")
        self.assertEqual(row["validated_title_gate_status"], "continue")
        self.assertEqual(row["email_route"], "email_verification")
        self.assertEqual(reviews, [])

    def test_present_experience_role_is_inspected_with_current_positions(self):
        harvest = self.harvest(title="Senior Account Manager")
        owner = json.loads(json.dumps(harvest[0]["currentPosition"][0]))
        owner["position"] = "Managing Owner"
        owner["endDate"] = "Present"
        harvest[0]["experience"] = [owner]
        result, row, reviews = self.run_validation(self.candidate(email="same@current-company.invalid"), harvest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["validated_job_title"], "Managing Owner")
        self.assertEqual(row["validated_title_gate_status"], "continue")
        self.assertEqual(reviews, [])

    def test_strong_target_company_match_survives_other_current_roles(self):
        harvest = self.harvest(title="President")
        other = json.loads(json.dumps(harvest[0]["currentPosition"][0]))
        other.update({
            "position": "Owner", "companyName": "Other Current Co",
            "companyLinkedinUrl": "https://linkedin.com/company/other-current", "companyId": "company-999",
        })
        other["company"].update({
            "id": "company-999", "linkedinUrl": "https://linkedin.com/company/other-current",
            "name": "Other Current Co", "website": "https://other-current.invalid",
        })
        harvest[0]["currentPosition"].append(other)
        result, row, reviews = self.run_validation(self.candidate(email="same@current-company.invalid"), harvest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "confirmed")
        self.assertEqual(row["validated_company_domain"], "current-company.invalid")
        self.assertEqual(row["email_route"], "email_verification")
        self.assertEqual(reviews, [])

    def test_multiple_current_companies_without_target_match_still_stop(self):
        harvest = self.harvest(title="President", company_name="Other Current Co", domain="other-current.invalid")
        harvest[0]["currentPosition"][0]["companyLinkedinUrl"] = "https://linkedin.com/company/other-current"
        harvest[0]["currentPosition"][0]["companyId"] = "company-999"
        harvest[0]["currentPosition"][0]["company"].update({
            "id": "company-999", "linkedinUrl": "https://linkedin.com/company/other-current",
            "name": "Other Current Co", "website": "https://other-current.invalid",
        })
        another = json.loads(json.dumps(harvest[0]["currentPosition"][0]))
        another.update({
            "companyName": "Another Current Co",
            "companyLinkedinUrl": "https://linkedin.com/company/another-current", "companyId": "company-998",
        })
        another["company"].update({
            "id": "company-998", "linkedinUrl": "https://linkedin.com/company/another-current",
            "name": "Another Current Co", "website": "https://another-current.invalid",
        })
        harvest[0]["currentPosition"].append(another)
        result, row, reviews = self.run_validation(self.candidate(), harvest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "unresolved")
        self.assertEqual(row["email_route"], "blocked_employment_review")
        self.assertIn("multiple_current_companies", json.loads(row["employment_reason_codes_json"]))
        self.assertEqual(len(reviews), 1)

    def test_provider_canonical_profile_url_is_accepted_when_original_query_matches(self):
        harvest = self.harvest()
        harvest[0]["linkedinUrl"] = "https://www.linkedin.com/in/provider-canonical-profile"
        harvest[0]["originalQuery"] = {"url": "https://linkedin.com/in/synthetic-current-person"}
        result, row, reviews = self.run_validation(
            self.candidate(email="same@current-company.invalid"), harvest
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "confirmed")
        self.assertNotIn("person_identity_conflict", json.loads(row["employment_reason_codes_json"]))
        self.assertEqual(reviews, [])

    def test_strong_company_identity_retains_source_domain_when_harvest_omits_website(self):
        harvest = self.harvest()
        position = harvest[0]["currentPosition"][0]
        position.pop("company")
        harvest[0].pop("companyWebsites")
        result, row, reviews = self.run_validation(
            self.candidate(email="same@current-company.invalid"), harvest
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "confirmed")
        self.assertEqual(row["validated_company_domain"], "current-company.invalid")
        self.assertEqual(row["email_route"], "email_verification")
        self.assertEqual(reviews, [])

    def test_reliable_non_target_titles_reject_before_email_routing(self):
        for title in ("CEO", "Chief Executive Officer", "Founder", "COO", "Product Owner"):
            with self.subTest(title=title):
                result, row, reviews = self.run_validation(
                    self.candidate(email="same@current-company.invalid"), self.harvest(title=title)
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(row["employment_validation_status"], "confirmed")
                self.assertEqual(row["validated_title_gate_status"], "reject")
                self.assertEqual(row["validated_title_reason_code"], "current_title_non_target")
                self.assertEqual(row["selected_work_email"], "")
                self.assertEqual(row["email_route"], "blocked_title_not_eligible")
                self.assertEqual(len(reviews), 1)

    def test_authorized_ownership_and_compound_titles_qualify(self):
        for title in ("Co-Owner", "Managing Owner", "President & CEO", "Owner / Founder"):
            with self.subTest(title=title):
                result, row, reviews = self.run_validation(
                    self.candidate(email="same@current-company.invalid"), self.harvest(title=title)
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(row["validated_title_gate_status"], "continue")
                self.assertEqual(row["email_route"], "email_verification")
                self.assertEqual(reviews, [])

    def test_plant_and_site_general_manager_are_provisional_and_stop_proof(self):
        for title in ("Plant General Manager", "Site General Manager", "Plant GM", "Site GM"):
            with self.subTest(title=title):
                result, row, reviews = self.run_validation(
                    self.candidate(email="same@current-company.invalid"), self.harvest(title=title)
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(row["employment_validation_status"], "confirmed")
                self.assertEqual(row["validated_title_gate_status"], "continue_provisionally")
                self.assertEqual(row["email_route"], "blocked_title_ambiguous")
                self.assertEqual(len(reviews), 1)

    def test_missing_profile_is_unresolved_and_never_routes_to_verification(self):
        result, row, reviews = self.run_validation(self.candidate(), [])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "unresolved")
        self.assertEqual(row["email_route"], "blocked_employment_review")
        self.assertEqual(len(reviews), 1)

    def test_conflicting_harvest_person_identity_stops(self):
        harvest = self.harvest()
        harvest[0]["firstName"] = "Different"
        harvest[0]["lastName"] = "Identity"
        result, row, reviews = self.run_validation(self.candidate(), harvest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(row["employment_validation_status"], "unresolved")
        self.assertEqual(row["email_route"], "blocked_employment_review")
        self.assertIn("person_identity_conflict", json.loads(row["employment_reason_codes_json"]))
        self.assertEqual(len(reviews), 1)


if __name__ == "__main__":
    unittest.main()
