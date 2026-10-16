import { beforeEach, describe, expect, it } from "vitest";
import { makeFunctionReference } from "convex/server";
import { testDb } from "./helpers";
import {
  createRunCallBudget,
  runBudgetMicroUsd,
  RunBudgetError,
  type RunCallBudget,
} from "../../pipeline/src/run-budget";

/**
 * The run budget is enforced twice: in-process before each dispatch, and again in
 * Convex before a provider run is created. These tests pin the rules that must
 * mean the same thing in both places, so the two cannot drift apart silently.
 */

const start = makeFunctionReference<"mutation">("pipeline:start");
const prepare = makeFunctionReference<"mutation">("pipeline:prepareProviderRequest");
const attempted = makeFunctionReference<"mutation">("pipeline:markProviderRequestAttempted");
const external = makeFunctionReference<"mutation">("pipeline:recordProviderRequestExternalRun");
const complete = makeFunctionReference<"mutation">("pipeline:completeProviderRequest");
const review = makeFunctionReference<"mutation">("pipeline:markProviderRequestNeedsReview");

const serviceToken = "synthetic-parity-service-token";

const CEILING = 500_000;          // $0.50 approved provider ceiling
const LARGER_CEILING = 600_000;   // $0.60
const LOW_ESTIMATE = 100_000;     // $0.10 estimate under the same $0.50 ceiling
const TIGHT_BUDGET = 750_000;     // $0.75
const ROOMY_BUDGET = 1_000_000;   // $1.00
const CHEAP_ACTUAL = 10_000;      // $0.01

type Verdict = "allowed" | "refused";

function inProcessVerdict(run: () => unknown): Verdict {
  try {
    run();
    return "allowed";
  } catch (error) {
    expect(error).toBeInstanceOf(RunBudgetError);
    expect((error as RunBudgetError).code).toBe("proof_run_budget_exceeded");
    return "refused";
  }
}

async function convexVerdict(run: () => Promise<unknown>): Promise<Verdict> {
  try {
    await run();
    return "allowed";
  } catch (error) {
    expect(String(error)).toContain("exceeds the run budget");
    return "refused";
  }
}

async function convexRun(budgetMicroUsd: number) {
  const t = testDb();
  const ownership = {
    serviceToken,
    environment: "development" as const,
    runKey: `development:synthetic-parity:${Math.random().toString(36).slice(2)}`,
    lockToken: "synthetic-parity-lock",
    lockDurationMs: 60_000,
    budgetMicroUsd,
    campaignSlug: "synthetic-parity",
  };
  const run = await t.mutation(start, ownership);
  const owned = {
    serviceToken,
    environment: ownership.environment,
    runId: run.runId,
    lockToken: ownership.lockToken,
  };
  const request = (suffix: string, costCapMicroUsd = CEILING, estimatedCostMicroUsd = costCapMicroUsd) => ({
    ...owned,
    provider: "apify" as const,
    operation: "source_leads",
    requestId: `synthetic-parity-${suffix}`,
    requestSha256: suffix.padEnd(64, "0").slice(0, 64),
    actorId: "synthetic/provider",
    buildId: "build-1",
    recordCap: 1,
    costCapMicroUsd,
    requestedCount: 1,
    estimatedCostMicroUsd,
  });
  const providerRunCount = async () =>
    (await t.run(async (ctx) => await ctx.db.query("providerRuns").collect())).length;
  return { t, owned, request, providerRunCount };
}

function inProcessRun(budgetMicroUsd: number): RunCallBudget {
  return createRunCallBudget({ maxDispatches: 5, budgetMicroUsd });
}

