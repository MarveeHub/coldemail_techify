import { describe, expect, it } from "vitest";
import type { CampaignConfig } from "../../pipeline/src/config";
import type {
  SourcingAllowance,
  SourcingEnvelopeSyncInput,
  StartRunInput,
  StartedRun,
} from "../../pipeline/src/contracts";
import {
  assertBoundedCampaignSourcingSafety,
  boundedCampaignRunBudget,
  boundedRunBudgetMicroUsd,
  startBoundedSourcingRun,
  BoundedCampaignSourcingError,
} from "../../pipeline/src/bounded-campaign-sourcing";
import {
  ProviderActivityError,
  assertProviderCallsEnabled,
  assertWithinLeadCap,
} from "../../pipeline/src/provider-activity-gate";
import { RunBudgetError } from "../../pipeline/src/run-budget";
import {
  buildSourcingApprovalRecord,
  documentFingerprint as serverFingerprint,
  validateSourcingEnvelope,
  type SourcingEnvelope,
} from "../../pipeline/src/sourcing-envelope";

function envelopeDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    mode: "bounded_campaign_sourcing",
    campaign_slug: "synthetic-bounded",
    environment: "development",
    search_description: "US defense manufacturers, owner or general manager",
    limits: { max_total_candidates: 800, max_total_leads: 150, max_total_usd: 20, max_provider_dispatches: 30 },
    fallbacks_allowed: false,
    safety: { lead_upload_authorized: false, campaign_activation_authorized: false, sending_authorized: false },
    stages: {
      source_leads: {
        record_limit: 400,
        preferred: {
          provider_key: "code_crafter", display_name: "Lead Finder",
          actor_id: "code_crafter/leads-finder", build_id: "0FRSVh6S4FR2DmRcR",
          max_records_per_call: 400, cost_ceiling_usd_per_call: 2,
        },
      },
    },
    ...overrides,
  };
}

function envelope(overrides: Record<string, unknown> = {}): SourcingEnvelope {
  return validateSourcingEnvelope(envelopeDocument(overrides));
}

function campaignConfig(overrides: Partial<CampaignConfig> = {}): CampaignConfig {
  return {
    campaign_slug: "synthetic-bounded",
    environment: "development",
    pipeline: { provider_calls_enabled: true, lock_timeout_seconds: 300, lead_cap: 200, max_cost_usd: 20 },
    instantly: { paused_only: true, activation_allowed: false, sending_authorized: false, sync_enabled: false },
    ...overrides,
  } as CampaignConfig;
}

function approvalFor(value: SourcingEnvelope): unknown {
  return buildSourcingApprovalRecord({
    envelope: value,
    approvalStatement: "Yes, run that search within those limits.",
    approvedAt: new Date("2026-09-15T12:00:00.000Z"),
  });
}

