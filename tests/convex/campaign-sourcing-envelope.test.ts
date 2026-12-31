import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeFunctionReference } from "convex/server";
import { testDb } from "./helpers";
import { sourcingEnvelopeFingerprint } from "../../convex/lib/sourcingEnvelope";

/**
 * The durable half of the sourcing envelope.
 *
 * These tests exist because the per-run budget alone was never a campaign boundary: a
 * new pipeline run, a restarted process, or a fresh Railway container each produced a
 * brand-new run with a brand-new full budget. What is pinned here is that the approved
 * campaign envelope is counted across every run that has ever used it, claimed before
 * a provider request row exists, and never released by an outcome nobody can read.
 */

const start = makeFunctionReference<"mutation">("pipeline:start");
const prepare = makeFunctionReference<"mutation">("pipeline:prepareProviderRequest");
const attempted = makeFunctionReference<"mutation">("pipeline:markProviderRequestAttempted");
const complete = makeFunctionReference<"mutation">("pipeline:completeProviderRequest");
const review = makeFunctionReference<"mutation">("pipeline:markProviderRequestNeedsReview");
const finish = makeFunctionReference<"mutation">("pipeline:finish");
const sync = makeFunctionReference<"mutation">("pipeline:syncSourcingEnvelope");

const serviceToken = "synthetic-envelope-service-token";
const environment = "development" as const;
const campaignSlug = "synthetic-envelope";

/** $2.00 approved campaign envelope, four calls, 40 candidates. */
const ENVELOPE_USD = 2;
const CALL_CEILING = 500_000; // $0.50 per provider call

/**
 * A real envelope document and the approval record that covers it.
 *
 * Built in full rather than as a set of numbers, because the server no longer accepts
 * numbers: it verifies the document, recomputes its fingerprint, and derives the ceilings
 * itself. These tests therefore go in through the same door the product does.
 */
const SOURCE_ACTOR = { actorId: "code_crafter/leads-finder", buildId: "0FRSVh6S4FR2DmRcR" };

function envelopeDocument(overrides: Partial<{
  maxTotalUsd: number; maxTotalCandidates: number; maxTotalLeads: number; maxProviderDispatches: number;
  maxUsdPer7Days: number;
}> = {}) {
  return {
    schema_version: 1,
    mode: "bounded_campaign_sourcing",
    campaign_slug: campaignSlug,
    environment,
    search_description: "US defense manufacturers, owner or general manager",
    limits: {
      max_total_candidates: overrides.maxTotalCandidates ?? 40,
      max_total_leads: overrides.maxTotalLeads ?? 20,
      max_total_usd: overrides.maxTotalUsd ?? ENVELOPE_USD,
      max_provider_dispatches: overrides.maxProviderDispatches ?? 4,
      ...(overrides.maxUsdPer7Days === undefined ? {} : { max_usd_per_7_days: overrides.maxUsdPer7Days }),
    },
    fallbacks_allowed: false,
    safety: { lead_upload_authorized: false, campaign_activation_authorized: false, sending_authorized: false },
    stages: {
      source_leads: {
        record_limit: 10,
        preferred: {
          provider_key: "code_crafter", display_name: "Lead Finder",
          actor_id: SOURCE_ACTOR.actorId, build_id: SOURCE_ACTOR.buildId,
          max_records_per_call: 10, cost_ceiling_usd_per_call: 0.5,
        },
      },
    },
  };
}

