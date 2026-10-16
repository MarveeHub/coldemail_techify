import csv
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "skills/email-verification/scripts/apify_email_verification.py"
SPEC = importlib.util.spec_from_file_location("apify_email_verification", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
FIELDS = [
    "source_key", "qualification_status", "suppressed", "employment_validation_status",
    "current_company_requalification_required", "email_route", "selected_work_email", "email",
    "approved_company_domains_json", "candidate_email_provenance_json", "selected_email_provenance_json",
    "validated_company_domain", "company_domain", "first_name", "last_name", "linkedin_url",
    "merge_status", "conflict_flags_json",
]


def response(**overrides):
    value = {
        "email": "synthetic@synthetic-defense.invalid", "quality": "good", "result": "ok",
        "resultcode": 1, "subresult": "ok", "free": False, "role": False,
        "didyoumean": "", "error": "",
    }
    value.update(overrides)
    return value


class EmailVerificationTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.temp = Path(self.temp_dir.name)

    def candidate(self, **overrides):
        row = {
            "source_key": "synthetic:person-1", "qualification_status": "qualified",
            "suppressed": "false", "employment_validation_status": "confirmed",
            "current_company_requalification_required": "false", "email_route": "email_verification",
            "selected_work_email": "synthetic@synthetic-defense.invalid",
            "email": "synthetic@synthetic-defense.invalid",
            "validated_company_domain": "synthetic-defense.invalid",
            "company_domain": "raw-source.invalid",
            "first_name": "Synthetic", "last_name": "Operator",
            "linkedin_url": "https://linkedin.com/in/synthetic-operator",
            "merge_status": "merged", "conflict_flags_json": "[]",
            "approved_company_domains_json": json.dumps(["synthetic-defense.invalid", "synthetic-alt.invalid"]),
            "candidate_email_provenance_json": json.dumps([{"source_type": "harvest", "email": "synthetic@synthetic-defense.invalid"}]),
            "selected_email_provenance_json": json.dumps([{"source_type": "harvest", "email": "synthetic@synthetic-defense.invalid"}]),
        }
        row.update(overrides)
        return row

    def write_candidates(self, rows):
        path = self.temp / "candidates.csv"
        with path.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=FIELDS)
            writer.writeheader()
            writer.writerows(rows)
        return path

    def prepare(self, rows, max_records=10, max_cost=1, environment="staging", actor_id="account56/email-verifier"):
        candidates = self.write_candidates(rows)
        manifest = self.temp / "manifest.json"
        command = [
            sys.executable, str(SCRIPT), "prepare", "--input", str(candidates), "--output", str(manifest),
            "--environment", environment, "--campaign-slug", "synthetic-campaign", "--actor-id", actor_id,
            "--build-id", "synthetic-build",
            "--max-records", str(max_records), "--max-total-charge-usd", str(max_cost),
            "--max-cost-per-email-usd", "0.01", "--actor-start-cost-usd", "0.001",
        ]
        result = subprocess.run(command, check=False, capture_output=True, text=True)
        return result, candidates, manifest, json.loads(manifest.read_text(encoding="utf-8"))

    def normalize(self, candidates, manifest, responses, environment="staging"):
        response_path = self.temp / "responses.json"
        output = self.temp / "verified.csv"
        summary = self.temp / "summary.json"
        response_path.write_text(json.dumps(responses), encoding="utf-8")
        result = subprocess.run([
            sys.executable, str(SCRIPT), "normalize", "--candidates", str(candidates),
            "--manifest", str(manifest), "--responses", str(response_path),
            "--output", str(output), "--summary", str(summary), "--verified-at", "1800000000000",
            "--environment", environment, "--run-id", "synthetic-run", "--dataset-id", "synthetic-dataset",
        ], check=False, capture_output=True, text=True)
        if output.exists():
            with output.open(encoding="utf-8", newline="") as handle:
                rows = list(csv.DictReader(handle))
        else:
            rows = []
        summary_body = json.loads(summary.read_text(encoding="utf-8")) if summary.exists() else None
        return result, rows, summary_body

    def test_safe_happy_path_preserves_provenance_and_is_only_deployable_class(self):
        prepared, candidates, manifest, body = self.prepare([self.candidate()])
        self.assertEqual(prepared.returncode, 0, prepared.stderr)
        self.assertFalse(body["network_calls_enabled"])
        self.assertEqual(body["environment"], "staging")
        result, rows, summary = self.normalize(candidates, manifest, [response()])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(rows[0]["verification_status"], "safe")
        self.assertEqual(rows[0]["deployable_verification"], "True")
        self.assertEqual(rows[0]["verification_actor_id"], "account56/email-verifier")
        self.assertEqual(rows[0]["verification_environment"], "staging")
        self.assertEqual(rows[0]["verification_run_id"], "synthetic-run")
        self.assertIn("harvest", rows[0]["candidate_email_provenance_json"])
        self.assertEqual(summary["classifications"]["safe"], 1)

    def test_million_verifier_uses_its_own_input_and_strict_result_fields(self):
        prepared, candidates, manifest, body = self.prepare(
            [self.candidate()], actor_id="account56/email-verifier"
        )
        self.assertEqual(prepared.returncode, 0, prepared.stderr)
        self.assertEqual(body["actor_input"], {"emails": ["synthetic@synthetic-defense.invalid"]})
        result, rows, summary = self.normalize(candidates, manifest, [{
            "email": "synthetic@synthetic-defense.invalid", "quality": "good", "result": "ok",
            "resultcode": 1, "subresult": "ok", "free": False, "role": False,
            "didyoumean": "", "error": "",
        }])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(rows[0]["verification_status"], "safe")
        self.assertEqual(summary["classifications"]["safe"], 1)

    def test_million_verifier_never_promotes_ambiguous_or_conflicting_results(self):
        email = "synthetic@synthetic-defense.invalid"
        base = {"email": email, "quality": "good", "result": "ok", "resultcode": 1,
                "subresult": "ok", "free": False, "role": False}
        for changes, expected in [
            ({"result": "catch_all", "resultcode": 2}, "risky"),
            ({"result": "unknown", "resultcode": 3}, "unknown"),
            ({"result": "invalid", "resultcode": 6}, "invalid"),
            ({"resultcode": 2}, "unknown"),
            ({"role": True}, "risky"),
            ({"quality": "risky"}, "unknown"),
        ]:
            with self.subTest(changes=changes):
                verdict, _ = MODULE.classify(
                    {**base, **changes}, email, {"synthetic-defense.invalid"}
                )
                self.assertEqual(verdict, expected)

    def test_risk_and_invalid_precedence(self):
        cases = [
            (response(result="catch_all", resultcode=2), "risky"),
            (response(role=True), "risky"),
            (response(result="disposable", resultcode=5), "invalid"),
            (response(free=True), "risky"),
            (response(result="invalid", resultcode=6), "invalid"),
            (response(result="unknown", resultcode=3), "unknown"),
        ]
        for raw, expected in cases:
            with self.subTest(expected=expected, raw=raw):
                classification, _reason = MODULE.classify(raw, raw["email"], {"synthetic-defense.invalid"})
                self.assertEqual(classification, expected)

    def test_malformed_contradictory_and_domain_mismatch_fail_closed(self):
        cases = [
            (response(role=None), "missing_or_invalid_flag"),
            (response(quality="risky"), "positive_result_not_confirmed"),
            (response(email="person@unrelated.invalid"), "response_identity_mismatch"),
            (response(resultcode=2), "result_code_mismatch"),
            (response(didyoumean="different@synthetic-defense.invalid"), "verification_correction_or_error"),
        ]
        for raw, reason_prefix in cases:
            with self.subTest(reason=reason_prefix):
                classification, reason = MODULE.classify(raw, "synthetic@synthetic-defense.invalid", {"synthetic-defense.invalid"})
                self.assertEqual(classification, "unknown")
                self.assertTrue(reason.startswith(reason_prefix), reason)

    def test_approved_alternate_domain_is_eligible_but_unrelated_domain_is_not(self):
        rows = [
            self.candidate(
                source_key="alternate", selected_work_email="person@synthetic-alt.invalid", email="person@synthetic-alt.invalid",
                selected_email_provenance_json=json.dumps([{"source_type": "harvest", "email": "person@synthetic-alt.invalid"}]),
            ),
            self.candidate(
                source_key="unrelated", selected_work_email="person@unrelated.invalid", email="person@unrelated.invalid",
                selected_email_provenance_json=json.dumps([{"source_type": "code_crafter", "email": "person@unrelated.invalid"}]),
            ),
        ]
        result, _candidates, _manifest, body = self.prepare(rows)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(body["requested_count"], 1)
        self.assertEqual(body["eligible"][0]["email"], "person@synthetic-alt.invalid")
        self.assertIn("email_domain_not_approved", {item["reason"] for item in body["excluded"]})

    def test_suppression_employment_requalification_and_missing_fields_block_before_spend(self):
        rows = [
            self.candidate(source_key="suppressed", suppressed="true"),
            self.candidate(source_key="employment", employment_validation_status="unresolved"),
            self.candidate(source_key="requal", current_company_requalification_required="true"),
            self.candidate(source_key="missing", selected_work_email="", email=""),
            self.candidate(source_key="provenance", selected_email_provenance_json="[]"),
        ]
        result, _candidates, _manifest, body = self.prepare(rows)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(body["requested_count"], 0)
        self.assertEqual({item["reason"] for item in body["excluded"]}, {
            "suppressed", "employment_not_confirmed", "current_company_requalification_required", "missing_work_email",
            "missing_or_invalid_email_provenance",
        })

    def test_duplicate_emails_reuse_one_paid_request(self):
        result, _candidates, _manifest, body = self.prepare([
            self.candidate(source_key="one"), self.candidate(source_key="two"),
        ])
        self.assertEqual(result.returncode, 0)
        self.assertEqual(body["requested_count"], 1)
        self.assertEqual(len(body["duplicates"]), 1)

    def test_environment_is_part_of_request_identity_and_normalize_must_match(self):
        staging, candidates, manifest, staging_body = self.prepare([self.candidate()], environment="staging")
        self.assertEqual(staging.returncode, 0)
        result, _rows, _summary = self.normalize(candidates, manifest, [response()], environment="production")
        self.assertEqual(result.returncode, 1)
        production, _candidates, _manifest, production_body = self.prepare([self.candidate()], environment="production")
        self.assertEqual(production.returncode, 0)
        self.assertNotEqual(staging_body["eligible"][0]["request_id"], production_body["eligible"][0]["request_id"])

    def test_raw_company_domain_does_not_become_approved(self):
        result, _candidates, _manifest, body = self.prepare([self.candidate(
            validated_company_domain="", approved_company_domains_json="", company_domain="raw-source.invalid",
        )])
        self.assertEqual(result.returncode, 0)
        self.assertEqual(body["requested_count"], 0)
        self.assertEqual(body["excluded"][0]["reason"], "email_domain_not_approved")

    def test_malformed_existing_provenance_blocks_prepare_without_erasure(self):
        cases = [
            ("candidate_email_provenance_json", "{broken", "malformed_candidate_email_provenance_json"),
            ("selected_email_provenance_json", "{}", "invalid_selected_email_provenance_json_structure"),
        ]
        for field, raw, expected_reason in cases:
            with self.subTest(field=field):
                result, _candidates, _manifest, body = self.prepare([self.candidate(**{field: raw})])
                self.assertEqual(result.returncode, 2)
                self.assertEqual(body["integrity_blocked"][0]["reason"], expected_reason)

    def test_provenance_corruption_after_manifest_routes_to_unknown_without_erasure(self):
        prepared, candidates, manifest, _body = self.prepare([self.candidate()])
        self.assertEqual(prepared.returncode, 0)
        self.write_candidates([self.candidate(candidate_email_provenance_json="{broken")])
        result, rows, _summary = self.normalize(candidates, manifest, [response()])
        self.assertEqual(result.returncode, 3)
        self.assertEqual(rows[0]["candidate_email_provenance_json"], "{broken")
        self.assertEqual(rows[0]["verification_status"], "unknown")
        self.assertEqual(rows[0]["verification_review_reason"], "malformed_candidate_email_provenance_json")
        self.assertEqual(rows[0]["deployable_verification"], "False")

    def test_different_didyoumean_is_non_deployable_in_normalized_output(self):
        prepared, candidates, manifest, _body = self.prepare([self.candidate()])
        self.assertEqual(prepared.returncode, 0)
        result, rows, _summary = self.normalize(candidates, manifest, [response(
            didyoumean="different@synthetic-defense.invalid",
        )])
        self.assertEqual(result.returncode, 3)
        self.assertEqual(rows[0]["verification_status"], "unknown")
        self.assertEqual(rows[0]["verification_review_reason"], "verification_correction_or_error")
        self.assertEqual(rows[0]["deployable_verification"], "False")

    def test_same_email_reuse_requires_strong_existing_person_identity(self):
        safe = self.prepare([
            self.candidate(source_key="one"),
            self.candidate(source_key="two", linkedin_url="https://www.linkedin.com/in/synthetic-operator/"),
        ])[3]
        self.assertEqual(len(safe["duplicates"]), 1)
        self.assertEqual(safe["duplicate_review"], [])

        conflict_result, _candidates, _manifest, conflict = self.prepare([
            self.candidate(source_key="one"),
            self.candidate(
                source_key="two", first_name="Different", last_name="Person", linkedin_url="",
                merge_status="review_required", conflict_flags_json=json.dumps(["person_name_conflict"]),
            ),
        ])
        self.assertEqual(conflict_result.returncode, 2)
        self.assertEqual(conflict["integrity_blocked"][0]["reason"], "merge_review_required")

        unresolved_result, _candidates, _manifest, unresolved = self.prepare([
            self.candidate(source_key="one", linkedin_url="", merge_status=""),
            self.candidate(source_key="two", linkedin_url="", merge_status=""),
        ])
        self.assertEqual(unresolved_result.returncode, 2)
        self.assertEqual(unresolved["duplicate_review"][0]["reason"], "duplicate_email_person_identity_unresolved")


if __name__ == "__main__":
    unittest.main()
