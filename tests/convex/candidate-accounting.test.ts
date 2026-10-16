import { beforeEach, describe, expect, it } from "vitest";
import { makeFunctionReference } from "convex/server";
import { testDb } from "./helpers";
import { sourcingEnvelopeFingerprint } from "../../convex/lib/sourcingEnvelope";

/**
 * How many candidates an approved envelope has actually consumed.
 *
 * The first live QA attempt exposed the bug these tests pin down. A provider refused the request
 * before any run existed: it cost nothing and returned nothing, and the money accounting
 * correctly recorded $0 — but the candidate accounting counted all three requested candidates
 * forever, leaving the campaign with nothing left to source. One provider hiccup permanently
 * shrank what the client could look at.
 *
 * Candidates are now counted the way money already was: what a call actually consumed once that
 * is known, and the full request while it is not. Nothing here relaxes the money ceiling, the
 * dispatch ceiling, or the Actor allowlist, and each of those is asserted alongside.
 */

const sync = makeFunctionReference<"mutation">("pipeline:syncSourcingEnvelope");
const start = makeFunctionReference<"mutation">("pipeline:start");
const finish = makeFunctionReference<"mutation">("pipeline:finish");
const prepare = makeFunctionReference<"mutation">("pipeline:prepareProviderRequest");
const attempted = makeFunctionReference<"mutation">("pipeline:markProviderRequestAttempted");
const complete = makeFunctionReference<"mutation">("pipeline:completeProviderRequest");
const review = makeFunctionReference<"mutation">("pipeline:markProviderRequestNeedsReview");
const fail = makeFunctionReference<"mutation">("pipeline:failProviderRequest");
const allowance = makeFunctionReference<"query">("pipeline:sourcingAllowance");

const serviceToken = "synthetic-candidate-accounting-token";
const environment = "development" as const;
const campaignSlug = "synthetic-candidates";
const ACTOR = { actorId: "code_crafter/leads-finder", buildId: "0FRSVh6S4FR2DmRcR" };
const EMPLOYMENT_ACTOR = {
  actorId: "harvestapi/linkedin-profile-scraper",
  buildId: "7VC0q53pUt9G4TR5x",
};