function approvalFor(document: ReturnType<typeof envelopeDocument>) {
  return {
    schema_version: 1,
    campaign_slug: document.campaign_slug,
    envelope_sha256: sourcingEnvelopeFingerprint(document),
    approved_at: "2026-09-15T12:00:00.000Z",
    approval_statement: "Yes, go ahead with that search.",
    max_total_candidates: document.limits.max_total_candidates,
    max_total_leads: document.limits.max_total_leads,
    max_total_usd: document.limits.max_total_usd,
    max_provider_dispatches: document.limits.max_provider_dispatches,
    ...("max_usd_per_7_days" in document.limits
      ? { max_usd_per_7_days: (document.limits as { max_usd_per_7_days: number }).max_usd_per_7_days } : {}),
    fallbacks_allowed: document.fallbacks_allowed,
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

async function harness(options: {
  document?: ReturnType<typeof envelopeDocument>;
  /** A campaign with no approved envelope at all, which is how the proof runs. */
  withoutEnvelope?: boolean;
  runBudgetMicroUsd?: number;
} = {}) {
  const t = testDb();
  const document = options.withoutEnvelope ? undefined : options.document ?? envelopeDocument();
  const envelopeSha256 = document === undefined ? undefined : sourcingEnvelopeFingerprint(document);
  const runBudgetMicroUsd = options.runBudgetMicroUsd ?? 2_000_000;
  // The envelope is verified by the server before any run exists, exactly as the product
  // does it, so these tests exercise the real boundary rather than a shortcut past it.
  if (document !== undefined) {
    await t.mutation(sync, {
      serviceToken, campaignSlug, environment,
      envelopeDocument: document, approvalRecord: approvalFor(document),
    });
  }

  /**
   * Start another pipeline run for the same campaign, exactly as a restarted container
   * would: the previous run is closed out first, so each call really is a fresh run
   * with its own fresh per-run budget rather than a reattachment to the old one.
   */
  let open: { runId: string; lockToken: string } | null = null;
  async function startRun(label: string, budgetMicroUsd = runBudgetMicroUsd) {
    if (open) {
      await t.mutation(finish, { serviceToken, environment, runId: open.runId, lockToken: open.lockToken });
      open = null;
    }
    const lockToken = `lock-${label}`;
    const run = await t.mutation(start, {
      serviceToken, campaignSlug, environment,
      runKey: `${environment}:${campaignSlug}:${label}`,
      lockToken, lockDurationMs: 60_000, budgetMicroUsd,
      ...(envelopeSha256 === undefined ? {} : { sourcingEnvelopeSha256: envelopeSha256 }),
    });
    if (!run.started) throw new Error(`run ${label} did not start: ${run.reason}`);
    open = { runId: run.runId, lockToken };
    return { runId: run.runId, owned: { serviceToken, environment, runId: run.runId, lockToken } };
  }

  function request(owned: Record<string, unknown>, suffix: string, overrides: Record<string, unknown> = {}) {
    return {
      ...owned,
      provider: "apify" as const,
      operation: "source_leads",
      requestId: `${campaignSlug}-${suffix}`,
      requestSha256: suffix.padEnd(64, "0").slice(0, 64),
      actorId: "code_crafter/leads-finder",
      buildId: "0FRSVh6S4FR2DmRcR",
      recordCap: 10,
      costCapMicroUsd: CALL_CEILING,
      requestedCount: 10,
      estimatedCostMicroUsd: CALL_CEILING,
      ...overrides,
    };
  }

  const providerRunCount = async () =>
    (await t.run(async (ctx) => await ctx.db.query("providerRuns").collect())).length;

  const campaignRow = async () =>
    await t.run(async (ctx) => await ctx.db.query("campaigns").collect().then((rows) => rows[0]));

  /** Close the open run so a differently-declared envelope can start its own. */
  async function closeRun() {
    if (!open) return;
    await t.mutation(finish, { serviceToken, environment, runId: open.runId, lockToken: open.lockToken });
    open = null;
  }

  return { t, document, envelopeSha256, startRun, closeRun, request, providerRunCount, campaignRow };
}

/** Consume one whole provider call at its full ceiling and resolve it at that cost. */
async function spendFullCall(h: Harness, owned: Record<string, unknown>, suffix: string) {
  const prepared = await h.t.mutation(prepare, h.request(owned, suffix));
  await h.t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
  await h.t.mutation(complete, {
    ...owned, providerRunId: prepared.providerRunId,
    actualCount: 10, actualCostMicroUsd: CALL_CEILING,
    externalRunId: `external-${suffix}`, datasetId: `dataset-${suffix}`,
  });
  return prepared;
}

async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String(error);
  }
  throw new Error("expected the request to be refused");
}

