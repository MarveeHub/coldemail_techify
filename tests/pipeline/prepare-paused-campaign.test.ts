import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CampaignConfig } from "../../pipeline/src/config";
import { preparePausedCampaignForPipeline } from "../../pipeline/src/prepare-paused-campaign";

const desired = { name: "Example Campaign", email_list: ["sender@example.com"] };
const mailboxes = { setMatches: true, healthMatches: true, expectedCount: 1, observedApprovedCount: 1 };
vi.mock("../../pipeline/src/instantly-campaign-preparation", () => ({
  loadDesiredInstantlyCampaign: vi.fn(async () => desired),
}));
vi.mock("../../pipeline/src/instantly-reconciliation", () => ({
  reconcileInstantlyMailboxes: vi.fn(() => mailboxes),
}));

const config = {
  campaign_slug: "example-campaign",
  environment: "development",
  pipeline: { lock_timeout_seconds: 3600 },
  instantly: { sync_enabled: true, paused_only: true, activation_allowed: false, sending_authorized: false },
} as CampaignConfig;

function harness() {
  const instantly = {
    listAccounts: vi.fn(async () => []),
    preparePausedCampaign: vi.fn(async () => ({
      status: "created_and_prepared" as const,
      campaign: { id: "019e2da1-4cac-7c45-9b07-5fe66e4e2d28", name: "Example Campaign", status: { code: 2 } },
      desiredSha256: "a".repeat(64),
    })),
  };
  const state = {
    start: vi.fn(async () => ({ started: true, runId: "run-1" })),
    recordInstantlyCampaign: vi.fn(async () => {}),
    finish: vi.fn(async () => {}),
    fail: vi.fn(async () => {}),
  };
  return {
    instantly: instantly as unknown as Parameters<typeof preparePausedCampaignForPipeline>[0]["instantly"],
    state: state as unknown as Parameters<typeof preparePausedCampaignForPipeline>[0]["state"],
    calls: { instantly, state },
  };
}

describe("paused Instantly campaign preparation handoff", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("records the human-readable campaign identity only after remote pause confirmation", async () => {
    const { instantly, state, calls } = harness();
    const result = await preparePausedCampaignForPipeline({ config, instantly, state });
    expect(result).toEqual({ status: "prepared", campaignId: "019e2da1-4cac-7c45-9b07-5fe66e4e2d28" });
    expect(calls.state.recordInstantlyCampaign).toHaveBeenCalledWith({
      campaignId: "019e2da1-4cac-7c45-9b07-5fe66e4e2d28", campaignName: "Example Campaign",
      remoteStatus: 2, desiredStateSha256: "a".repeat(64),
    }, expect.objectContaining({ runId: "run-1", environment: "development" }));
    expect(calls.state.finish).toHaveBeenCalledTimes(1);
  });

  it("does not read providers or create a run when campaign sync is disabled", async () => {
    const { instantly, state, calls } = harness();
    await expect(preparePausedCampaignForPipeline({
      config: { ...config, instantly: { ...config.instantly, sync_enabled: false } }, instantly, state,
    })).rejects.toThrow("paused_campaign_preparation_disabled");
    expect(calls.instantly.listAccounts).not.toHaveBeenCalled();
    expect(calls.state.start).not.toHaveBeenCalled();
  });

  it("never records or finishes an unpaused remote campaign as prepared", async () => {
    const { instantly, state, calls } = harness();
    calls.instantly.preparePausedCampaign.mockResolvedValueOnce({
      status: "created_and_prepared", campaign: {
        id: "019e2da1-4cac-7c45-9b07-5fe66e4e2d28", name: "Example Campaign", status: { code: 1 },
      }, desiredSha256: "a".repeat(64),
    });
    await expect(preparePausedCampaignForPipeline({ config, instantly, state }))
      .rejects.toThrow("paused_campaign_identity_mismatch");
    expect(calls.state.recordInstantlyCampaign).not.toHaveBeenCalled();
    expect(calls.state.fail).toHaveBeenCalledTimes(1);
  });
});