describe("run budget parity between the pipeline and Convex", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("permits no paid provider work when max_cost_usd is zero", async () => {
    const zero = runBudgetMicroUsd(0);
    expect(zero).toBe(0);

    const budget = inProcessRun(zero);
    const inProcess = inProcessVerdict(() => budget.reserveCost("source_leads", CEILING));

    const convex = await convexRun(zero);
    const dispatched: string[] = [];
    const server = await convexVerdict(async () => {
      await convex.t.mutation(prepare, convex.request("a"));
      dispatched.push("a");
    });

    expect(inProcess).toBe("refused");
    expect(server).toBe(inProcess);
    // Neither engine let any work begin.
    expect(budget.committedMicroUsd).toBe(0);
    expect(dispatched).toEqual([]);
    expect(await convex.providerRunCount()).toBe(0);
  });

  it("reserves the full approved ceiling, not the lower estimate", async () => {
    // Two $0.50 ceilings do not fit $0.75, though two $0.10 estimates would.
    const budget = inProcessRun(TIGHT_BUDGET);
    budget.reserveCost("source_leads", CEILING);
    expect(budget.committedMicroUsd).toBe(CEILING);
    const inProcess = inProcessVerdict(() => budget.reserveCost("employment_validation", CEILING));

    const convex = await convexRun(TIGHT_BUDGET);
    await convex.t.mutation(prepare, convex.request("a", CEILING, LOW_ESTIMATE));
    const server = await convexVerdict(async () =>
      await convex.t.mutation(prepare, convex.request("b", CEILING, LOW_ESTIMATE)));

    expect(inProcess).toBe("refused");
    expect(server).toBe(inProcess);
    expect(await convex.providerRunCount()).toBe(1);
  });

  it("releases the unused difference once an actual cost is known", async () => {
    const budget = inProcessRun(ROOMY_BUDGET);
    const reservation = budget.reserveCost("source_leads", CEILING);
    budget.settleCost(reservation, CHEAP_ACTUAL);
    expect(budget.spentMicroUsd).toBe(CHEAP_ACTUAL);
    const inProcess = inProcessVerdict(() => budget.reserveCost("email_verification", LARGER_CEILING));

    const convex = await convexRun(ROOMY_BUDGET);
    const prepared = await convex.t.mutation(prepare, convex.request("a"));
    await convex.t.mutation(attempted, { ...convex.owned, providerRunId: prepared.providerRunId });
    await convex.t.mutation(external, {
      ...convex.owned, providerRunId: prepared.providerRunId, externalRunId: "apify-run-1", datasetId: "dataset-1",
    });
    await convex.t.mutation(complete, {
      ...convex.owned, providerRunId: prepared.providerRunId, externalRunId: "apify-run-1",
      datasetId: "dataset-1", actualCount: 1, actualCostMicroUsd: CHEAP_ACTUAL,
    });
    const server = await convexVerdict(async () =>
      await convex.t.mutation(prepare, convex.request("b", LARGER_CEILING)));

    expect(inProcess).toBe("allowed");
    expect(server).toBe(inProcess);
    expect(await convex.providerRunCount()).toBe(2);
  });

  it("frees nothing when the cost of a resolved call is unknown", async () => {
    const budget = inProcessRun(ROOMY_BUDGET);
    const reservation = budget.reserveCost("source_leads", CEILING);
    budget.settleCost(reservation, null);
    // Charged at the full ceiling rather than released.
    expect(budget.spentMicroUsd).toBe(CEILING);
    const inProcess = inProcessVerdict(() => budget.reserveCost("email_verification", LARGER_CEILING));

    const convex = await convexRun(ROOMY_BUDGET);
    const prepared = await convex.t.mutation(prepare, convex.request("a"));
    await convex.t.mutation(attempted, { ...convex.owned, providerRunId: prepared.providerRunId });
    await convex.t.mutation(review, {
      ...convex.owned, providerRunId: prepared.providerRunId, reasonCode: "apify_usage_ambiguous",
    });
    const server = await convexVerdict(async () =>
      await convex.t.mutation(prepare, convex.request("b", LARGER_CEILING)));

    expect(inProcess).toBe("refused");
    expect(server).toBe(inProcess);
    expect(await convex.providerRunCount()).toBe(1);
  });

  it("refuses over-budget work before the provider is contacted or a run is created", async () => {
    const budget = inProcessRun(TIGHT_BUDGET);
    budget.reserveCost("source_leads", CEILING);
    const contacted: string[] = [];
    const inProcess = inProcessVerdict(() => {
      budget.reserveCost("employment_validation", CEILING);
      contacted.push("employment_validation");
    });

    const convex = await convexRun(TIGHT_BUDGET);
    await convex.t.mutation(prepare, convex.request("a"));
    const before = await convex.providerRunCount();
    const server = await convexVerdict(async () => await convex.t.mutation(prepare, convex.request("b")));

    expect(inProcess).toBe("refused");
    expect(server).toBe(inProcess);
    // No dispatch happened in-process, and no provider run row was created server-side.
    expect(contacted).toEqual([]);
    expect(await convex.providerRunCount()).toBe(before);
  });
});