describe("campaign sourcing envelope registration", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("records the approved Actor and build list on the campaign", async () => {
    const h = await harness();
    await h.startRun("actors");
    const campaign = await h.campaignRow();
    expect(campaign?.sourcingAllowedActors).toEqual([SOURCE_ACTOR]);
  });

  it("records the approved envelope on the campaign when a sourcing run starts", async () => {
    const h = await harness();
    await h.startRun("first");
    const campaign = await h.campaignRow();
    expect(campaign?.sourcingEnvelopeSha256).toBe(h.envelopeSha256);
    expect(campaign?.sourcingMaxTotalCostMicroUsd).toBe(ENVELOPE_USD * 1_000_000);
    expect(campaign?.sourcingMaxTotalCandidates).toBe(40);
    expect(campaign?.sourcingMaxProviderDispatches).toBe(4);
  });

  it("refuses a run budget wider than the campaign envelope it declares", async () => {
    const h = await harness();
    const message = await refusal(() => h.startRun("too-wide", ENVELOPE_USD * 1_000_000 + 1));
    expect(message).toContain("exceeds the approved campaign sourcing budget");
  });

  it("leaves a campaign with no envelope exactly as it was", async () => {
    const h = await harness({ withoutEnvelope: true });
    await h.startRun("proof-style");
    const campaign = await h.campaignRow();
    expect(campaign?.sourcingEnvelopeSha256).toBeUndefined();
    expect(campaign?.sourcingMaxTotalCostMicroUsd).toBeUndefined();
  });
});

describe("campaign-wide cumulative spend", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("does not give a second pipeline run a fresh full campaign budget", async () => {
    const h = await harness();
    // Run one spends the whole $2.00 envelope across four $0.50 calls.
    const first = await h.startRun("run-one");
    for (const suffix of ["a", "b", "c", "d"]) await spendFullCall(h, first.owned, suffix);
    expect(await h.providerRunCount()).toBe(4);

    // Run two is a brand-new pipeline run with its own full $2.00 run budget, which is
    // exactly the situation a Railway restart produces. The envelope is already spent.
    const second = await h.startRun("run-two");
    const message = await refusal(() => h.t.mutation(prepare, h.request(second.owned, "e")));
    expect(message).toContain("exceeds the approved campaign sourcing budget");
    expect(await h.providerRunCount()).toBe(4);
  });

  it("carries the running total across runs rather than restarting it", async () => {
    const h = await harness();
    const first = await h.startRun("run-one");
    await spendFullCall(h, first.owned, "a");
    await spendFullCall(h, first.owned, "b");

    // Two calls remain in the envelope; a third must be refused, from a new run.
    const second = await h.startRun("run-two");
    await spendFullCall(h, second.owned, "c");
    await spendFullCall(h, second.owned, "d");
    const message = await refusal(() => h.t.mutation(prepare, h.request(second.owned, "e")));
    expect(message).toContain("campaign sourcing");
    expect(await h.providerRunCount()).toBe(4);
  });

  it("counts a reservation that never resolved, so nothing is dispatched past the ceiling", async () => {
    // A $0.75 envelope cannot hold two $0.50 calls. The first is left unresolved, which
    // is what an interrupted container leaves behind, and is charged at its full
    // ceiling: the next run may not treat work of unknown cost as free.
    const h = await harness({
      document: envelopeDocument({ maxTotalUsd: 0.75 }),
      runBudgetMicroUsd: 750_000,
    });
    const run = await h.startRun("interrupted");
    const prepared = await h.t.mutation(prepare, h.request(run.owned, "a"));
    await h.t.mutation(attempted, { ...run.owned, providerRunId: prepared.providerRunId });

    const next = await h.startRun("after-interruption");
    const message = await refusal(() => h.t.mutation(prepare, h.request(next.owned, "b")));
    expect(message).toContain("campaign sourcing budget");
    expect(await h.providerRunCount()).toBe(1);
  });

  it("does not release envelope budget for an unreadable cost", async () => {
    // $0.75 envelope: one call resolved with no usable cost is charged at its ceiling,
    // and a second $0.50 call plus that charge would exceed the remaining envelope.
    const h = await harness({
      document: envelopeDocument({ maxTotalUsd: 0.75 }),
      runBudgetMicroUsd: 750_000,
    });
    const run = await h.startRun("ambiguous");
    const prepared = await h.t.mutation(prepare, h.request(run.owned, "a"));
    await h.t.mutation(attempted, { ...run.owned, providerRunId: prepared.providerRunId });
    // An outcome nobody can read: no cost is ever recorded for it.
    await h.t.mutation(review, {
      ...run.owned, providerRunId: prepared.providerRunId, reasonCode: "apify_usage_ambiguous",
    });
    const stored = await h.t.run(async (ctx: any) => await ctx.db.get(prepared.providerRunId));
    expect(stored.status).toBe("needs_review");
    expect(stored.actualCostMicroUsd).toBeUndefined();

    // A later run cannot treat the unreadable call as free.
    const next = await h.startRun("after-ambiguous");
    const message = await refusal(() => h.t.mutation(prepare, h.request(next.owned, "b")));
    expect(message).toContain("campaign sourcing budget");
  });

  it("does not release envelope budget for a call that spent but produced nothing", async () => {
    const h = await harness({
      document: envelopeDocument({ maxTotalUsd: 0.75 }),
      runBudgetMicroUsd: 750_000,
    });
    const run = await h.startRun("spent-nothing-produced");
    const prepared = await h.t.mutation(prepare, h.request(run.owned, "a"));
    await h.t.mutation(attempted, { ...run.owned, providerRunId: prepared.providerRunId });
    await h.t.mutation(complete, {
      ...run.owned, providerRunId: prepared.providerRunId,
      actualCount: 0, actualCostMicroUsd: CALL_CEILING,
      externalRunId: "external-a", datasetId: "dataset-a",
    });
    const next = await h.startRun("after-empty");
    const message = await refusal(() => h.t.mutation(prepare, h.request(next.owned, "b")));
    expect(message).toContain("campaign sourcing budget");
  });

  it("counts a known cheaper cost, so an honest run keeps its remaining envelope", async () => {
    const h = await harness();
    const run = await h.startRun("cheap");
    const prepared = await h.t.mutation(prepare, h.request(run.owned, "a"));
    await h.t.mutation(attempted, { ...run.owned, providerRunId: prepared.providerRunId });
    await h.t.mutation(complete, {
      ...run.owned, providerRunId: prepared.providerRunId,
      actualCount: 10, actualCostMicroUsd: 10_000,
      externalRunId: "external-a", datasetId: "dataset-a",
    });
    // $0.01 spent against a $2.00 envelope leaves room for the next call.
    const second = await h.startRun("cheap-again");
    await expect(h.t.mutation(prepare, h.request(second.owned, "b"))).resolves.toMatchObject({ status: "prepared" });
  });
});

