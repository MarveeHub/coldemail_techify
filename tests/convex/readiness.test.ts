import { describe, expect, it } from "vitest";
import { internal } from "../../convex/_generated/api";
import { qualifyAndVerify, seedCampaign, seedCandidate, testDb } from "./helpers";

describe("bounded readiness and performance", () => {
  it("uses indexed deployability and transactional campaign stats", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    const candidate = await seedCandidate(t, campaignId);
    await qualifyAndVerify(t, campaignId, candidate!._id);
    const report = await t.query(internal.reports.campaignReadiness, { campaignId });
    expect(report.counts).toMatchObject({ candidates: 1, leads: 1, deployable: 1 });
    expect(report.gates.statsConsistent).toBe(true);
    expect(report.gates.hasDeployableLeads).toBe(true);

    const expired = await t.mutation(internal.verifications.expireStaleBatch, {
      campaignId, now: 1_900_000_000_000, limit: 100,
    });
    expect(expired).toMatchObject({ expired: 1, moreMayRemain: false });
    const afterExpiry = await t.query(internal.reports.campaignReadiness, { campaignId });
    expect(afterExpiry.counts).toMatchObject({ deployable: 0 });
    expect(afterExpiry.gates.hasDeployableLeads).toBe(false);
  });

  it("bounds performance reporting to at most 366 snapshots", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    await t.mutation(internal.metrics.upsertDailySnapshot, {
      campaignId, metricDate: "2026-08-07", basis: "canonical_events",
      sent: 10, delivered: 9, bounced: 1, replied: 2, positiveReplies: 1, optOuts: 0,
      snapshotAt: 1_800_000_000_000,
    });
    const report = await t.query(internal.reports.campaignPerformance, { campaignId, startDate: "2026-08-01", endDate: "2026-08-31" });
    expect(report.totals).toMatchObject({ sent: 10, positiveReplies: 1 });
    expect(report.days).toHaveLength(1);
  });

  it("uses the standard two-week and score-above-90 warmup gate", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "warmup-gate");
    const observedAt = Date.now();
    const domainId = await t.mutation(internal.infrastructure.upsertDomain, {
      campaignId, domain: "outreach.example",
    });
    await t.mutation(internal.infrastructure.upsertMailbox, {
      campaignId, domainId, email: "alex@outreach.example", warmupEnabled: true,
      connectionHealthy: true, setupPending: false, source: "instantly_v2_api", observedAt,
      warmupScore: 91, warmupStartedAt: Date.now() - 15 * 24 * 60 * 60 * 1000,
    });
    expect((await t.query(internal.reports.campaignReadiness, { campaignId })).gates.warmupReady).toBe(true);
    await t.mutation(internal.infrastructure.upsertMailbox, {
      campaignId, domainId, email: "alex@outreach.example", warmupEnabled: true,
      connectionHealthy: true, setupPending: false, source: "instantly_v2_api", observedAt,
      warmupScore: 90, warmupStartedAt: Date.now() - 15 * 24 * 60 * 60 * 1000,
    });
    expect((await t.query(internal.reports.campaignReadiness, { campaignId })).gates.warmupReady).toBe(false);
  });
});
