import { beforeEach, describe, expect, it } from "vitest";
import { api, internal } from "../../convex/_generated/api";
import { qualifyAndVerify, seedCampaign, seedCandidate, seedPipelineRun, testDb } from "./helpers";

/**
 * The infrastructure half of launch readiness, driven entirely through the production path.
 *
 * Every campaign here is set up by calling `pipeline.recordInfrastructureState`, the same
 * service-token mutation the campaign build calls. That is deliberate. The gates this file
 * covers were previously fed only by internal mutations that no production code ever called,
 * so they were permanently false and no real campaign could reach a pass — and the tests did
 * not notice, because they called those internal mutations themselves. A test that reaches the
 * database by a route production cannot take proves the database, not the product.
 *
 * Two independent facts decide this half, and neither substitutes for the other. Inbox Insiders
 * says whether the order it provisioned finished; Instantly says whether each mailbox is
 * connected and warm. A completed order with cold mailboxes is not ready, and warm mailboxes
 * behind a failed order are not ready either.
 */

const DAY = 24 * 60 * 60 * 1000;
const serviceToken = "test-service-token";
const environment = "staging" as const;
const SLUG = "infra-readiness";

type Mailbox = {
  email?: string;
  connectionHealthy?: boolean;
  setupPending?: boolean;
  warmupEnabled?: boolean;
  warmupScore?: number;
  warmupStartedAt?: number;
};

/** A mailbox Instantly reports as connected, past setup, and comfortably warm. */
function healthyMailbox(overrides: Mailbox = {}) {
  return {
    email: "alex@send.example.com",
    connectionHealthy: true,
    setupPending: false,
    warmupEnabled: true,
    warmupScore: 95,
    warmupStartedAt: Date.now() - 15 * DAY,
    ...overrides,
  };
}

async function record(t: ReturnType<typeof testDb>, input: {
  status: string;
  mailboxes?: Mailbox[];
  currentStep?: string;
  errorMessage?: string;
  observedAt?: number;
}) {
  return await t.mutation(api.pipeline.recordInfrastructureState, {
    serviceToken, campaignSlug: SLUG, environment,
    observedAt: input.observedAt ?? Date.now(),
    order: {
      orderId: "order-1", runId: "run-1", status: input.status as never,
      ...(input.currentStep === undefined ? {} : { currentStep: input.currentStep }),
      ...(input.errorMessage === undefined ? {} : { errorMessage: input.errorMessage }),
    },
    domains: [{ domain: "send.example.com" }],
    mailboxes: (input.mailboxes ?? [healthyMailbox()]).map((mailbox) => healthyMailbox(mailbox)),
  });
}

/** A campaign whose lead-side gates are already satisfied, so infrastructure decides the rest. */
async function campaignWithLeads(t: ReturnType<typeof testDb>) {
  const campaignId = await seedCampaign(t, SLUG);
  const candidate = await seedCandidate(t, campaignId);
  await qualifyAndVerify(t, campaignId, candidate!._id);
  // A verification run that reported its bounce rate, so the lead-side gates are genuinely
  // all satisfied and the infrastructure gates are the only thing left to decide the verdict.
  const owningRun = await seedPipelineRun(t, campaignId);
  const prepared = await t.mutation(internal.providerRuns.prepare, {
    campaignId, pipelineRunId: owningRun, provider: "apify", operation: "email_verification",
    requestId: "bounce-rate-run", requestSha256: "b".repeat(64),
    actorId: "example/email-verifier", buildId: "build-1",
    recordCap: 1, costCapMicroUsd: 100_000, requestedCount: 1, estimatedCostMicroUsd: 100_000,
  });
  await t.mutation(internal.providerRuns.markAttempted, { campaignId, runId: prepared.runId });
  await t.mutation(internal.providerRuns.complete, {
    campaignId, runId: prepared.runId, actualCount: 1, actualCostMicroUsd: 100_000,
    externalRunId: "bounce-rate-run", datasetId: "dataset-bounce-rate",
    bounceRateEstimate: 0.01,
  });
  return campaignId;
}

async function gates(t: ReturnType<typeof testDb>, campaignId: unknown) {
  return (await t.query(internal.reports.campaignReadiness, { campaignId: campaignId as never })).gates;
}

describe("the provisioning order decides the infrastructure gate", () => {
  beforeEach(() => { process.env.PIPELINE_SERVICE_TOKEN = serviceToken; });

  it.each([
    ["queued", "an order that has not started"],
    ["running", "an order still being provisioned"],
    ["failed", "an order that did not finish"],
    ["cancelled", "an order that was called off"],
  ])("refuses a %s order (%s)", async (status) => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    const result = await record(t, { status });
    expect(result.gates.infrastructureProvisioned).toBe(false);
    expect((await gates(t, campaignId)).infrastructureProvisioned).toBe(false);
  });

  it("refuses completed_with_warnings, which is for a person to look at", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    // The provider finished but flagged something. Passing this silently is exactly the
    // failure the separate status exists to prevent.
    await record(t, { status: "completed_with_warnings" });
    const observed = await gates(t, campaignId);
    expect(observed.infrastructureProvisioned).toBe(false);
    // The mailboxes behind it are genuinely fine; it is the order that is unresolved.
    expect(observed.warmupReady).toBe(true);
    expect(observed.mailboxesConnected).toBe(true);
  });

  it("accepts only a clean completion", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    await record(t, { status: "completed" });
    expect((await gates(t, campaignId)).infrastructureProvisioned).toBe(true);
  });

  it("reports nothing provisioned before any observation is recorded", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    const observed = await gates(t, campaignId);
    expect(observed.infrastructureProvisioned).toBe(false);
    expect(observed.mailboxesConnected).toBe(false);
    expect(observed.warmupReady).toBe(false);
  });

  it("keeps the observation's source and timestamp so a stale reading is visible", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    await record(t, { status: "running", currentStep: "connect_domains_smtp" });
    const report = await t.query(internal.reports.campaignReadiness, { campaignId });
    expect(report.infrastructureOrder).toMatchObject({
      status: "running", currentStep: "connect_domains_smtp", source: "inbox_insiders_api_v1",
    });
    expect(report.infrastructureOrder?.observedAt).toBeGreaterThan(0);
  });

  it("updates one row rather than stacking observations of the same order", async () => {
    const t = testDb();
    await campaignWithLeads(t);
    await record(t, { status: "running" });
    await record(t, { status: "completed" });
    const rows = await t.run(async (ctx) => await ctx.db.query("infrastructureOrders").collect());
    expect(rows).toHaveLength(1);
  });
});