describe("campaign-wide call and candidate limits", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("refuses a provider call past the approved number of calls, across runs", async () => {
    // Two calls approved, each cheap enough that money is not the binding limit.
    const h = await harness({
      document: envelopeDocument({ maxTotalUsd: 20, maxTotalCandidates: 400, maxProviderDispatches: 2 }),
      runBudgetMicroUsd: 2_000_000,
    });
    const first = await h.startRun("calls-one");
    await spendFullCall(h, first.owned, "a");
    const second = await h.startRun("calls-two");
    await spendFullCall(h, second.owned, "b");
    const message = await refusal(() => h.t.mutation(prepare, h.request(second.owned, "c")));
    expect(message).toContain("campaign sourcing call limit");
    expect(await h.providerRunCount()).toBe(2);
  });

  it("refuses a provider call past the approved candidate total, across runs", async () => {
    // 15 candidates approved; each call requests 10, so the second call would reach 20.
    const h = await harness({
      document: envelopeDocument({ maxTotalUsd: 20, maxTotalCandidates: 15, maxProviderDispatches: 8, maxTotalLeads: 10 }),
      runBudgetMicroUsd: 2_000_000,
    });
    const first = await h.startRun("candidates-one");
    await spendFullCall(h, first.owned, "a");
    const second = await h.startRun("candidates-two");
    const message = await refusal(() => h.t.mutation(prepare, h.request(second.owned, "b")));
    expect(message).toContain("campaign candidate limit");
    expect(await h.providerRunCount()).toBe(1);
  });
});

describe("idempotent replay under an envelope", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("returns the existing request on replay without charging the envelope twice", async () => {
    const h = await harness();
    const first = await h.startRun("replay-one");
    const prepared = await spendFullCall(h, first.owned, "a");
    // The same deterministic request, from a later run, reuses the stored result.
    const second = await h.startRun("replay-two");
    const replayed = await h.t.mutation(prepare, h.request(second.owned, "a"));
    expect(replayed.providerRunId).toBe(prepared.providerRunId);
    expect(replayed.reused).toBe(true);
    expect(await h.providerRunCount()).toBe(1);
  });
});

