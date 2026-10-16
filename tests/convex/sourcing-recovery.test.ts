import { describe, expect, it } from "vitest";
import { makeFunctionReference } from "convex/server";
import { seedCampaign, seedCandidate, seedPipelineRun, testDb } from "./helpers";

const preview = makeFunctionReference<"query">("sourcingRecovery:preview");
const reset = makeFunctionReference<"mutation">("sourcingRecovery:reset");
describe("guarded campaign sourcing recovery", () => {
  it("deletes only sourcing state and keeps the approved campaign and infrastructure", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "resettable-campaign");
    const pipelineRunId = await seedPipelineRun(t, campaignId, 1_000_000, "staging:resettable-campaign:sourcing:one");
    const candidate = await seedCandidate(t, campaignId);
    await t.run(async (ctx) => {
      await ctx.db.insert("sourcingBatches", {
        campaignId, environment: "staging", sourcingEnvelopeSha256: "a".repeat(64),
        batchKey: "batch-one", stage: "email_verification", status: "in_progress",
        requestedCandidateCap: 10, createdAt: 1, updatedAt: 2,
      });
      const providerRunId = await ctx.db.insert("providerRuns", {
        campaignId, pipelineRunId, provider: "apify", operation: "source_leads",
        requestId: "request-one", environment: "staging", requestSha256: "b".repeat(64),
        status: "complete", recordCap: 10, costCapMicroUsd: 100_000, requestedCount: 1,
        estimatedCostMicroUsd: 10_000, actualCount: 1, actualCostMicroUsd: 10_000,
        capBreached: false, preparedAt: 1, completedAt: 2,
      });
      await ctx.db.insert("leadEvents", {
        campaignId, candidateId: candidate!._id, providerRunId,
        eventType: "candidates_imported", source: "apify", count: 1, createdAt: 2,
      });
      const orderId = await ctx.db.insert("infrastructureOrders", {
        campaignId, provider: "inbox-insiders", orderId: "order-1", runId: "infra-run-1",
        status: "completed", source: "inbox_insiders_api_v1", observedAt: 2, createdAt: 1, updatedAt: 2,
      });
      expect(orderId).toBeTruthy();
    });

    await expect(t.query(preview, {
      campaignSlug: "resettable-campaign", environment: "staging",
    })).resolves.toMatchObject({ sourcingBatches: 1, providerRuns: 1, pipelineRuns: 1, candidates: 1 });
    await expect(t.mutation(reset, {
      campaignSlug: "resettable-campaign", environment: "staging",
      confirmation: "RESET SOURCING resettable-campaign",
    })).resolves.toMatchObject({ reset: true, candidates: 1 });

    const remaining = await t.run(async (ctx) => ({
      campaign: await ctx.db.get(campaignId),
      infrastructure: await ctx.db.query("infrastructureOrders").collect(),
      candidates: await ctx.db.query("leadCandidates").collect(),
      providerRuns: await ctx.db.query("providerRuns").collect(),
      pipelineRuns: await ctx.db.query("pipelineRuns").collect(),
    }));
    expect(remaining.campaign).not.toBeNull();
    expect(remaining.infrastructure).toHaveLength(1);
    expect(remaining.candidates).toEqual([]);
    expect(remaining.providerRuns).toEqual([]);
    expect(remaining.pipelineRuns).toEqual([]);
  });

  it("refuses a reset after any lead enters the upload workflow", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "used-campaign");
    await t.run(async (ctx) => {
      await ctx.db.insert("leads", {
        campaignId, normalizedEmail: "used@example.com", qualificationStatus: "qualified",
        verificationStatus: "safe", verifiedAt: 1, suppressed: false, suppressions: [],
        instantlyUploadState: "prepared", instantlyUploadRequestId: "upload-1",
        instantlyUploadRequestSha256: "c".repeat(64), instantlyUploadPreparedAt: 2,
        createdAt: 1, updatedAt: 2,
      });
    });
    await expect(t.mutation(reset, {
      campaignSlug: "used-campaign", environment: "staging",
      confirmation: "RESET SOURCING used-campaign",
    })).rejects.toThrow("lead reached the upload workflow");
  });
});
