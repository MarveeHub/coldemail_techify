import csv
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "skills/apify-lead-sourcing/scripts/build_harvest_manifest.py"


class HarvestManifestTest(unittest.TestCase):
    def run_manifest(self, rows, cap):
        temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(temp_dir.cleanup)
        temp = Path(temp_dir.name)
        candidates, output = temp / "candidates.csv", temp / "manifest.json"
        fields = [
            "source_key", "linkedin_url", "initial_qualification_status", "title_gate_status",
            "source_identity_status", "suppressed", "merge_status",
        ]
        with candidates.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=fields)
            writer.writeheader()
            writer.writerows([{
                "title_gate_status": "continue", "source_identity_status": "consistent", **row,
            } for row in rows])
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--candidates", str(candidates), "--output", str(output), "--cap", str(cap)],
            check=False, capture_output=True, text=True,
        )
        manifest = json.loads(output.read_text(encoding="utf-8")) if output.exists() else None
        return result, manifest

    def test_only_shortlisted_unsuppressed_unique_profiles_enter_manifest(self):
        result, manifest = self.run_manifest([
            {"source_key": "eligible", "linkedin_url": "https://linkedin.com/in/eligible", "initial_qualification_status": "shortlisted", "suppressed": "false", "merge_status": "merged"},
            {"source_key": "reject", "linkedin_url": "https://linkedin.com/in/reject", "initial_qualification_status": "disqualified", "suppressed": "false", "merge_status": "merged"},
            {"source_key": "suppressed", "linkedin_url": "https://linkedin.com/in/suppressed", "initial_qualification_status": "shortlisted", "suppressed": "true", "merge_status": "merged"},
        ], cap=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(manifest["requested_count"], 1)
        self.assertEqual(manifest["requests"][0], {
            "linkedin_url": "https://www.linkedin.com/in/eligible", "source_key": "eligible",
        })
        self.assertFalse(manifest["external_call_approved"])

    def test_merge_review_required_is_excluded(self):
        result, manifest = self.run_manifest([
            {"source_key": "review", "linkedin_url": "https://linkedin.com/in/review", "initial_qualification_status": "shortlisted", "suppressed": "false", "merge_status": "review_required"},
            {"source_key": "safe", "linkedin_url": "https://linkedin.com/in/safe", "initial_qualification_status": "shortlisted", "suppressed": "false", "merge_status": "merged"},
        ], cap=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(manifest["requested_count"], 1)
        self.assertIn({"source_key": "review", "reason": "merge_review_required"}, manifest["excluded"])

    def test_provisional_title_is_eligible_but_identity_conflict_is_not(self):
        result, manifest = self.run_manifest([
            {"source_key": "provisional", "linkedin_url": "https://linkedin.com/in/provisional", "initial_qualification_status": "shortlisted", "title_gate_status": "continue_provisionally", "suppressed": "false", "merge_status": "merged"},
            {"source_key": "conflict", "linkedin_url": "https://linkedin.com/in/conflict", "initial_qualification_status": "shortlisted", "source_identity_status": "conflict", "suppressed": "false", "merge_status": "merged"},
        ], cap=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(manifest["requests"], [{
            "linkedin_url": "https://www.linkedin.com/in/provisional", "source_key": "provisional",
        }])
        self.assertIn({"source_key": "conflict", "reason": "source_identity_not_consistent"}, manifest["excluded"])

    def test_equivalent_linkedin_forms_produce_one_request(self):
        result, manifest = self.run_manifest([
            {"source_key": "one", "linkedin_url": "https://linkedin.com/in/example", "initial_qualification_status": "shortlisted", "suppressed": "false", "merge_status": "merged"},
            {"source_key": "two", "linkedin_url": "https://www.linkedin.com/in/example/", "initial_qualification_status": "shortlisted", "suppressed": "false", "merge_status": "merged"},
            {"source_key": "three", "linkedin_url": "https://www.linkedin.com/in/example", "initial_qualification_status": "shortlisted", "suppressed": "false", "merge_status": "merged"},
        ], cap=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(manifest["requested_count"], 1)
        self.assertEqual(manifest["requests"][0]["linkedin_url"], "https://www.linkedin.com/in/example")
        duplicates = [row for row in manifest["excluded"] if row["reason"] == "duplicate_linkedin_url"]
        self.assertEqual(len(duplicates), 2)

    def test_absent_merge_status_remains_eligible_for_earlier_valid_stage(self):
        result, manifest = self.run_manifest([
            {"source_key": "legacy-safe", "linkedin_url": "https://linkedin.com/in/legacy-safe", "initial_qualification_status": "shortlisted", "suppressed": "false"},
        ], cap=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(manifest["requested_count"], 1)

    def test_cap_fails_closed_when_eligible_requests_exceed_it(self):
        result, manifest = self.run_manifest([
            {"source_key": "one", "linkedin_url": "https://linkedin.com/in/one", "initial_qualification_status": "shortlisted", "suppressed": "false", "merge_status": "merged"},
            {"source_key": "two", "linkedin_url": "https://linkedin.com/in/two", "initial_qualification_status": "shortlisted", "suppressed": "false", "merge_status": "merged"},
        ], cap=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertIsNone(manifest)
        self.assertIn("exceed approved cap", result.stderr)


if __name__ == "__main__":
    unittest.main()