describe("envelope replacement", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("refuses a document that was edited after it was approved", async () => {
    // The only way to widen an envelope now is to edit the document, and editing it changes
    // the identity its approval refers to.
    const h = await harness();
    await h.closeRun();
    const tampered = {
      ...envelopeDocument(),
      limits: { ...envelopeDocument().limits, max_total_usd: 99 },
    };
    const message = await refusal(async () => await h.t.mutation(sync, {
      serviceToken, campaignSlug, environment,
      envelopeDocument: tampered, approvalRecord: approvalFor(envelopeDocument()),
    }));
    expect(message).toContain("does not cover these limits");
    // The originally approved ceilings still stand, untouched.
    const campaign = await h.campaignRow();
    expect(campaign?.sourcingMaxTotalCostMicroUsd).toBe(ENVELOPE_USD * 1_000_000);
  });

  it("starts a separate running total for a genuinely different approved envelope", async () => {
    const h = await harness();
    const first = await h.startRun("run-one");
    for (const suffix of ["a", "b", "c", "d"]) await spendFullCall(h, first.owned, suffix);
    await h.closeRun();

    // A new client decision, recorded as its own envelope, is counted on its own.
    const widenedDocument = envelopeDocument({
      maxTotalUsd: 4, maxTotalCandidates: 80, maxTotalLeads: 40, maxProviderDispatches: 8,
    });
    const widened = { envelopeSha256: sourcingEnvelopeFingerprint(widenedDocument) };
    await h.t.mutation(sync, {
      serviceToken, campaignSlug, environment,
      envelopeDocument: widenedDocument, approvalRecord: approvalFor(widenedDocument),
    });
    const run = await h.t.mutation(start, {
      serviceToken, campaignSlug, environment,
      runKey: `${environment}:${campaignSlug}:reapproved`,
      lockToken: "lock-reapproved", lockDurationMs: 60_000, budgetMicroUsd: 2_000_000,
      sourcingEnvelopeSha256: widened.envelopeSha256,
    });
    const owned = { serviceToken, environment, runId: run.runId, lockToken: "lock-reapproved" };
    const prepared = await h.t.mutation(prepare, h.request(owned, "e"));
    expect(prepared.status).toBe("prepared");
    // The new envelope is what the campaign is now bounded by, and it is audited.
    const campaign = await h.campaignRow();
    expect(campaign?.sourcingEnvelopeSha256).toBe(widened.envelopeSha256);
    const events = await h.t.run(async (ctx: any) => await ctx.db.query("leadEvents").collect());
    expect(events.filter((row: any) => row.eventType === "sourcing_envelope_recorded")).toHaveLength(2);
  });
});

describe("approved Actor and build allowlist", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("refuses an Actor the approved envelope never named", async () => {
    const h = await harness();
    const run = await h.startRun("unapproved-actor");
    const message = await refusal(() => h.t.mutation(prepare, h.request(run.owned, "a", {
      actorId: "synthetic/unreviewed-actor", buildId: "U7RnmsWk0jAlUuhc5",
    })));
    expect(message).toContain("does not permit");
    expect(await h.providerRunCount()).toBe(0);
  });

  it("refuses an approved Actor at a build the client did not approve", async () => {
    // This is the drift the envelope exists to stop: the right Actor, a newer build.
    const h = await harness();
    const run = await h.startRun("moved-build");
    const message = await refusal(() => h.t.mutation(prepare, h.request(run.owned, "a", {
      buildId: "ZZZZZZZZZZZZZZZZZ",
    })));
    expect(message).toContain("does not permit");
    expect(await h.providerRunCount()).toBe(0);
  });

  it("refuses a request that names no Actor at all", async () => {
    const h = await harness();
    const run = await h.startRun("no-actor");
    const message = await refusal(() => h.t.mutation(prepare, h.request(run.owned, "a", {
      actorId: undefined, buildId: undefined,
    })));
    expect(message).toContain("does not identify an approved actor and build");
    expect(await h.providerRunCount()).toBe(0);
  });

  it("refuses an Actor for a stage this envelope never approved", async () => {
    // This envelope approves one Actor for finding leads and nothing else. An Actor for a
    // stage it never approved cannot run, however the request labels it.
    const h = await harness();
    const run = await h.startRun("other-stage");
    const message = await refusal(() => h.t.mutation(prepare, h.request(run.owned, "a", {
      actorId: "account56/email-verifier", buildId: "65hd7pro94QewYDPa", operation: "email_verification",
    })));
    expect(message).toContain("does not permit");
    expect(await h.providerRunCount()).toBe(0);
  });

  it("permits the Actor and build the envelope did approve", async () => {
    const h = await harness();
    const run = await h.startRun("approved-pair");
    await expect(h.t.mutation(prepare, h.request(run.owned, "a", {
      actorId: SOURCE_ACTOR.actorId, buildId: SOURCE_ACTOR.buildId,
    }))).resolves.toMatchObject({ status: "prepared" });
  });
});

