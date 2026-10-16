import { describe, expect, it } from "vitest";
import { internalRef, qualifyAndVerify, seedCampaign, seedCandidate, testDb } from "./helpers";

describe("downstream funnel outcomes", () => {
  it("records an idempotent ordered outcome path and revenue", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "funnel");
    const candidate = await seedCandidate(t, campaignId);
    const lead = await qualifyAndVerify(t, campaignId, candidate!._id);
    const record = internalRef("funnel:record");
    const base = { campaignId, leadId: lead!._id, operatorIdentity: "synthetic-operator", sourceKey: "manual-sales-update" };
    const booked = { ...base, eventKey: "event-booked", stage: "gap_scan_booked", occurredAt: 1_800_000_001_000 };
    const bookedId = await t.mutation(record, booked);
    expect(await t.mutation(record, booked)).toEqual(bookedId);
    await t.mutation(record, { ...base, eventKey: "event-completed", stage: "gap_scan_completed", occurredAt: 1_800_000_002_000 });
    await t.mutation(record, { ...base, eventKey: "event-proposal", stage: "proposal_sent", occurredAt: 1_800_000_003_000 });
    await t.mutation(record, { ...base, eventKey: "event-won", stage: "won", occurredAt: 1_800_000_004_000, valueMinor: 4_000_000, currency: "usd" });
    const summary = await t.query(internalRef("funnel:campaignSummary"), { campaignId });
    expect(summary).toMatchObject({ gapScansBooked: 1, gapScansCompleted: 1, proposalsSent: 1, won: 1, lost: 0, wonValueMinor: 4_000_000, currency: "USD" });
    const outcome = await t.run(async (ctx) => await ctx.db.query("leadOutcomes").withIndex("by_lead", (q) => q.eq("leadId", lead!._id)).unique());
    expect(outcome).toMatchObject({ stage: "won", valueMinor: 4_000_000, currency: "USD" });
  });

  it("rejects skipped, duplicate, and cross-campaign funnel transitions", async () => {
    const t = testDb();
    const campaignA = await seedCampaign(t, "funnel-a");
    const campaignB = await seedCampaign(t, "funnel-b");
    const candidate = await seedCandidate(t, campaignA);
    const lead = await qualifyAndVerify(t, campaignA, candidate!._id);
    const record = internalRef("funnel:record");
    await expect(t.mutation(record, {
      campaignId: campaignA, leadId: lead!._id, eventKey: "skip", stage: "proposal_sent",
      occurredAt: 1_800_000_001_000, sourceKey: "manual", operatorIdentity: "synthetic-operator",
    })).rejects.toThrow("funnel must begin");
    await expect(t.mutation(record, {
      campaignId: campaignB, leadId: lead!._id, eventKey: "cross", stage: "gap_scan_booked",
      occurredAt: 1_800_000_001_000, sourceKey: "manual", operatorIdentity: "synthetic-operator",
    })).rejects.toThrow("lead does not belong to campaign");

    await t.mutation(record, {
      campaignId: campaignA, leadId: lead!._id, eventKey: "booked-original", stage: "gap_scan_booked",
      occurredAt: 1_800_000_001_000, sourceKey: "manual", operatorIdentity: "synthetic-operator",
    });
    await expect(t.mutation(record, {
      campaignId: campaignA, leadId: lead!._id, eventKey: "booked-duplicate", stage: "gap_scan_booked",
      occurredAt: 1_800_000_001_100, sourceKey: "manual", operatorIdentity: "synthetic-operator",
    })).rejects.toThrow("funnel stage already recorded for lead");
  });
});
