import { beforeEach, describe, expect, it } from "vitest";
import type { Id } from "../../convex/_generated/dataModel";
import { makeFunctionReference } from "convex/server";
import { testDb } from "./helpers";

const start = makeFunctionReference<"mutation">("pipeline:start");
const finish = makeFunctionReference<"mutation">("pipeline:finish");
const fail = makeFunctionReference<"mutation">("pipeline:fail");
const status = makeFunctionReference<"query">("pipeline:status");
const recordInstantlyCampaign = makeFunctionReference<"mutation">("pipeline:recordInstantlyCampaign");
const reconcileCompletedApifyCost = makeFunctionReference<"mutation">("pipeline:reconcileCompletedApifyCost");
const serviceToken = "synthetic-pipeline-service-token";

function startArgs(environment: "development" | "staging" | "production", suffix: string) {
  return {
    serviceToken,
    campaignSlug: "synthetic-pipeline",
    environment,
    runKey: `${environment}:synthetic-pipeline:${suffix}`,
    lockToken: `lock-${environment}-${suffix}`,
    lockDurationMs: 60_000,
    budgetMicroUsd: 1_000_000_000,
  };
}

describe("simple Convex pipeline lock", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("allows one run and safely rejects an overlapping second run", async () => {
    const t = testDb();
    const first = await t.mutation(start, startArgs("development", "one"));
    const second = await t.mutation(start, startArgs("development", "two"));
    expect(first).toMatchObject({ started: true, status: "running" });
    expect(second).toMatchObject({ started: false, reason: "overlapping_run", runId: first.runId });
    expect(await t.run(async (ctx) => await ctx.db.query("pipelineRuns").collect())).toHaveLength(1);
  });

  it("completion releases the lock and permits the next run", async () => {
    const t = testDb();
    const firstArgs = startArgs("development", "one");
    const first = await t.mutation(start, firstArgs);
    await t.mutation(finish, {
      serviceToken, runId: first.runId, environment: "development", lockToken: firstArgs.lockToken,
    });
    const second = await t.mutation(start, startArgs("development", "two"));
    expect(second.started).toBe(true);
    const rows = await t.run(async (ctx) => await ctx.db.query("pipelineRuns").collect());
    expect(rows.map((row) => row.status).sort()).toEqual(["complete", "running"]);
  });

  it("rejects finish by a different lock owner and leaves the run unchanged", async () => {
    const t = testDb();
    const args = startArgs("development", "owner");
    const run = await t.mutation(start, args);
    await expect(t.mutation(finish, {
      serviceToken, runId: run.runId, environment: "development", lockToken: "different-worker-lock",
    })).rejects.toThrow("lock ownership mismatch");
    const stored = await t.run(async (ctx) => await ctx.db.get(run.runId as Id<"pipelineRuns">));
    expect(stored).toMatchObject({
      status: "running", currentStage: "initializing", lockToken: args.lockToken,
    });
    expect(stored?.completedAt).toBeUndefined();
    expect(stored?.errorCode).toBeUndefined();
  });

  it("rejects failure by a different lock owner and leaves the run unchanged", async () => {
    const t = testDb();
    const args = startArgs("development", "owner");
    const run = await t.mutation(start, args);
    await expect(t.mutation(fail, {
      serviceToken, runId: run.runId, environment: "development",
      lockToken: "different-worker-lock", errorCode: "unauthorized_failure",
    })).rejects.toThrow("lock ownership mismatch");
    const stored = await t.run(async (ctx) => await ctx.db.get(run.runId as Id<"pipelineRuns">));
    expect(stored).toMatchObject({
      status: "running", currentStage: "initializing", lockToken: args.lockToken,
    });
    expect(stored?.completedAt).toBeUndefined();
    expect(stored?.errorCode).toBeUndefined();
  });

  it("expires a stale lock before starting a replacement", async () => {
    const t = testDb();
    const first = await t.mutation(start, startArgs("development", "one"));
    await t.run(async (ctx) => await ctx.db.patch(first.runId, { lockExpiresAt: Date.now() - 1 }));
    const second = await t.mutation(start, startArgs("development", "two"));
    expect(second.started).toBe(true);
    const expired = await t.run(async (ctx) => await ctx.db.get(first.runId));
    expect(expired).toMatchObject({ status: "failed", errorCode: "lock_expired", currentStage: "failed" });
  });

  it("records a failed run and releases the lock", async () => {
    const t = testDb();
    const args = startArgs("development", "one");
    const run = await t.mutation(start, args);
    await t.mutation(fail, {
      serviceToken, runId: run.runId, environment: "development",
      lockToken: args.lockToken, errorCode: "synthetic_failure",
    });
    const stored = await t.run(async (ctx) => await ctx.db.get(run.runId as Id<"pipelineRuns">));
    expect(stored).toMatchObject({ status: "failed", errorCode: "synthetic_failure", currentStage: "failed" });
    expect((await t.mutation(start, startArgs("development", "two"))).started).toBe(true);
  });

  it("isolates identical campaign slugs and locks by environment", async () => {
    const t = testDb();
    const development = await t.mutation(start, startArgs("development", "one"));
    const staging = await t.mutation(start, startArgs("staging", "one"));
    const production = await t.mutation(start, startArgs("production", "one"));
    expect(development.started).toBe(true);
    expect(staging.started).toBe(true);
    expect(production.started).toBe(true);
    await expect(t.mutation(finish, {
      serviceToken, runId: production.runId, environment: "development",
      lockToken: startArgs("production", "one").lockToken,
    })).rejects.toThrow("environment mismatch");
    const developmentStatus = await t.query(status, {
      serviceToken, campaignSlug: "synthetic-pipeline", environment: "development",
    });
    expect(developmentStatus.activeRun?.runId).toBe(development.runId);
    expect(developmentStatus.activeRun?.runId).not.toBe(production.runId);
  });

  it("requires the configured service token", async () => {
    const t = testDb();
    await expect(t.mutation(start, { ...startArgs("development", "one"), serviceToken: "wrong" }))
      .rejects.toThrow("authentication failed");
  });

  it("records an immutable paused Instantly identity and reconciled desired-state hash", async () => {
    const t = testDb();
    const args = startArgs("development", "instantly");
    const run = await t.mutation(start, args);
    const campaignId = "019e2da1-4cac-7c45-9b07-5fe66e4e2d28";
    const desiredStateSha256 = "a".repeat(64);
    await t.mutation(recordInstantlyCampaign, {
      serviceToken, runId: run.runId, environment: "development", lockToken: args.lockToken,
      campaignId, campaignName: "Synthetic Pipeline", remoteStatus: 2, desiredStateSha256,
    });
    const result = await t.query(status, {
      serviceToken, campaignSlug: "synthetic-pipeline", environment: "development",
    });
    expect(result.campaign).toMatchObject({
      instantlyCampaignId: campaignId, instantlyCampaignName: "Synthetic Pipeline",
      instantlyCampaignStatus: 2, instantlyDesiredStateSha256: desiredStateSha256,
    });
    expect(result.campaign?.instantlyReconciledAt).toEqual(expect.any(Number));
    await expect(t.mutation(recordInstantlyCampaign, {
      serviceToken, runId: run.runId, environment: "development", lockToken: args.lockToken,
      campaignId: "019e2da1-4cac-7c45-9b07-5fe66e4e2d29", campaignName: "Synthetic Pipeline", remoteStatus: 2,
      desiredStateSha256,
    })).rejects.toThrow("identity is immutable");
    await expect(t.mutation(recordInstantlyCampaign, {
      serviceToken, runId: run.runId, environment: "development", lockToken: args.lockToken,
      campaignId, campaignName: "Another Campaign", remoteStatus: 2, desiredStateSha256,
    })).rejects.toThrow("name is immutable");
  });

  it("never records an active campaign as prepared and requires current lock ownership", async () => {
    const t = testDb();
    const args = startArgs("development", "instantly");
    const run = await t.mutation(start, args);
    const base = {
      serviceToken, runId: run.runId, environment: "development" as const, lockToken: args.lockToken,
      campaignId: "019e2da1-4cac-7c45-9b07-5fe66e4e2d28", campaignName: "synthetic-pipeline", remoteStatus: 1,
    };
    await expect(t.mutation(recordInstantlyCampaign, { ...base, desiredStateSha256: "b".repeat(64) }))
      .rejects.toThrow("only a paused campaign can be recorded as prepared");
    await expect(t.mutation(recordInstantlyCampaign, { ...base, lockToken: "wrong-owner" }))
      .rejects.toThrow("lock ownership mismatch");
  });
});

