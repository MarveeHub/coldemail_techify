import { describe, expect, it } from "vitest";
import { internal } from "../../convex/_generated/api";
import { seedCampaign, seedPipelineRun, testDb } from "./helpers";

const request = (campaignId: any, pipelineRunId: any, requestId = "request-1") => ({
  campaignId,
  pipelineRunId,
  provider: "apify" as const,
  operation: "source_leads",
  requestId,
  requestSha256: "a".repeat(64),
  actorId: "example/source",
  buildId: "build-1",
  recordCap: 3,
  costCapMicroUsd: 1_000_000,
  requestedCount: 3,
  estimatedCostMicroUsd: 500_000,
});

describe("simple provider-run lifecycle", () => {
  it("reuses only an identical deterministic request", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "provider-idempotency");
    const pipelineRunId = await seedPipelineRun(t, campaignId);
    const first = await t.mutation(internal.providerRuns.prepare, request(campaignId, pipelineRunId));
    const replay = await t.mutation(internal.providerRuns.prepare, request(campaignId, pipelineRunId));
    expect(replay).toEqual({ runId: first.runId, status: "prepared", reused: true });
    await expect(t.mutation(internal.providerRuns.prepare, {
      ...request(campaignId, pipelineRunId), requestSha256: "b".repeat(64),
    })).rejects.toThrow("requestId collision");
  });

  it("fails before creating a run when requested records or cost exceed caps", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "provider-caps");
    const pipelineRunId = await seedPipelineRun(t, campaignId);
    await expect(t.mutation(internal.providerRuns.prepare, {
      ...request(campaignId, pipelineRunId, "record-over-cap"), requestedCount: 4,
    })).rejects.toThrow("requestedCount exceeds record cap");
    await expect(t.mutation(internal.providerRuns.prepare, {
      ...request(campaignId, pipelineRunId, "cost-over-cap"), estimatedCostMicroUsd: 1_000_001,
    })).rejects.toThrow("estimated cost exceeds cost cap");
    const rows = await t.run(async (ctx) => await ctx.db.query("providerRuns").collect());
    expect(rows).toEqual([]);
  });

  it("records truthful observed overage and blocks the run for review", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "provider-overage");
    const pipelineRunId = await seedPipelineRun(t, campaignId);
    const prepared = await t.mutation(internal.providerRuns.prepare, request(campaignId, pipelineRunId));
    await t.mutation(internal.providerRuns.markAttempted, { campaignId, runId: prepared.runId });
    const result = await t.mutation(internal.providerRuns.complete, {
      campaignId, runId: prepared.runId, externalRunId: "external-overage",
      actualCount: 4, actualCostMicroUsd: 1_200_000,
    });
    expect(result.status).toBe("needs_review");
    const stored = await t.run(async (ctx) => await ctx.db.get(prepared.runId));
    expect(stored).toMatchObject({
      status: "needs_review", capBreached: true, errorCode: "cap_breached",
      actualCount: 4, actualCostMicroUsd: 1_200_000,
    });
    await expect(t.mutation(internal.providerRuns.markAttempted, {
      campaignId, runId: prepared.runId,
    })).rejects.toThrow("provider run is not prepared");
  });

  it("marks an uncertain attempted result for review with no automatic retry", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "provider-uncertain");
    const pipelineRunId = await seedPipelineRun(t, campaignId);
    const prepared = await t.mutation(internal.providerRuns.prepare, request(campaignId, pipelineRunId));
    await t.mutation(internal.providerRuns.markAttempted, { campaignId, runId: prepared.runId });
    await t.mutation(internal.providerRuns.markNeedsReview, {
      campaignId, runId: prepared.runId, reasonCode: "provider_outcome_unknown",
    });
    const replay = await t.mutation(internal.providerRuns.prepare, request(campaignId, pipelineRunId));
    expect(replay).toEqual({ runId: prepared.runId, status: "needs_review", reused: true });
    await expect(t.mutation(internal.providerRuns.markAttempted, {
      campaignId, runId: prepared.runId,
    })).rejects.toThrow("provider run is not prepared");
  });

  it("recovers only a missing-usage review from the same provider run", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "provider-usage-recovery");
    const pipelineRunId = await seedPipelineRun(t, campaignId);
    const prepared = await t.mutation(internal.providerRuns.prepare, request(campaignId, pipelineRunId));
    await t.mutation(internal.providerRuns.markAttempted, { campaignId, runId: prepared.runId });
    await t.mutation(internal.providerRuns.recordExternalRun, {
      campaignId, runId: prepared.runId, externalRunId: "external-recovery", datasetId: "dataset-recovery",
    });
    await t.mutation(internal.providerRuns.markNeedsReview, {
      campaignId, runId: prepared.runId, reasonCode: "apify_usage_ambiguous",
      actualCostMicroUsd: 140_000, providerStatusRaw: "SUCCEEDED",
    });

    const recovered = await t.mutation(internal.providerRuns.complete, {
      campaignId, runId: prepared.runId, externalRunId: "external-recovery",
      datasetId: "dataset-recovery", actualCount: 3, actualCostMicroUsd: 140_000,
      providerStatusRaw: "SUCCEEDED",
    });
    expect(recovered.status).toBe("complete");
    const stored = await t.run(async (ctx) => await ctx.db.get(prepared.runId));
    expect(stored).toMatchObject({
      status: "complete", actualCount: 3,
      actualCostMicroUsd: 140_000, externalRunId: "external-recovery", datasetId: "dataset-recovery",
    });
    expect(stored?.errorCode).toBeUndefined();
  });

  it("does not recover an unrelated review outcome", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "provider-review-stays-closed");
    const pipelineRunId = await seedPipelineRun(t, campaignId);
    const prepared = await t.mutation(internal.providerRuns.prepare, request(campaignId, pipelineRunId));
    await t.mutation(internal.providerRuns.markAttempted, { campaignId, runId: prepared.runId });
    await t.mutation(internal.providerRuns.markNeedsReview, {
      campaignId, runId: prepared.runId, reasonCode: "provider_outcome_unknown",
    });
    await expect(t.mutation(internal.providerRuns.complete, {
      campaignId, runId: prepared.runId, actualCount: 1, actualCostMicroUsd: 1,
    })).rejects.toThrow("provider run is not attempted");
  });

  it("recovers only a succeeded dataset that the old error detector misclassified", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "provider-error-dataset-recovery");
    const pipelineRunId = await seedPipelineRun(t, campaignId);
    const prepared = await t.mutation(internal.providerRuns.prepare, request(campaignId, pipelineRunId));
    await t.mutation(internal.providerRuns.markAttempted, { campaignId, runId: prepared.runId });
    await t.mutation(internal.providerRuns.recordExternalRun, {
      campaignId, runId: prepared.runId, externalRunId: "external-false-error",
      datasetId: "dataset-false-error", providerStatusRaw: "SUCCEEDED",
    });
    await t.mutation(internal.providerRuns.fail, {
      campaignId, runId: prepared.runId, errorCode: "apify_provider_error_dataset",
      actualCount: 0, actualCostMicroUsd: 5_900, providerStatusRaw: "SUCCEEDED",
    });

    const recovered = await t.mutation(internal.providerRuns.complete, {
      campaignId, runId: prepared.runId, externalRunId: "external-false-error",
      datasetId: "dataset-false-error", actualCount: 3, actualCostMicroUsd: 5_900,
      providerStatusRaw: "SUCCEEDED",
    });
    expect(recovered.status).toBe("complete");
    const stored = await t.run(async (ctx) => await ctx.db.get(prepared.runId));
    expect(stored).toMatchObject({
      status: "complete", actualCount: 3, actualCostMicroUsd: 5_900,
      externalRunId: "external-false-error", datasetId: "dataset-false-error",
    });
    expect(stored?.errorCode).toBeUndefined();
  });

  it("records known failures without making them retryable", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "provider-failure");
    const pipelineRunId = await seedPipelineRun(t, campaignId);
    const prepared = await t.mutation(internal.providerRuns.prepare, request(campaignId, pipelineRunId));
    await t.mutation(internal.providerRuns.markAttempted, { campaignId, runId: prepared.runId });
    await t.mutation(internal.providerRuns.fail, {
      campaignId, runId: prepared.runId, errorCode: "provider_rejected",
      actualCount: 1, actualCostMicroUsd: 250_000,
    });
    const replay = await t.mutation(internal.providerRuns.prepare, request(campaignId, pipelineRunId));
    expect(replay).toEqual({ runId: prepared.runId, status: "failed", reused: true });
    await expect(t.mutation(internal.providerRuns.markAttempted, {
      campaignId, runId: prepared.runId,
    })).rejects.toThrow("provider run is not prepared");
  });

  it("does not let another campaign reuse a provider run", async () => {
    const t = testDb();
    const campaignA = await seedCampaign(t, "provider-campaign-a");
    const pipelineRunId = await seedPipelineRun(t, campaignA);
    const campaignB = await seedCampaign(t, "provider-campaign-b");
    const prepared = await t.mutation(internal.providerRuns.prepare, request(campaignA, pipelineRunId));
    await expect(t.mutation(internal.providerRuns.markAttempted, {
      campaignId: campaignB, runId: prepared.runId,
    })).rejects.toThrow("provider run does not belong to campaign");
  });

  it("records a successful run only after an attempted state", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "provider-success");
    const pipelineRunId = await seedPipelineRun(t, campaignId);
    const prepared = await t.mutation(internal.providerRuns.prepare, request(campaignId, pipelineRunId));
    await expect(t.mutation(internal.providerRuns.complete, {
      campaignId, runId: prepared.runId, actualCount: 3, actualCostMicroUsd: 400_000,
    })).rejects.toThrow("provider run is not attempted");
    await t.mutation(internal.providerRuns.markAttempted, { campaignId, runId: prepared.runId });
    await t.mutation(internal.providerRuns.complete, {
      campaignId, runId: prepared.runId, externalRunId: "external-success",
      datasetId: "dataset-success", actualCount: 3, actualCostMicroUsd: 400_000,
    });
    const stored = await t.run(async (ctx) => await ctx.db.get(prepared.runId));
    expect(stored).toMatchObject({
      status: "complete", actualCount: 3, actualCostMicroUsd: 400_000,
      externalRunId: "external-success", datasetId: "dataset-success", capBreached: false,
    });
  });
});
