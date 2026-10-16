import json
import re
import subprocess
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
CAMPAIGN = ROOT / "tests/fixtures/campaigns/example-campaign"
CONFIG = CAMPAIGN / "campaign.config.json"
SEQUENCE = CAMPAIGN / "copy/sequence.md"
VARIABLES = CAMPAIGN / "copy/instantly-variables.json"
VARIANTS = CAMPAIGN / "ab-testing/ab-schema.json"
VARIANTS_MD = CAMPAIGN / "ab-testing/variants.md"
METADATA = CAMPAIGN / ".metadata.json"
LINTER = ROOT / "skills/cold-email-copywriting/scripts/lint-sequence.py"


def lint(sequence=SEQUENCE, variables=VARIABLES, variants=VARIANTS, config=CONFIG):
    return subprocess.run(
        [
            sys.executable, str(LINTER),
            "--sequence", str(sequence),
            "--campaign-config", str(config),
            "--metadata", str(METADATA),
            "--variables", str(variables),
            "--variants", str(variants),
        ],
        cwd=ROOT,
        text=True,
        capture_output=True,
        check=False,
    )


class CopySequenceTest(unittest.TestCase):
    def test_campaign_sequence_variables_and_variants_pass(self):
        result = lint()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["variants"], 5)

    def test_fixture_campaign_truth_is_safe_and_self_contained(self):
        config = json.loads(CONFIG.read_text(encoding="utf-8"))
        metadata = json.loads(METADATA.read_text(encoding="utf-8"))
        self.assertEqual(config["campaign_slug"], "example-campaign")
        self.assertEqual(config["client"]["website_url"], "https://example-client.test")
        self.assertEqual(config["client"]["main_website_domain"], "example-client.test")
        self.assertNotIn("example-client.test", config["infrastructure"]["sending_domains"])
        self.assertEqual(config["infrastructure"]["sending_domains"], ["send-example-one.test", "send-example-two.test"])
        self.assertEqual(config["infrastructure"]["mailbox_count"], 4)
        self.assertEqual(config["infrastructure"]["state"], "warmup_in_progress")
        self.assertTrue(config["infrastructure"]["mailbox_provisioning_confirmed"])
        self.assertTrue(config["infrastructure"]["instantly_connection_confirmed"])
        self.assertTrue(config["infrastructure"]["warmup_started"])
        self.assertEqual(config["infrastructure"]["sending_domains_provisioned"], 2)
        self.assertEqual(config["infrastructure"]["mailboxes_provisioned"], 4)
        self.assertEqual(config["infrastructure"]["instantly_visible_mailbox_count"], 4)
        self.assertEqual(config["infrastructure"]["active_account_count"], 4)
        self.assertEqual(config["infrastructure"]["setup_pending_count"], 0)
        self.assertEqual(config["infrastructure"]["warmup_active_count"], 4)
        self.assertFalse(config["infrastructure"]["warmup_complete"])
        self.assertFalse(config["infrastructure"]["ready_for_sending"])
        self.assertEqual([step["role"] for step in config["sequence"]["steps"]], ["pitch", "nudge"])
        self.assertEqual([step["delay_days"] for step in config["sequence"]["steps"]], [0, 3])
        self.assertFalse(config["pipeline"]["provider_calls_enabled"])
        self.assertFalse(config["instantly"]["sync_enabled"])
        self.assertTrue(config["instantly"]["paused_only"])
        self.assertFalse(config["instantly"]["activation_allowed"])
        self.assertFalse(config["instantly"]["sending_authorized"])
        self.assertTrue(config["sequence"]["stop_follow_up_on_positive_reply"])
        self.assertEqual(metadata["campaign_name"], "example-campaign")
        self.assertEqual(metadata["confirmed_decisions"]["external_identity"]["brand"], "Example Operations")

    def test_unexpected_third_active_step_is_rejected_for_configured_campaign(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "sequence.md"
            path.write_text(SEQUENCE.read_text(encoding="utf-8") + """

## Email 3: Follow Up

- Instantly ID: `follow-up-primary`
- Subject: `SPRS question`
- Purpose: Synthetic structural test.
- CTA: Ask for a reply.
- Approximate length: 20-30 words.
- Relevance basis: `category`.
- Static: message and CTA.
- Dynamic: `greeting`.

### Body

{{greeting}}

This is a synthetic structural test.

Would a reply be useful?
""", encoding="utf-8")
            result = lint(sequence=path)
        self.assertEqual(result.returncode, 1)
        self.assertIn("exactly match the configured active steps", result.stderr)

    def test_fallback_materializes_a_complete_natural_first_email(self):
        sequence = SEQUENCE.read_text(encoding="utf-8")
        contract = json.loads(VARIABLES.read_text(encoding="utf-8"))
        body = sequence.split("## Email 1: Pitch", 1)[1].split("### Body", 1)[1].split("## Email 2: Nudge", 1)[0]
        body = body.replace("{{greeting}}", contract["variables"]["greeting"]["fallback"]["value"])
        body = body.replace("{{personalization}}", contract["variables"]["personalization"]["fallback"]["value"])
        body = re.sub(
            r"\{\{RANDOM\s*\|([^{}]+)\}\}",
            lambda match: match.group(1).split("|")[0].strip(),
            body,
        )
        self.assertNotIn("{{", body)
        self.assertIn("Hello,", body)
        self.assertNotIn("Hi there", body)
        self.assertIn("Many growing operations teams", body)
        self.assertNotIn("  ", body)

    def test_rendered_variable_requires_nonblank_literal_fallback(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "variables.json"
            contract = json.loads(VARIABLES.read_text(encoding="utf-8"))
            contract["variables"]["personalization"]["fallback"]["value"] = ""
            path.write_text(json.dumps(contract), encoding="utf-8")
            result = lint(variables=path)
        self.assertEqual(result.returncode, 1)
        self.assertIn("requires a nonblank literal fallback", result.stderr)

    def test_direct_first_name_rendering_without_safe_contract_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "sequence.md"
            text = SEQUENCE.read_text(encoding="utf-8").replace("{{greeting}}", "{{firstName}}", 1)
            path.write_text(text, encoding="utf-8")
            result = lint(sequence=path)
        self.assertEqual(result.returncode, 1)
        self.assertIn("undeclared rendered variable firstName", result.stderr)

    def test_prohibited_identity_and_unsupported_claim_are_rejected(self):
        metadata = json.loads(METADATA.read_text(encoding="utf-8"))
        prohibited = metadata["confirmed_decisions"]["external_identity"]["internal_only_prohibited_external_identity"]
        with tempfile.TemporaryDirectory() as directory:
            identity_path = Path(directory) / "identity.md"
            identity_path.write_text(SEQUENCE.read_text(encoding="utf-8") + "\n" + prohibited, encoding="utf-8")
            identity_result = lint(sequence=identity_path)
            claim_path = Path(directory) / "claim.md"
            claim_path.write_text(SEQUENCE.read_text(encoding="utf-8") + "\nYou will pass.\n", encoding="utf-8")
            claim_result = lint(sequence=claim_path)
        self.assertEqual(identity_result.returncode, 1)
        self.assertIn("prohibited external term", identity_result.stderr)
        self.assertEqual(claim_result.returncode, 1)
        self.assertIn("unsupported guaranteed outcome", claim_result.stderr)

    def test_email_one_url_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "sequence.md"
            text = SEQUENCE.read_text(encoding="utf-8").replace(
                "Would it be useful if I sent the questions over?",
                "Book here: https://calendar.example.invalid",
                1,
            )
            path.write_text(text, encoding="utf-8")
            result = lint(sequence=path)
        self.assertEqual(result.returncode, 1)
        self.assertIn("Email 1 contains a URL", result.stderr)

    def test_email_one_scheduling_links_are_rejected(self):
        # Every one of these is a place a recipient can click.
        for link in (
            "http://example.invalid/slot",
            "www.example.invalid",
            "https://calendly.com/example/intro",
            "https://cal.com/example/intro",
            "calendly.com/example/intro",
            "cal.com/example/intro",
        ):
            with self.subTest(link=link):
                with tempfile.TemporaryDirectory() as directory:
                    path = Path(directory) / "sequence.md"
                    text = SEQUENCE.read_text(encoding="utf-8").replace(
                        "Would it be useful if I sent the questions over?",
                        f"Book here: {link}",
                        1,
                    )
                    path.write_text(text, encoding="utf-8")
                    result = lint(sequence=path)
                self.assertEqual(result.returncode, 1)
                self.assertIn("Email 1 contains a URL", result.stderr)

    def test_email_one_accepts_the_word_calendar(self):
        # "calendar" is ordinary English. Only a link destination is a link.
        for wording in (
            "It stops depending on anyone's calendar.",
            "Check your calendar and tell me what works.",
            "I am not asking for calendar availability yet.",
            "No calendar invite, just a reply.",
        ):
            with self.subTest(wording=wording):
                with tempfile.TemporaryDirectory() as directory:
                    path = Path(directory) / "sequence.md"
                    text = SEQUENCE.read_text(encoding="utf-8").replace(
                        "Would it be useful if I sent the questions over?", wording, 1,
                    )
                    path.write_text(text, encoding="utf-8")
                    result = lint(sequence=path)
                self.assertNotIn("Email 1 contains a URL", result.stderr)

    def test_sequence_step_must_declare_exactly_one_cta(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "sequence.md"
            text = SEQUENCE.read_text(encoding="utf-8").replace(
                "- CTA: Ask whether to send the questions.",
                "- CTA: Ask whether to send the questions.\n- CTA: Ask again.",
                1,
            )
            path.write_text(text, encoding="utf-8")
            result = lint(sequence=path)
        self.assertEqual(result.returncode, 1)
        self.assertIn("must declare exactly one CTA", result.stderr)

    def test_variant_library_has_required_counts_fields_and_selected_b_slots(self):
        value = json.loads(VARIANTS.read_text(encoding="utf-8"))
        variants = value["variants"]
        readable = VARIANTS_MD.read_text(encoding="utf-8")
        self.assertEqual(Counter(item["role"] for item in variants), {"pitch": 3, "nudge": 2})
        self.assertEqual(len({item["variant_id"] for item in variants}), 5)
        self.assertEqual(
            [item["variant_id"] for item in variants if item["enabled_for_launch"]],
            ["pitch-workload-v1", "nudge-decision-v1"],
        )
        self.assertEqual(value["tracking"]["winner_selection"], "manual")
        self.assertTrue(all("{{RANDOM |" in item["body"] for item in variants))
        self.assertTrue(all(item["variant_id"] in readable and item["body"] in readable for item in variants))

    def test_selected_b_variant_count_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "variants.json"
            value = json.loads(VARIANTS.read_text(encoding="utf-8"))
            value["variants"][0]["enabled_for_launch"] = True
            path.write_text(json.dumps(value), encoding="utf-8")
            duplicate_result = lint(variants=path)
            self.assertEqual(duplicate_result.returncode, 1)
            self.assertIn("selected B variant count for pitch must equal 1", duplicate_result.stderr)

            for variant in value["variants"]:
                variant["enabled_for_launch"] = False
            path.write_text(json.dumps(value), encoding="utf-8")
            missing_result = lint(variants=path)
            self.assertEqual(missing_result.returncode, 1)
            self.assertIn("selected B variant count for pitch must equal 1", missing_result.stderr)
            self.assertIn("selected B variant count for nudge must equal 1", missing_result.stderr)

    def test_only_contract_rendered_variables_appear_in_copy(self):
        contract = json.loads(VARIABLES.read_text(encoding="utf-8"))
        declared = {
            name for name, definition in contract["variables"].items()
            if definition["used_in_copy"] is True
        }
        texts = [SEQUENCE.read_text(encoding="utf-8")]
        texts.extend(item["body"] for item in json.loads(VARIANTS.read_text(encoding="utf-8"))["variants"])
        rendered = set()
        for text in texts:
            rendered.update(
                token.strip() for token in re.findall(r"\{\{([^{}]+)\}\}", text)
                if not token.strip().startswith("RANDOM")
            )
        self.assertEqual(rendered, declared)

    def test_synthetic_campaign_can_configure_a_different_sequence_depth(self):
        with tempfile.TemporaryDirectory() as directory:
            directory_path = Path(directory)
            config_path = directory_path / "campaign.config.json"
            sequence_path = directory_path / "sequence.md"
            config = json.loads(CONFIG.read_text(encoding="utf-8"))
            config["sequence"]["steps"].append({
                "position": 3, "role": "follow_up", "delay_days": 7, "active": True,
            })
            config["ab_testing"]["minimum_variants_per_step"]["follow_up"] = 0
            config_path.write_text(json.dumps(config), encoding="utf-8")
            sequence_path.write_text(SEQUENCE.read_text(encoding="utf-8") + """

## Email 3: Follow Up

- Instantly ID: `follow-up-primary`
- Subject: `SPRS question`
- Purpose: Synthetic structural test.
- CTA: Ask for a reply.
- Approximate length: 20-30 words.
- Relevance basis: `category`.
- Static: message and CTA.
- Dynamic: `greeting`.

### Body

{{greeting}}

This is a synthetic category follow-up.

Would a reply be useful?
""", encoding="utf-8")
            result = lint(sequence=sequence_path, config=config_path)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