function expectCode(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code} to be thrown`);
}

describe("bounded campaign sourcing safety", () => {
  it("produces a plan whose ceilings all come from the approved envelope", () => {
    const value = envelope();
    const plan = assertBoundedCampaignSourcingSafety(campaignConfig(), value, approvalFor(value));
    expect(plan.maxDispatches).toBe(30);
    expect(plan.maxTotalCandidates).toBe(800);
    expect(plan.maxTotalLeads).toBe(150);
    expect(plan.runBudgetMicroUsd).toBe(20_000_000);
    expect(plan.envelopeSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("refuses to start without a matching approval", () => {
    const value = envelope();
    expectCode(
      () => assertBoundedCampaignSourcingSafety(campaignConfig(), value, null),
      "sourcing_approval_missing",
    );
  });

  it("refuses an approval that no longer matches the envelope as it stands", () => {
    const approval = approvalFor(envelope());
    const widened = envelope({
      limits: { max_total_candidates: 8_000, max_total_leads: 150, max_total_usd: 20, max_provider_dispatches: 30 },
    });
    expectCode(
      () => assertBoundedCampaignSourcingSafety(campaignConfig(), widened, approval),
      "sourcing_approval_stale",
    );
  });

  it("refuses an envelope belonging to another campaign or environment", () => {
    const other = envelope({ campaign_slug: "different-campaign" });
    expectCode(
      () => assertBoundedCampaignSourcingSafety(campaignConfig(), other, approvalFor(other)),
      "sourcing_campaign_mismatch",
    );
    const staging = envelope({ environment: "staging" });
    expectCode(
      () => assertBoundedCampaignSourcingSafety(campaignConfig(), staging, approvalFor(staging)),
      "sourcing_environment_mismatch",
    );
  });

  it("refuses to source while the campaign is not in a paused, non-sending state", () => {
    const value = envelope();
    const approval = approvalFor(value);
    for (const instantly of [
      { paused_only: false, activation_allowed: false, sending_authorized: false },
      { paused_only: true, activation_allowed: true, sending_authorized: false },
      { paused_only: true, activation_allowed: false, sending_authorized: true },
    ]) {
      expectCode(
        () => assertBoundedCampaignSourcingSafety(
          campaignConfig({ instantly: { ...instantly, sync_enabled: false } as CampaignConfig["instantly"] }),
          value, approval,
        ),
        instantly.paused_only === false ? "sourcing_instantly_safety_invalid" : "sourcing_instantly_safety_invalid",
      );
    }
  });

  it("grants no upload, activation or sending permission alongside sourcing approval", () => {
    const value = envelope();
    const plan = assertBoundedCampaignSourcingSafety(campaignConfig(), value, approvalFor(value));
    expect(value.safety).toEqual({
      leadUploadAuthorized: false, campaignActivationAuthorized: false, sendingAuthorized: false,
    });
    // The plan carries bounds only: there is no authorization field for anything else.
    expect(Object.keys(plan).some((key) => /upload|send|activat/i.test(key))).toBe(false);
  });
});

describe("dormant campaign controls, now enforced", () => {
  it("blocks all provider activity when the campaign switch is off", () => {
    const value = envelope();
    const approval = approvalFor(value);
    expectCode(
      () => assertBoundedCampaignSourcingSafety(
        campaignConfig({ pipeline: { ...campaignConfig().pipeline, provider_calls_enabled: false } }),
        value, approval,
      ),
      "provider_calls_disabled",
    );
  });

  it("treats an absent provider switch as off rather than as permission", () => {
    expect(() => assertProviderCallsEnabled({ pipeline: {} as CampaignConfig["pipeline"] }))
      .toThrow(ProviderActivityError);
  });

  it("refuses an envelope that would keep more leads than the campaign lead cap", () => {
    const value = envelope({
      limits: { max_total_candidates: 800, max_total_leads: 150, max_total_usd: 20, max_provider_dispatches: 30 },
    });
    expectCode(
      () => assertBoundedCampaignSourcingSafety(
        campaignConfig({ pipeline: { ...campaignConfig().pipeline, lead_cap: 100 } }),
        value, approvalFor(value),
      ),
      "lead_cap_exceeded",
    );
  });

  it("accepts a plan that sits exactly on the lead cap and refuses one past it", () => {
    const config = campaignConfig({ pipeline: { ...campaignConfig().pipeline, lead_cap: 10 } });
    expect(() => assertWithinLeadCap(config, 10)).not.toThrow();
    expectCode(() => assertWithinLeadCap(config, 11), "lead_cap_exceeded");
  });

  it("refuses a campaign with no lead cap set at all", () => {
    expectCode(
      () => assertWithinLeadCap({ pipeline: { lead_cap: 0 } as CampaignConfig["pipeline"] }, 1),
      "lead_cap_missing",
    );
  });
});

describe("config-driven dispatch ceiling", () => {
  it("uses the envelope's approved call count", () => {
    const value = envelope();
    const plan = assertBoundedCampaignSourcingSafety(campaignConfig(), value, approvalFor(value));
    const budget = boundedCampaignRunBudget(plan);
    expect(budget.ceiling).toBe(30);
  });

  it("still refuses a dispatch past the envelope's approved call count", () => {
    const value = envelope({
      limits: { max_total_candidates: 800, max_total_leads: 150, max_total_usd: 20, max_provider_dispatches: 2 },
    });
    const budget = boundedCampaignRunBudget(
      assertBoundedCampaignSourcingSafety(campaignConfig(), value, approvalFor(value)),
    );
    budget.reserve("source_leads");
    budget.reserve("source_leads");
    expect(() => budget.reserve("source_leads")).toThrow(RunBudgetError);
  });

  it("narrows the run budget to whichever of the two ceilings is smaller", () => {
    const value = envelope();
    expect(boundedRunBudgetMicroUsd(campaignConfig({ pipeline: { ...campaignConfig().pipeline, max_cost_usd: 5 } }), value))
      .toBe(5_000_000);
    expect(boundedRunBudgetMicroUsd(campaignConfig({ pipeline: { ...campaignConfig().pipeline, max_cost_usd: 500 } }), value))
      .toBe(20_000_000);
  });

  it("permits no paid call when the campaign's per-run ceiling is zero", () => {
    const value = envelope();
    const config = campaignConfig({ pipeline: { ...campaignConfig().pipeline, max_cost_usd: 0 } });
    expect(boundedRunBudgetMicroUsd(config, value)).toBe(0);
    expectCode(
      () => assertBoundedCampaignSourcingSafety(config, value, approvalFor(value)),
      "sourcing_run_budget_unavailable",
    );
  });
});

describe("run start registers the approved envelope", () => {
  it("declares the envelope and its own narrower budget when starting", async () => {
    const value = envelope();
    const seen: StartRunInput[] = [];
    const synced: SourcingEnvelopeSyncInput[] = [];
    const state = {
      async syncSourcingEnvelope(input: SourcingEnvelopeSyncInput) {
        synced.push(input);
        // The server answers with the identity it computed for itself.
        return {
          campaignId: "campaign-1",
          envelopeSha256: serverFingerprint(input.envelopeDocument),
          recorded: true,
        };
      },
      async sourcingAllowance(): Promise<SourcingAllowance> {
        return { approved: false, reason: "not_used_here" };
      },
      async start(input: StartRunInput): Promise<StartedRun> {
        seen.push(input);
        return {
          started: true, reason: "started", runId: "run-1",
          campaignId: "campaign-1", status: "running", lockExpiresAt: Date.now() + 1_000,
        };
      },
      async finish(): Promise<void> {},
      async fail(): Promise<void> {},
    };
    const { plan, started, budget } = await startBoundedSourcingRun({
      config: campaignConfig({ pipeline: { ...campaignConfig().pipeline, max_cost_usd: 8 } }),
      envelope: value,
      storedApproval: approvalFor(value),
      state,
      runKey: "synthetic-sourcing-run",
      lockToken: "synthetic-lock",
    });
    expect(started.started).toBe(true);
    expect(budget.ceiling).toBe(30);
    expect(seen).toHaveLength(1);
    expect(seen[0].budgetMicroUsd).toBe(8_000_000);
    // The run names the envelope; it does not carry any ceiling of its own.
    expect(seen[0].sourcingEnvelopeSha256).toBe(plan.envelopeSha256);
    expect(Object.keys(seen[0]).some((key) => /max|ceiling|cap|allowed/i.test(key))).toBe(false);
    // The document and the approval are what was synchronized, with no numbers alongside.
    expect(synced).toHaveLength(1);
    expect(Object.keys(synced[0]).sort()).toEqual([
      "approvalRecord", "campaignSlug", "envelopeDocument", "environment",
    ]);
  });

  it("never reaches the state client when the envelope is unapproved", async () => {
    let contacted = false;
    const state = {
      async syncSourcingEnvelope() {
        contacted = true;
        throw new Error("the envelope must not be synchronized");
      },
      async sourcingAllowance(): Promise<SourcingAllowance> {
        return { approved: false, reason: "not_used_here" };
      },
      async start(): Promise<StartedRun> {
        contacted = true;
        throw new Error("the run must not be started");
      },
      async finish(): Promise<void> {},
      async fail(): Promise<void> {},
    };
    await expect(startBoundedSourcingRun({
      config: campaignConfig(), envelope: envelope(), storedApproval: null, state,
    })).rejects.toBeInstanceOf(Object);
    expect(contacted).toBe(false);
  });

  it("never reaches the state client when provider calls are switched off", async () => {
    const value = envelope();
    let contacted = false;
    const state = {
      async syncSourcingEnvelope() {
        contacted = true;
        throw new Error("the envelope must not be synchronized");
      },
      async sourcingAllowance(): Promise<SourcingAllowance> {
        return { approved: false, reason: "not_used_here" };
      },
      async start(): Promise<StartedRun> {
        contacted = true;
        throw new Error("the run must not be started");
      },
      async finish(): Promise<void> {},
      async fail(): Promise<void> {},
    };
    await expect(startBoundedSourcingRun({
      config: campaignConfig({ pipeline: { ...campaignConfig().pipeline, provider_calls_enabled: false } }),
      envelope: value, storedApproval: approvalFor(value), state,
    })).rejects.toBeInstanceOf(ProviderActivityError);
    expect(contacted).toBe(false);
  });
});
