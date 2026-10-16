import { describe, expect, it } from "vitest";
import { loadCampaignConfig, validateCampaignConfig } from "../../pipeline/src/config";
import { loadTestCampaign, TEST_CAMPAIGNS_DIRECTORY } from "../fixtures/campaign";

describe("campaign config", () => {
  it("loads a tracked synthetic campaign config and its required references", async () => {
    const config = await loadTestCampaign();
    expect(config).toMatchObject({
      schema_version: 1,
      campaign_slug: "example-campaign",
      environment: "development",
      client: { brand_name: "Example Operations", sender_name: "Alex Morgan" },
      infrastructure: {
        provider: "inbox-insiders", state: "warmup_in_progress", mailbox_count: 4,
        mailboxes_per_domain: 2, mailbox_provisioning_confirmed: true,
        instantly_connection_confirmed: true, warmup_started: true,
        order_status: "completed", sending_domains_provisioned: 2,
        mailboxes_provisioned: 4, instantly_visible_mailbox_count: 4,
        instantly_reconciliation: "passed", active_account_count: 4,
        setup_pending_count: 0, warmup_active_count: 4,
        warmup_state: "in_progress", warmup_complete: false, ready_for_sending: false,
      },
      pipeline: { provider_calls_enabled: false, lead_cap: 10, max_cost_usd: 0 },
      personalization: { enabled: false },
      sequence: {
        threading: "same_thread", format: "plain_text",
        stop_follow_up_on_positive_reply: true,
        steps: [
          { position: 1, role: "pitch", delay_days: 0, active: true },
          { position: 2, role: "nudge", delay_days: 3, active: true },
        ],
      },
      ab_testing: { enabled: true, winner_selection: "manual" },
      instantly: { sync_enabled: false, paused_only: true, open_tracking: false, link_tracking: false, activation_allowed: false, sending_authorized: false },
    });
    expect(config.client).toMatchObject({ website_url: "https://example-client.test", main_website_domain: "example-client.test" });
    expect(config.infrastructure.sending_domains).toEqual(["send-example-one.test", "send-example-two.test"]);
    expect(config.infrastructure.sending_mailboxes).toHaveLength(4);
    expect(new Set(config.infrastructure.sending_mailboxes).size).toBe(4);
    expect(config.infrastructure.sending_mailboxes.every((email) => !email.endsWith("@example-client.test"))).toBe(true);
    expect(config.instantly.schedule).toEqual({
      name: "Example weekdays", timezone: "America/Chicago", from: "09:00", to: "17:00",
      days: { "0": false, "1": true, "2": true, "3": true, "4": true, "5": true, "6": false },
    });
  });

  it("fails clearly when the config is missing", async () => {
    await expect(loadCampaignConfig("missing-synthetic-campaign", process.cwd(), TEST_CAMPAIGNS_DIRECTORY)).rejects.toThrow("campaign config not found");
  });

  it("supports a different campaign-configured sequence depth", async () => {
    const config = structuredClone(await loadTestCampaign());
    config.sequence.steps.push({ position: 3, role: "follow_up", delay_days: 7, active: true });
    config.ab_testing.minimum_variants_per_step.follow_up = 0;
    expect(validateCampaignConfig(config).sequence.steps).toHaveLength(3);
  });

  it("fails closed when observed warmup state claims send readiness too early", async () => {
    const config = structuredClone(await loadTestCampaign());
    config.infrastructure.ready_for_sending = true;
    expect(() => validateCampaignConfig(config)).toThrow("ready_for_sending must be false while warmup is in progress");

    config.infrastructure.ready_for_sending = false;
    config.infrastructure.warmup_active_count = 3;
    expect(() => validateCampaignConfig(config)).toThrow("warmup_active_count must match mailbox_count");
  });

  it("fails clearly for invalid or unsafe configuration", () => {
    expect(() => validateCampaignConfig({ schema_version: 2 })).toThrow("schema_version must be 1");
    expect(() => validateCampaignConfig({
      schema_version: 1,
      campaign_slug: "test",
      environment: "production",
      client: { brand_name: "Brand", sender_name: "Sender" },
      pipeline: { provider_calls_enabled: false, lock_timeout_seconds: 1, lead_cap: 1, max_cost_usd: 0 },
      references: { strategy: "../outside", apify_source_config: "x", email_enrichment_config: "y", email_verification_config: "z" },
      personalization: { enabled: false },
      instantly: { sync_enabled: false, campaign_name: "test", paused_only: false },
    })).toThrow();
  });

  it("rejects mailbox allowlists outside the approved sending-domain pool", async () => {
    const config = structuredClone(await loadTestCampaign());
    config.infrastructure.sending_mailboxes[0] = "alex@example-client.test";
    expect(() => validateCampaignConfig(config)).toThrow("main website domain cannot be a sending mailbox domain");
  });

  it("rejects invalid Instantly schedules", async () => {
    const config = structuredClone(await loadTestCampaign());
    config.instantly.schedule.from = "17:00";
    config.instantly.schedule.to = "09:00";
    expect(() => validateCampaignConfig(config)).toThrow("schedule from must be before to");
  });
});