describe("settled Apify cost correction", () => {
  beforeEach(() => { process.env.PIPELINE_SERVICE_TOKEN = serviceToken; });

  it("corrects one exact completed receipt and refuses a conflicting or over-cap amount", async () => {
    const t = testDb();
    const pipeline = await t.mutation(start, startArgs("development", "cost-reconciliation"));
    const providerRunId = await t.run(async (ctx) => await ctx.db.insert("providerRuns", {
      campaignId: pipeline.campaignId, provider: "apify", operation: "source_leads",
      environment: "development", requestId: "cost-reconciliation",
      requestSha256: "a".repeat(64), externalRunId: "apify-run-1", datasetId: "dataset-1",
      status: "complete", providerStatusRaw: "SUCCEEDED", recordCap: 100,
      costCapMicroUsd: 500_000, requestedCount: 100, estimatedCostMicroUsd: 220_000,
      actualCount: 100, actualCostMicroUsd: 20_000, capBreached: false,
      preparedAt: Date.now(), attemptedAt: Date.now(), completedAt: Date.now(),
    }));
    const args = {
      serviceToken, campaignSlug: "synthetic-pipeline", environment: "development",
      externalRunId: "apify-run-1", datasetId: "dataset-1",
      expectedPreviousCostMicroUsd: 20_000, settledCostMicroUsd: 220_000,
    };
    await expect(t.mutation(reconcileCompletedApifyCost, { ...args, datasetId: "other" }))
      .rejects.toThrow("receipt mismatch");
    await expect(t.mutation(reconcileCompletedApifyCost, { ...args, settledCostMicroUsd: 500_001 }))
      .rejects.toThrow("call cap");
    expect(await t.mutation(reconcileCompletedApifyCost, args)).toMatchObject({
      providerRunId, previousCostMicroUsd: 20_000, settledCostMicroUsd: 220_000, reused: false,
    });
    expect(await t.mutation(reconcileCompletedApifyCost, args)).toMatchObject({
      providerRunId, settledCostMicroUsd: 220_000, reused: true,
    });
    const row = await t.run(async (ctx) => await ctx.db.get(providerRunId));
    expect(row?.actualCostMicroUsd).toBe(220_000);
    const audits = await t.run(async (ctx) => await ctx.db.query("leadEvents").collect());
    expect(audits.filter((event) => event.eventType === "provider_run_cost_reconciled")).toHaveLength(1);
  });
});