describe("a completed order never stands in for mailbox health", () => {
  beforeEach(() => { process.env.PIPELINE_SERVICE_TOKEN = serviceToken; });

  it("refuses when Instantly lists no mailbox at all", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    await record(t, { status: "completed", mailboxes: [] });
    const observed = await gates(t, campaignId);
    expect(observed.infrastructureProvisioned).toBe(true);
    expect(observed.mailboxesConnected).toBe(false);
    expect(observed.warmupReady).toBe(false);
  });

  it("refuses a mailbox that is still being set up", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    await record(t, { status: "completed", mailboxes: [{ setupPending: true }] });
    expect((await gates(t, campaignId)).mailboxesConnected).toBe(false);
  });

  it("refuses a mailbox whose connection is unhealthy", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    await record(t, { status: "completed", mailboxes: [{ connectionHealthy: false }] });
    expect((await gates(t, campaignId)).mailboxesConnected).toBe(false);
  });

  it("refuses warmup that has not run long enough", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    await record(t, {
      status: "completed",
      mailboxes: [{ warmupStartedAt: Date.now() - 13 * DAY, warmupScore: 99 }],
    });
    expect((await gates(t, campaignId)).warmupReady).toBe(false);
  });

  it("refuses warmup whose score is at or below the floor, however long it has run", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    // Twice the minimum period. Waiting is never the qualifying condition.
    await record(t, {
      status: "completed",
      mailboxes: [{ warmupStartedAt: Date.now() - 30 * DAY, warmupScore: 90 }],
    });
    expect((await gates(t, campaignId)).warmupReady).toBe(false);
  });

  it("refuses when warmup was never switched on", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    await record(t, { status: "completed", mailboxes: [{ warmupEnabled: false }] });
    expect((await gates(t, campaignId)).warmupReady).toBe(false);
  });

  it("refuses when one mailbox of several is not ready", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    await record(t, {
      status: "completed",
      mailboxes: [
        { email: "alex@send.example.com" },
        { email: "sam@send.example.com", warmupScore: 20 },
      ],
    });
    expect((await gates(t, campaignId)).warmupReady).toBe(false);
  });

  it("stops trusting a mailbox that has since disappeared from Instantly", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    await record(t, {
      status: "completed",
      mailboxes: [
        { email: "alex@send.example.com" },
        { email: "sam@send.example.com" },
      ],
    });
    expect((await gates(t, campaignId)).warmupReady).toBe(true);

    // A later reading lists only one of them. The row left behind still holds the healthy
    // warmup it had on the day it vanished, and must not keep counting.
    await record(t, { status: "completed", mailboxes: [{ email: "alex@send.example.com" }] });
    const observed = await gates(t, campaignId);
    expect(observed.warmupReady).toBe(false);
    expect(observed.mailboxesConnected).toBe(false);
  });

  it("stops trusting every mailbox when Instantly lists none at all", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    const healthyReading = Date.now() - 60_000;
    await record(t, {
      status: "completed", observedAt: healthyReading,
      mailboxes: [
        { email: "alex@send.example.com" },
        { email: "sam@send.example.com" },
      ],
    });
    expect((await gates(t, campaignId)).warmupReady).toBe(true);

    // The next reading is empty: the connection is broken, or the workspace was cleared.
    // No mailbox row is touched by an empty list, so nothing about the rows themselves says
    // they are stale. The reading was still made, and it must win over the healthy one.
    const result = await record(t, { status: "completed", observedAt: healthyReading + 60_000, mailboxes: [] });
    expect(result.gates.warmupReady).toBe(false);
    expect(result.gates.mailboxesConnected).toBe(false);
    const observed = await gates(t, campaignId);
    expect(observed.warmupReady).toBe(false);
    expect(observed.mailboxesConnected).toBe(false);
  });
});

describe("a fully provisioned, connected and warmed campaign satisfies every gate", () => {
  beforeEach(() => { process.env.PIPELINE_SERVICE_TOKEN = serviceToken; });

  it("turns every operational gate true through the production path", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    const result = await record(t, { status: "completed" });

    expect(result.gates).toEqual({
      infrastructureWithinBound: true,
      statsConsistent: true,
      infrastructureProvisioned: true,
      mailboxesConnected: true,
      warmupReady: true,
      hasDeployableLeads: true,
      verificationFresh: true,
      verificationBounceRateBelowThreePercent: true,
    });
    expect(Object.values(await gates(t, campaignId)).every(Boolean)).toBe(true);
  });

  it("leaves the campaign paused and authorizes nothing", async () => {
    const t = testDb();
    const campaignId = await campaignWithLeads(t);
    await record(t, { status: "completed" });
    const report = await t.query(internal.reports.campaignReadiness, { campaignId });
    // Recording observations is not activation. The campaign's own state is untouched by it.
    expect(report.campaign.status).toBe("pending");
    expect(report.counts?.messages).toBe(0);
  });
});