describe("a campaign with no approved envelope", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("applies only the per-run budget when no envelope has been approved", async () => {
    const h = await harness({ withoutEnvelope: true, runBudgetMicroUsd: 1_000_000 });
    const run = await h.startRun("no-envelope");
    // Two $0.50 calls fit a $1.00 run budget and are not campaign-gated at all.
    await spendFullCall(h, run.owned, "a");
    await spendFullCall(h, run.owned, "b");
    expect(await h.providerRunCount()).toBe(2);

    // The third exceeds the run budget, with the run budget's own wording.
    const message = await refusal(() => h.t.mutation(prepare, h.request(run.owned, "c")));
    expect(message).toContain("exceeds the run budget");
    expect(message).not.toContain("campaign sourcing");

    // A stored provider run carries no envelope, so it joins no campaign total.
    const rows = await h.t.run(async (ctx: any) => await ctx.db.query("providerRuns").collect());
    expect(rows.every((row: any) => row.sourcingEnvelopeSha256 === undefined)).toBe(true);
  });

  it("gives each run a fresh per-run budget", async () => {
    const h = await harness({ withoutEnvelope: true, runBudgetMicroUsd: 1_000_000 });
    const first = await h.startRun("no-envelope-one");
    await spendFullCall(h, first.owned, "a");
    await spendFullCall(h, first.owned, "b");
    const second = await h.startRun("no-envelope-two");
    // Without an envelope there is no campaign-wide boundary.
    await expect(h.t.mutation(prepare, h.request(second.owned, "c"))).resolves.toMatchObject({ status: "prepared" });
  });
});

describe("weekly sourcing limit", () => {
  const allowance = makeFunctionReference<"query">("pipeline:sourcingAllowance");

  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T00:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("records the weekly limit and refuses a call that would pass it within 7 days", async () => {
    const h = await harness({ document: envelopeDocument({ maxUsdPer7Days: 1, maxProviderDispatches: 10 }) });
    const run = await h.startRun("weekly");
    expect((await h.campaignRow())?.sourcingMaxCostPer7DaysMicroUsd).toBe(1_000_000);
    await spendFullCall(h, run.owned, "a");
    await spendFullCall(h, run.owned, "b");

    const paused = await h.t.query(allowance, { serviceToken, campaignSlug, environment });
    expect(paused).toMatchObject({
      approved: true, remainingMicroUsd: 0, totalRemainingMicroUsd: 1_000_000,
      weeklyLimitMicroUsd: 1_000_000, weeklyUsedMicroUsd: 1_000_000, limitedBy: "weekly",
    });
    const message = await refusal(() => h.t.mutation(prepare, h.request(run.owned, "c")));
    expect(message).toContain("exceeds the approved weekly sourcing budget");
  });

  it("lets the search carry on once earlier spending is more than 7 days old, inside the total", async () => {
    const h = await harness({ document: envelopeDocument({ maxUsdPer7Days: 1, maxProviderDispatches: 10 }) });
    const run = await h.startRun("weekly-roll");
    await spendFullCall(h, run.owned, "a");
    await spendFullCall(h, run.owned, "b");

    vi.setSystemTime(new Date("2026-12-08T00:00:01.000Z"));
    const later = await h.startRun("weekly-roll-two");
    await spendFullCall(h, later.owned, "c");
    await spendFullCall(h, later.owned, "d");
    // The weekly limit has room again, but the $2.00 total is now spent and still ends the search.
    const message = await refusal(() => h.t.mutation(prepare, h.request(later.owned, "e")));
    expect(message).toContain("exceeds the approved campaign sourcing budget");
  });

  it("refuses a weekly limit larger than the total", async () => {
    const document = envelopeDocument({ maxUsdPer7Days: 3 });
    const t = testDb();
    const message = await refusal(() => t.mutation(sync, {
      serviceToken, campaignSlug, environment, envelopeDocument: document, approvalRecord: approvalFor(document),
    }));
    expect(message).toContain("weekly cost limit");
  });

  it("refuses an approval that leaves out the weekly limit its search carries", async () => {
    const document = envelopeDocument({ maxUsdPer7Days: 1 });
    const { max_usd_per_7_days: _dropped, ...approval } = approvalFor(document) as Record<string, unknown>;
    const t = testDb();
    const message = await refusal(() => t.mutation(sync, {
      serviceToken, campaignSlug, environment, envelopeDocument: document, approvalRecord: approval,
    }));
    expect(message).toContain("different limits");
  });
});
