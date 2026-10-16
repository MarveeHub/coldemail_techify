import { beforeEach, describe, expect, it } from "vitest";
import { makeFunctionReference } from "convex/server";
import { testDb } from "./helpers";

const start = makeFunctionReference<"mutation">("pipeline:start");
const prepare = makeFunctionReference<"mutation">("pipeline:prepareProviderRequest");
const get = makeFunctionReference<"query">("pipeline:getProviderRequest");
const attempted = makeFunctionReference<"mutation">("pipeline:markProviderRequestAttempted");
const external = makeFunctionReference<"mutation">("pipeline:recordProviderRequestExternalRun");
const complete = makeFunctionReference<"mutation">("pipeline:completeProviderRequest");
const fail = makeFunctionReference<"mutation">("pipeline:failProviderRequest");
const review = makeFunctionReference<"mutation">("pipeline:markProviderRequestNeedsReview");

const serviceToken = "synthetic-pipeline-service-token";

async function fixture(budgetMicroUsd = 1_000_000_000) {
  const t = testDb();
  const ownership = {
    serviceToken,
    environment: "development" as const,
    runKey: "development:synthetic-provider-proof:one",
    lockToken: "synthetic-provider-proof-lock",
    lockDurationMs: 60_000,
    budgetMicroUsd,
    campaignSlug: "synthetic-provider-proof",
  };
  const run = await t.mutation(start, ownership);
  const owned = {
    serviceToken,
    environment: ownership.environment,
    runId: run.runId,
    lockToken: ownership.lockToken,
  };
  const request = {
    ...owned,
    provider: "apify" as const,
    operation: "employment_validation",
    requestId: "synthetic-provider-request-1",
    requestSha256: "a".repeat(64),
    actorId: "synthetic/provider",
    buildId: "build-1",
    recordCap: 1,
    costCapMicroUsd: 500_000,
    requestedCount: 1,
    estimatedCostMicroUsd: 500_000,
    candidateSourceKeys: ["source-1"],
  };
  return { t, ownership, run, owned, request };
}