/** Ten candidates and plenty of money, so the candidate figure is the only thing under test. */
function envelopeDocument(overrides: Partial<{ candidates: number; dispatches: number; usd: number }> = {}) {
  return {
    schema_version: 1,
    mode: "bounded_campaign_sourcing",
    campaign_slug: campaignSlug,
    environment,
    search_description: "US software companies, head of sales",
    limits: {
      max_total_candidates: overrides.candidates ?? 10,
      // Never more leads than candidates, which the envelope refuses outright.
      max_total_leads: Math.min(5, overrides.candidates ?? 10),
      max_total_usd: overrides.usd ?? 20,
      max_provider_dispatches: overrides.dispatches ?? 20,
    },
    fallbacks_allowed: false,
    safety: { lead_upload_authorized: false, campaign_activation_authorized: false, sending_authorized: false },
    stages: {
      source_leads: {
        record_limit: 5,
        preferred: {
          provider_key: "code_crafter", display_name: "Lead Finder",
          actor_id: ACTOR.actorId, build_id: ACTOR.buildId,
          max_records_per_call: 5, cost_ceiling_usd_per_call: 0.5,
        },
      },
      employment_validation: {
        record_limit: 5,
        preferred: {
          provider_key: "harvest", display_name: "Employment Validation",
          actor_id: EMPLOYMENT_ACTOR.actorId, build_id: EMPLOYMENT_ACTOR.buildId,
          max_records_per_call: 5, cost_ceiling_usd_per_call: 0.5,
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
    approved_at: "2026-09-16T12:00:00.000Z",
    approval_statement: "Yes, go ahead.",
    max_total_candidates: document.limits.max_total_candidates,
    max_total_leads: document.limits.max_total_leads,
    max_total_usd: document.limits.max_total_usd,
    max_provider_dispatches: document.limits.max_provider_dispatches,
    fallbacks_allowed: document.fallbacks_allowed,
  };
}

async function harness(overrides: Parameters<typeof envelopeDocument>[0] = {}) {
  const t = testDb();
  const document = envelopeDocument(overrides);
  await t.mutation(sync, {
    serviceToken, campaignSlug, environment,
    envelopeDocument: document, approvalRecord: approvalFor(document),
  });
  let open: { runId: string; lockToken: string } | null = null;

  /** A fresh pipeline run, as a restart or a later scheduled firing produces. */
  async function startRun(label: string) {
    if (open) {
      await t.mutation(finish, { serviceToken, environment, runId: open.runId, lockToken: open.lockToken });
    }
    const lockToken = `lock-${label}`;
    const run = await t.mutation(start, {
      serviceToken, campaignSlug, environment,
      runKey: `${environment}:${campaignSlug}:${label}`,
      lockToken, lockDurationMs: 60_000, budgetMicroUsd: 2_000_000,
      sourcingEnvelopeSha256: sourcingEnvelopeFingerprint(document),
    });
    if (!run.started) throw new Error(`run ${label} did not start: ${run.reason}`);
    open = { runId: run.runId, lockToken };
    return { serviceToken, environment, runId: run.runId, lockToken };
  }

  async function request(owned: Record<string, unknown>, suffix: string, requestedCount: number) {
    return await t.mutation(prepare, {
      ...owned, provider: "apify", operation: "source_leads",
      requestId: `${campaignSlug}-${suffix}`, requestSha256: suffix.padEnd(64, "0").slice(0, 64),
      actorId: ACTOR.actorId, buildId: ACTOR.buildId,
      recordCap: 5, costCapMicroUsd: 500_000,
      requestedCount, estimatedCostMicroUsd: 500_000,
    });
  }

  const read = async () => await t.query(allowance, { serviceToken, campaignSlug, environment });
  return { t, startRun, request, read };
}

async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String(error);
  }
  throw new Error("expected a refusal");
}

describe("how a call in flight is counted", () => {
  beforeEach(() => { process.env.PIPELINE_SERVICE_TOKEN = serviceToken; });

  it("reserves the whole request while the outcome is unknown", async () => {
    const h = await harness();
    const owned = await h.startRun("one");
    await h.request(owned, "a", 3);
    // Nothing is known yet, so the full request is held.
    expect(await h.read()).toMatchObject({ usedCandidates: 3, remainingCandidates: 7 });
  });

  it("still reserves the whole request once the Actor has been started", async () => {
    const h = await harness();
    const owned = await h.startRun("one");
    const prepared = await h.request(owned, "a", 3);
    await h.t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    expect(await h.read()).toMatchObject({ usedCandidates: 3, remainingCandidates: 7 });
  });
});

describe("how a resolved call is counted", () => {
  beforeEach(() => { process.env.PIPELINE_SERVICE_TOKEN = serviceToken; });

  async function resolve(count: number, cost = 10_000) {
    const h = await harness();
    const owned = await h.startRun("one");
    const prepared = await h.request(owned, "a", 3);
    await h.t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await h.t.mutation(complete, {
      ...owned, providerRunId: prepared.providerRunId,
      actualCount: count, actualCostMicroUsd: cost,
      externalRunId: "external-a", datasetId: "dataset-a",
    });
    return h;
  }

  it("counts exactly what came back when all three arrived", async () => {
    expect(await (await resolve(3)).read()).toMatchObject({ usedCandidates: 3, remainingCandidates: 7 });
  });

  it("counts only one when a request for three returned one", async () => {
    // The two that never arrived were never looked at, so they stay available.
    expect(await (await resolve(1)).read()).toMatchObject({ usedCandidates: 1, remainingCandidates: 9 });
  });

  it("counts nothing when nothing came back", async () => {
    expect(await (await resolve(0)).read()).toMatchObject({ usedCandidates: 0, remainingCandidates: 10 });
  });

  it("does not count validation of sourced people as newly sourced candidates", async () => {
    const h = await harness({ candidates: 3 });
    const owned = await h.startRun("validation-after-full-source");
    const source = await h.request(owned, "a", 3);
    await h.t.mutation(attempted, { ...owned, providerRunId: source.providerRunId });
    await h.t.mutation(complete, {
      ...owned, providerRunId: source.providerRunId,
      actualCount: 3, actualCostMicroUsd: 10_000,
      externalRunId: "external-source", datasetId: "dataset-source",
    });

    await expect(h.t.mutation(prepare, {
      ...owned, provider: "apify", operation: "employment_validation",
      requestId: `${campaignSlug}-employment`, requestSha256: "e".repeat(64),
      actorId: EMPLOYMENT_ACTOR.actorId, buildId: EMPLOYMENT_ACTOR.buildId,
      recordCap: 5, costCapMicroUsd: 500_000,
      requestedCount: 3, estimatedCostMicroUsd: 500_000,
    })).resolves.toMatchObject({ status: "prepared" });
    expect(await h.read()).toMatchObject({ usedCandidates: 3, remainingCandidates: 0 });
  });

  it("counts nothing for a failure that returned nothing", async () => {
    // This is the exact shape of the live refusal that started all this.
    const h = await harness();
    const owned = await h.startRun("one");
    const prepared = await h.request(owned, "a", 3);
    await h.t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await h.t.mutation(fail, {
      ...owned, providerRunId: prepared.providerRunId,
      errorCode: "apify_actor_forbidden", actualCount: 0, actualCostMicroUsd: 0,
    });
    expect(await h.read()).toMatchObject({
      usedCandidates: 0, remainingCandidates: 10, spentMicroUsd: 0,
    });
  });
});

describe("how an ambiguous outcome is counted", () => {
  beforeEach(() => { process.env.PIPELINE_SERVICE_TOKEN = serviceToken; });

  it("keeps the whole request when the outcome cannot be read", async () => {
    const h = await harness();
    const owned = await h.startRun("one");
    const prepared = await h.request(owned, "a", 3);
    await h.t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await h.t.mutation(review, {
      ...owned, providerRunId: prepared.providerRunId, reasonCode: "apify_usage_ambiguous",
    });
    // Nobody knows what it looked at, so it is charged at what it asked for.
    expect(await h.read()).toMatchObject({ usedCandidates: 3, remainingCandidates: 7 });
  });

  it("charges the larger figure when a call returned more than it asked for", async () => {
    // A cap breach lands as needs_review with a real count. Counting the request would
    // understate what was actually looked at, so the larger of the two wins.
    const h = await harness();
    const owned = await h.startRun("one");
    const prepared = await h.request(owned, "a", 3);
    await h.t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await h.t.mutation(complete, {
      ...owned, providerRunId: prepared.providerRunId,
      actualCount: 5, actualCostMicroUsd: 10_000,
      externalRunId: "external-a", datasetId: "dataset-a",
    });
    expect(await h.read()).toMatchObject({ usedCandidates: 5, remainingCandidates: 5 });
  });
});

describe("the allowance is shared across runs and survives restarts", () => {
  beforeEach(() => { process.env.PIPELINE_SERVICE_TOKEN = serviceToken; });

  it("carries the corrected figure into a later pipeline run", async () => {
    const h = await harness();
    const first = await h.startRun("one");
    const prepared = await h.request(first, "a", 3);
    await h.t.mutation(attempted, { ...first, providerRunId: prepared.providerRunId });
    await h.t.mutation(complete, {
      ...first, providerRunId: prepared.providerRunId,
      actualCount: 2, actualCostMicroUsd: 10_000,
      externalRunId: "external-a", datasetId: "dataset-a",
    });

    // A brand-new run reads the same running total, not a fresh one.
    await h.startRun("two");
    expect(await h.read()).toMatchObject({ usedCandidates: 2, remainingCandidates: 8 });
  });

  it("still refuses a call that would pass the approved candidate total", async () => {
    const h = await harness({ candidates: 4 });
    const first = await h.startRun("one");
    const prepared = await h.request(first, "a", 3);
    await h.t.mutation(attempted, { ...first, providerRunId: prepared.providerRunId });
    await h.t.mutation(complete, {
      ...first, providerRunId: prepared.providerRunId,
      actualCount: 3, actualCostMicroUsd: 10_000,
      externalRunId: "external-a", datasetId: "dataset-a",
    });
    const second = await h.startRun("two");
    // Three used of four approved; a request for three more does not fit.
    expect(await refusal(() => h.request(second, "b", 3))).toContain("campaign candidate limit");
    expect(await h.read()).toMatchObject({ usedCandidates: 3, remainingCandidates: 1 });
  });

  it("lets a zero-result failure be retried without the allowance having shrunk", async () => {
    // The live situation: a refused attempt stays in history, and the campaign can still source.
    const h = await harness({ candidates: 3 });
    const first = await h.startRun("one");
    const prepared = await h.request(first, "a", 3);
    await h.t.mutation(attempted, { ...first, providerRunId: prepared.providerRunId });
    await h.t.mutation(fail, {
      ...first, providerRunId: prepared.providerRunId,
      errorCode: "apify_actor_forbidden", actualCount: 0, actualCostMicroUsd: 0,
    });
    expect(await h.read()).toMatchObject({ usedCandidates: 0, remainingCandidates: 3 });

    // The failed row is still there — history is not rewritten.
    const rows = await h.t.run(async (ctx: any) => await ctx.db.query("providerRuns").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("failed");
    expect(rows[0].errorCode).toBe("apify_actor_forbidden");
    expect(rows[0].requestedCount).toBe(3);

    // And a fresh request for all three is accepted.
    const second = await h.startRun("two");
    await expect(h.request(second, "b", 3)).resolves.toMatchObject({ status: "prepared" });
  });
});

describe("a half-known outcome is charged at what is known", () => {
  beforeEach(() => { process.env.PIPELINE_SERVICE_TOKEN = serviceToken; });

  async function ambiguous(known: { actualCount?: number; actualCostMicroUsd?: number }) {
    const h = await harness();
    const owned = await h.startRun("one");
    const prepared = await h.request(owned, "a", 3);
    await h.t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await h.t.mutation(review, {
      ...owned, providerRunId: prepared.providerRunId,
      reasonCode: "apify_usage_ambiguous", ...known,
    });
    return h;
  }

  it("charges a known cost rather than the ceiling", async () => {
    // The live case: $0.02 stated against a $0.50 ceiling.
    const h = await ambiguous({ actualCostMicroUsd: 20_000 });
    const state = await h.read();
    expect(state).toMatchObject({ spentMicroUsd: 20_000 });
    expect(state.spentMicroUsd).not.toBe(500_000);
  });

  it("still reserves the ceiling when no cost was stated", async () => {
    expect(await (await ambiguous({})).read()).toMatchObject({ spentMicroUsd: 500_000 });
  });

  it("counts a known zero return as zero candidates", async () => {
    const h = await ambiguous({ actualCount: 0, actualCostMicroUsd: 20_000 });
    expect(await h.read()).toMatchObject({ usedCandidates: 0, remainingCandidates: 10 });
  });

  it("still holds the whole request when no count was stated", async () => {
    expect(await (await ambiguous({ actualCostMicroUsd: 20_000 })).read())
      .toMatchObject({ usedCandidates: 3, remainingCandidates: 7 });
  });
});

describe("nothing else changed", () => {
  beforeEach(() => { process.env.PIPELINE_SERVICE_TOKEN = serviceToken; });

  it("counts money exactly as before", async () => {
    const h = await harness();
    const owned = await h.startRun("one");
    const prepared = await h.request(owned, "a", 3);
    // Unresolved: the full ceiling is committed even though no candidate count is known.
    expect(await h.read()).toMatchObject({ committedMicroUsd: 500_000, spentMicroUsd: 0 });
    await h.t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await h.t.mutation(complete, {
      ...owned, providerRunId: prepared.providerRunId,
      actualCount: 1, actualCostMicroUsd: 12_345,
      externalRunId: "external-a", datasetId: "dataset-a",
    });
    expect(await h.read()).toMatchObject({
      committedMicroUsd: 0, spentMicroUsd: 12_345, remainingMicroUsd: 20_000_000 - 12_345,
    });
  });

  it("charges an unreadable cost at the full ceiling, as before", async () => {
    const h = await harness();
    const owned = await h.startRun("one");
    const prepared = await h.request(owned, "a", 3);
    await h.t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await h.t.mutation(review, {
      ...owned, providerRunId: prepared.providerRunId, reasonCode: "apify_usage_ambiguous",
    });
    expect(await h.read()).toMatchObject({ spentMicroUsd: 500_000 });
  });

  it("counts dispatches exactly as before, including failures", async () => {
    const h = await harness();
    const owned = await h.startRun("one");
    const prepared = await h.request(owned, "a", 3);
    await h.t.mutation(attempted, { ...owned, providerRunId: prepared.providerRunId });
    await h.t.mutation(fail, {
      ...owned, providerRunId: prepared.providerRunId,
      errorCode: "apify_actor_forbidden", actualCount: 0, actualCostMicroUsd: 0,
    });
    // A dispatch that happened still happened, even though it consumed no candidates.
    expect(await h.read()).toMatchObject({ usedDispatches: 1, remainingDispatches: 19, usedCandidates: 0 });
  });

  it("still refuses an Actor or build the envelope did not approve", async () => {
    const h = await harness();
    const owned = await h.startRun("one");
    expect(await refusal(() => h.t.mutation(prepare, {
      ...owned, provider: "apify", operation: "source_leads",
      requestId: `${campaignSlug}-wrong`, requestSha256: "c".repeat(64),
      actorId: "synthetic/unreviewed-actor", buildId: "U7RnmsWk0jAlUuhc5",
      recordCap: 5, costCapMicroUsd: 500_000, requestedCount: 1, estimatedCostMicroUsd: 500_000,
    }))).toContain("does not permit");
    expect(await refusal(() => h.t.mutation(prepare, {
      ...owned, provider: "apify", operation: "source_leads",
      requestId: `${campaignSlug}-moved`, requestSha256: "d".repeat(64),
      actorId: ACTOR.actorId, buildId: "SOMEOTHERBUILD00",
      recordCap: 5, costCapMicroUsd: 500_000, requestedCount: 1, estimatedCostMicroUsd: 500_000,
    }))).toContain("does not permit");
  });

  it("still reports the approval and envelope unchanged", async () => {
    const h = await harness();
    await h.startRun("one");
    const state = await h.read();
    expect(state).toMatchObject({ approved: true, maxTotalLeads: 5 });
    expect(state).toMatchObject({ envelopeSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });
});
