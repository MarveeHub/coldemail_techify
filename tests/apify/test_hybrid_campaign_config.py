import json
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
CAMPAIGN = ROOT / "tests/fixtures/campaigns/example-campaign"


class HybridCampaignConfigTest(unittest.TestCase):
    def test_source_and_validation_actor_are_exact_and_blocked(self):
        config = json.loads((CAMPAIGN / "leads/apify-source-config.json").read_text(encoding="utf-8"))
        sources = config["source_plan"]["sources"]
        self.assertEqual([item["actor_id"] for item in sources], ["code_crafter/leads-finder"])
        self.assertEqual(sources[0]["selection_status"], "live_validated")
        self.assertEqual(config["employment_validation"]["actor_id"], "harvestapi/linkedin-profile-scraper")
        self.assertFalse(config["employment_validation"]["external_run_approved"])
        self.assertFalse(config["run_gates"]["external_run_approved"])
        self.assertFalse(config["run_gates"]["runnable"])

    def test_campaign_cheap_qualification_is_configuration_driven(self):
        config = json.loads((CAMPAIGN / "leads/apify-source-config.json").read_text(encoding="utf-8"))
        self.assertEqual(config["source_of_truth"]["path"], "tests/fixtures/campaigns/example-campaign/source/example-offer.md")
        self.assertEqual(config["canonical_input"]["company_profile"]["employee_count_approximate"], {"min": 25, "max": 250})
        cheap = config["cheap_qualification"]
        self.assertEqual(cheap["company_profile"]["employee_count"]["bounds_source"], "canonical_input.company_profile.employee_count_approximate")
        self.assertEqual(cheap["company_profile"]["revenue_usd"]["bounds_source"], "canonical_input.company_profile.revenue_usd_approximate")
        self.assertEqual(config["canonical_input"]["company_profile"]["revenue_usd_approximate"]["max"], 25_000_000)
        self.assertIsNone(cheap["company_profile"]["employee_count"]["clear_reject_below"])
        self.assertIsNone(cheap["company_profile"]["employee_count"]["clear_reject_above"])
        self.assertTrue(cheap["company_relevance"]["naics_family_required_for_automatic_continue"])
        self.assertTrue(cheap["defense_exposure"]["sam_registration_required"])
        self.assertTrue(cheap["defense_exposure"]["award_or_prime_contract_required"])
        self.assertFalse(cheap["cui"]["harvest_may_resolve"])
        self.assertTrue(cheap["independence"]["unknown_is_not_confirmed_independent"])
        self.assertFalse(cheap["history_policy"]["one_contact_per_company"])
        self.assertFalse(cheap["history_policy"]["company_domain_alone_merges_people"])
        self.assertEqual(cheap["contacts"]["missing_vague_or_conflicting"], "continue_provisionally")
        self.assertNotIn("company_geography", cheap["harvest_boundary"]["may_resolve"])

    def test_structured_targeting_fields_have_a_downstream_home(self):
        """The intake's targeting fields are authored into this config at the sourcing_rules phase.

        There is no automatic intake to Actor-input mapping by design: an Actor is not runnable
        until its real input schema is reviewed. This pins the config slots each structured field
        is translated into, so a rename cannot silently drop one.
        """
        config = json.loads((CAMPAIGN / "leads/apify-source-config.json").read_text(encoding="utf-8"))
        # targetRegions -> the geography gate the qualifier enforces.
        aliases = config["cheap_qualification"]["geography"]["company_country_aliases"]
        self.assertIn("United States", aliases)
        self.assertTrue(all(isinstance(alias, str) for alias in aliases))
        # employeeMin / employeeMax stay separate numbers, never a single string.
        bounds = config["canonical_input"]["company_profile"]["employee_count_approximate"]
        self.assertEqual(sorted(bounds.keys()), ["max", "min"])
        self.assertIsInstance(bounds["min"], int)
        self.assertIsInstance(bounds["max"], int)
        # employeeBoundary -> approximate target plus optional hard outer rejects.
        employee = config["cheap_qualification"]["company_profile"]["employee_count"]
        self.assertIn("target_is_approximate", employee)
        self.assertIsInstance(employee["target_is_approximate"], bool)
        self.assertIn("clear_reject_below", employee)
        self.assertIn("clear_reject_above", employee)
        # The config records which document it was authored from, so nothing re-parses a raw sentence.
        self.assertTrue(config["source_of_truth"]["path"])
        self.assertTrue(config["source_of_truth"]["authority"])
        # Running remains gated regardless of targeting content.
        self.assertFalse(config["run_gates"]["runnable"])
        self.assertFalse(config["run_gates"]["external_run_approved"])

    def test_mapping_contracts_use_only_observed_fields(self):
        for filename in ("apify-mapping.json",):
            mapping = json.loads((CAMPAIGN / "leads" / filename).read_text(encoding="utf-8"))
            observed = set(mapping["observed_output_fields"])
            mapped = {
                path
                for paths in mapping["fields"].values()
                for path in ([paths] if isinstance(paths, str) else paths)
            }
            self.assertLessEqual(mapped, observed)

        harvest = json.loads((CAMPAIGN / "leads/apify-harvest-mapping.json").read_text(encoding="utf-8"))
        self.assertEqual(harvest["status"], "validated")
        self.assertEqual(
            harvest["purpose"],
            "current_person_identity_current_employer_relationship_and_current_role_validation",
        )
        self.assertTrue(harvest["policies"]["all_current_present_roles_must_be_inspected"])
        self.assertFalse(harvest["policies"]["harvest_is_company_icp_authority"])
        self.assertFalse(harvest["policies"]["harvest_is_work_email_source"])
        self.assertFalse(harvest["policies"]["personal_or_free_email_allowed"])
        self.assertFalse(harvest["policies"]["harvest_email_status_is_final_verification"])
        self.assertTrue(harvest["policies"]["independent_email_verification_required_for_deployable_email"])

    def test_campaign_state_keeps_real_execution_blocked(self):
        config = json.loads((CAMPAIGN / "campaign.config.json").read_text(encoding="utf-8"))
        self.assertFalse(config["pipeline"]["provider_calls_enabled"])
        self.assertEqual(config["pipeline"]["max_cost_usd"], 0)
        self.assertFalse(config["instantly"]["sync_enabled"])
        self.assertFalse(config["instantly"]["activation_allowed"])
        self.assertFalse(config["instantly"]["sending_authorized"])

    def test_email_pipeline_actors_are_separate_and_non_runnable(self):
        enrichment = json.loads((CAMPAIGN / "leads/apify-email-enrichment-config.json").read_text(encoding="utf-8"))
        verification = json.loads((CAMPAIGN / "leads/apify-email-verification-config.json").read_text(encoding="utf-8"))
        self.assertEqual(enrichment["operation"], "fallback_work_email_enrichment")
        self.assertEqual(enrichment["actor_id"], "harvestapi/linkedin-profile-scraper")
        self.assertEqual(enrichment["profile_mode"], "Profile details + email search ($10 per 1k)")
        self.assertEqual(verification["operation"], "email_verification")
        self.assertEqual(verification["actor_id"], "account56/email-verifier")
        self.assertFalse(enrichment["run_gates"]["runnable"])
        self.assertFalse(verification["run_gates"]["runnable"])
        self.assertFalse(enrichment["output_policy"]["actor_verification_is_final"])

    def test_source_document_is_tracked_with_the_fixture(self):
        source = CAMPAIGN / "source/example-offer.md"
        self.assertIn("tracked, fictional campaign fixture", source.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