describe("run-owned provider request bridge", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("stores the run budget and refuses to restate it for the same run", async () => {
    const { t, ownership, run } = await fixture(750_000);
    const stored = await t.run(async (ctx: any) => await ctx.db.get(run.runId));
    expect(stored.budgetMicroUsd).toBe(750_000);

    // Reattaching with the same budget is fine; restating it is refused in either direction.
    await expect(t.mutation(start, ownership)).resolves.toMatchObject({ reason: "existing_owned_run" });
    await expect(t.mutation(start, { ...ownership, budgetMicroUsd: 5_000_000 }))
      .rejects.toThrow("pipeline run budget is immutable");
    await expect(t.mutation(start, { ...ownership, budgetMicroUsd: 1 }))
      .rejects.toThrow("pipeline run budget is immutable");
    const unchanged = await t.run(async (ctx: any) => await ctx.db.get(run.runId));
    expect(unchanged.budgetMicroUsd).toBe(750_000);
  });

  it("prepares no provider run at all when the run budget is zero", async () => {
    const { t, request } = await fixture(0);
    await expect(t.mutation(prepare, request)).rejects.toThrow("provider request exceeds the run budget");
    const rows = await t.run(async (ctx: any) => await ctx.db.query("providerRuns").collect());
    expect(rows).toEqual([]);
  });

  it("refuses a request whose approved ceiling would exceed the remaining budget", async () => {
    // Two $0.50 ceilings against a $0.75 budget: the first fits, the second cannot.
    const { t, request } = await fixture(750_000);
    await t.mutation(prepare, request);
    await expect(t.mutation(prepare, {
      ...request, requestId: "synthetic-provider-request-2", requestSha256: "b".repeat(64),
    })).rejects.toThrow("provider request exceeds the run budget");
    const rows = await t.run(async (ctx: any) => await ctx.db.query("providerRuns").collect());
    expect(rows).toHaveLength(1);
  });

  it("counts an unresolved request at its full approved ceiling", async () => {
    const { t, owned, request } = await fixture(1_000_000);
    const prepared = await t.mutation(prepare, request);
    await t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    // Attempted, so its real cost is unknown and the whole ceiling stays committed.
    await expect(t.mutation(prepare, {
      ...request, requestId: "synthetic-provider-request-3", requestSha256: "c".repeat(64),
      costCapMicroUsd: 600_000, estimatedCostMicroUsd: 600_000,
    })).rejects.toThrow("provider request exceeds the run budget");
  });

  it("releases the unused difference once an actual cost is recorded", async () => {
    const { t, owned, request } = await fixture(1_000_000);
    const prepared = await t.mutation(prepare, request);
    await t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await t.mutation(external, { ...owned, providerRunId: prepared.providerRunId, externalRunId: "apify-run-1", datasetId: "dataset-1" });
    await t.mutation(complete, {
      ...owned, providerRunId: prepared.providerRunId, externalRunId: "apify-run-1",
      datasetId: "dataset-1", actualCount: 1, actualCostMicroUsd: 10_000,
    });
    // $0.01 actually spent, so a $0.60 ceiling now fits where the reservation did not.
    await expect(t.mutation(prepare, {
      ...request, requestId: "synthetic-provider-request-4", requestSha256: "d".repeat(64),
      costCapMicroUsd: 600_000, estimatedCostMicroUsd: 600_000,
    })).resolves.toMatchObject({ status: "prepared" });
  });

  it("charges a resolved request with no reported cost at its full ceiling", async () => {
    const { t, owned, request } = await fixture(1_000_000);
    const prepared = await t.mutation(prepare, request);
    await t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await t.mutation(review, { ...owned, providerRunId: prepared.providerRunId, reasonCode: "apify_usage_ambiguous" });
    const row = await t.run(async (ctx: any) => await ctx.db.get(prepared.providerRunId));
    expect(row.actualCostMicroUsd).toBeUndefined();
    // An ambiguous outcome freed nothing: the $0.50 ceiling is still charged.
    await expect(t.mutation(prepare, {
      ...request, requestId: "synthetic-provider-request-5", requestSha256: "e".repeat(64),
      costCapMicroUsd: 600_000, estimatedCostMicroUsd: 600_000,
    })).rejects.toThrow("provider request exceeds the run budget");
  });

  it("replays an identical request without spending budget again", async () => {
    const { t, request } = await fixture(500_000);
    const first = await t.mutation(prepare, request);
    // The budget is now exactly consumed, yet an idempotent replay must still resolve.
    const replay = await t.mutation(prepare, request);
    expect(replay).toMatchObject({ providerRunId: first.providerRunId, reused: true, status: "prepared" });
    const rows = await t.run(async (ctx: any) => await ctx.db.query("providerRuns").collect());
    expect(rows).toHaveLength(1);
  });

  it("never counts a provider run that belongs to no pipeline run", async () => {
    const { t, run, request } = await fixture(500_000);
    await t.run(async (ctx: any) => {
      const campaign = await ctx.db.get((await ctx.db.get(run.runId)).campaignId);
      await ctx.db.insert("providerRuns", {
        campaignId: campaign._id, environment: campaign.environment, provider: "apify",
        operation: "source_leads", requestId: "legacy-unlinked-request", requestSha256: "f".repeat(64),
        status: "complete", recordCap: 1, costCapMicroUsd: 400_000, requestedCount: 1,
        estimatedCostMicroUsd: 400_000, actualCount: 1, actualCostMicroUsd: 400_000,
        capBreached: false, preparedAt: Date.now(),
      });
    });
    // The legacy row carries no pipelineRunId, so it does not consume this run's budget.
    await expect(t.mutation(prepare, request)).resolves.toMatchObject({ status: "prepared" });
  });

  it("prepares, reads, attempts, records external identity, and completes using existing providerRuns", async () => {
    const { t, owned, request } = await fixture();
    const prepared = await t.mutation(prepare, request);
    expect(prepared).toMatchObject({
      status: "prepared", reused: false, requestId: request.requestId,
      requestSha256: request.requestSha256, actorId: request.actorId, buildId: request.buildId,
      recordCap: 1, costCapMicroUsd: 500_000,
    });
    expect(await t.query(get, { ...owned, requestId: request.requestId })).toMatchObject({
      providerRunId: prepared.providerRunId, status: "prepared",
    });
    await t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await t.mutation(external, {
      ...owned,
      providerRunId: prepared.providerRunId,
      externalRunId: "apify-run-1",
      datasetId: "dataset-1",
      providerStatusRaw: "RUNNING",
    });
    const completed = await t.mutation(complete, {
      ...owned,
      providerRunId: prepared.providerRunId,
      externalRunId: "apify-run-1",
      datasetId: "dataset-1",
      actualCount: 1,
      actualCostMicroUsd: 25_000,
      providerStatusRaw: "SUCCEEDED",
    });
    expect(completed).toMatchObject({
      status: "complete", externalRunId: "apify-run-1", datasetId: "dataset-1",
      actualCount: 1, actualCostMicroUsd: 25_000, capBreached: false,
    });
    const rows = await t.run(async (ctx) => await ctx.db.query("providerRuns").collect());
    expect(rows).toHaveLength(1);
  });

  it.each(["instantly", "inbox-insiders", "convex"])(
    "rejects the unsupported %s provider before creating provider-run state",
    async (provider) => {
      const { t, request } = await fixture();
      await expect(t.mutation(prepare, { ...request, provider })).rejects.toThrow();
      expect(await t.run(async (ctx) => await ctx.db.query("providerRuns").collect())).toEqual([]);
    },
  );

  it("reuses deterministic completion and exposes only the stored result metadata", async () => {
    const { t, owned, request } = await fixture();
    const prepared = await t.mutation(prepare, request);
    await t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await t.mutation(complete, {
      ...owned,
      providerRunId: prepared.providerRunId,
      externalRunId: "apify-run-1",
      datasetId: "dataset-1",
      actualCount: 1,
      actualCostMicroUsd: 25_000,
    });
    const replay = await t.mutation(prepare, request);
    expect(replay).toMatchObject({
      providerRunId: prepared.providerRunId, status: "complete", reused: true,
      externalRunId: "apify-run-1", datasetId: "dataset-1",
    });
    expect(JSON.stringify(replay)).not.toContain(serviceToken);
  });

  it("allows only one caller to claim a prepared paid request", async () => {
    const { t, owned, request } = await fixture();
    const first = await t.mutation(prepare, request);
    const concurrentReplay = await t.mutation(prepare, request);
    expect(concurrentReplay).toMatchObject({ providerRunId: first.providerRunId, status: "prepared", reused: true });
    await t.mutation(attempted, { ...owned, providerRunId: first.providerRunId });
    await expect(t.mutation(attempted, { ...owned, providerRunId: concurrentReplay.providerRunId }))
      .rejects.toThrow("provider run is not prepared");
  });

  it("enforces pipeline run ownership before any provider-run transition", async () => {
    const { t, owned, request } = await fixture();
    await expect(t.mutation(prepare, { ...request, lockToken: "wrong-lock" }))
      .rejects.toThrow("lock ownership mismatch");
    expect(await t.run(async (ctx) => await ctx.db.query("providerRuns").collect())).toEqual([]);

    const prepared = await t.mutation(prepare, request);
    await expect(t.mutation(attempted, {
      ...owned,
      lockToken: "wrong-lock",
      providerRunId: prepared.providerRunId,
    })).rejects.toThrow("lock ownership mismatch");
    expect(await t.query(get, { ...owned, requestId: request.requestId })).toMatchObject({ status: "prepared" });
  });

  it("persists ambiguous and failed terminal states without making them prepared again", async () => {
    for (const terminal of ["review", "fail"] as const) {
      const { t, owned, request } = await fixture();
      const requestForTerminal = { ...request, requestId: `${request.requestId}-${terminal}` };
      const prepared = await t.mutation(prepare, requestForTerminal);
      await t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
      if (terminal === "review") {
        await t.mutation(review, {
          ...owned,
          providerRunId: prepared.providerRunId,
          reasonCode: "provider_outcome_unknown",
        });
      } else {
        const providerDiagnosticJson = JSON.stringify({
          httpStatus: 403,
          errorType: "full-permission-actor-not-approved",
          message: "Approve this Actor once.",
          approvalUrl: "https://console.apify.com/actors/code_crafter~leads-finder",
        });
        await t.mutation(fail, {
          ...owned,
          providerRunId: prepared.providerRunId,
          errorCode: "actor_failed",
          actualCount: 0,
          actualCostMicroUsd: 10_000,
          providerDiagnosticJson,
        });
        expect(await t.query(get, { ...owned, requestId: requestForTerminal.requestId }))
          .toMatchObject({ providerDiagnosticJson });
      }
      const replay = await t.mutation(prepare, requestForTerminal);
      expect(replay.status).toBe(terminal === "review" ? "needs_review" : "failed");
      await expect(t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId }))
        .rejects.toThrow("provider run is not prepared");
    }
  });

  it("records an observed cap breach as needs_review", async () => {
    const { t, owned, request } = await fixture();
    const prepared = await t.mutation(prepare, request);
    await t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    const result = await t.mutation(complete, {
      ...owned,
      providerRunId: prepared.providerRunId,
      externalRunId: "apify-over-cap",
      datasetId: "dataset-over-cap",
      actualCount: 2,
      actualCostMicroUsd: 500_000,
    });
    expect(result).toMatchObject({ status: "needs_review", capBreached: true, errorCode: "cap_breached" });
  });

  it("does not allow completion to replace a retained external run or dataset identity", async () => {
    const { t, owned, request } = await fixture();
    const prepared = await t.mutation(prepare, request);
    await t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await t.mutation(external, {
      ...owned,
      providerRunId: prepared.providerRunId,
      externalRunId: "apify-run-1",
      datasetId: "dataset-1",
    });
    await expect(t.mutation(complete, {
      ...owned,
      providerRunId: prepared.providerRunId,
      externalRunId: "apify-run-2",
      datasetId: "dataset-1",
      actualCount: 1,
      actualCostMicroUsd: 25_000,
    })).rejects.toThrow("external run identity conflict");
    await expect(t.mutation(complete, {
      ...owned,
      providerRunId: prepared.providerRunId,
      externalRunId: "apify-run-1",
      datasetId: "dataset-2",
      actualCount: 1,
      actualCostMicroUsd: 25_000,
    })).rejects.toThrow("dataset identity conflict");
    expect(await t.query(get, { ...owned, requestId: request.requestId })).toMatchObject({
      status: "attempted", externalRunId: "apify-run-1", datasetId: "dataset-1",
    });
  });
});
