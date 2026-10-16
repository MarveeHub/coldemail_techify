import { describe, expect, it } from "vitest";
import { internal } from "../../convex/_generated/api";
import { qualifyAndVerify, seedCampaign, seedCandidate, testDb } from "./helpers";

describe("personalization provenance and constrained events", () => {
  it("supports category observations without a URL and requires sourced prospect specifics", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    const candidate = await seedCandidate(t, campaignId);
    const lead = await qualifyAndVerify(t, campaignId, candidate!._id);
    await t.mutation(internal.personalization.applyBatch, {
      campaignId,
      rows: [{ leadId: lead!._id, researchSummary: "Segment relevance", personalizationLine: "Defense shops often face documentation load.", basis: "category", provenanceKey: "strategy:cmmc-icp", sourcedAt: 1_800_000_000_100 }],
    });
    await expect(t.mutation(internal.personalization.applyBatch, {
      campaignId,
      rows: [{ leadId: lead!._id, researchSummary: "Specific", personalizationLine: "Specific observation", basis: "prospect_specific", provenanceKey: "research:1", sourcedAt: 1_800_000_000_200 }],
    })).rejects.toThrow("requires a source URL");

    await t.mutation(internal.personalization.applyBatch, {
      campaignId,
      rows: [{ leadId: lead!._id, researchSummary: "Specific", personalizationLine: "Specific sourced observation", basis: "combined", provenanceKey: "research:2", sourceUrl: "https://example.com/source", sourcedAt: 1_800_000_000_300 }],
    });
    const stored = await t.run(async (ctx) => await ctx.db.get(lead!._id));
    expect(stored?.personalizationBasis).toBe("combined");
    expect(stored?.personalizationSourceUrl).toBe("https://example.com/source");
  });

  it("keeps qualification and deployability separate from optional personalization", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "optional-personalization");
    const candidate = await seedCandidate(t, campaignId);
    const lead = await qualifyAndVerify(t, campaignId, candidate!._id);
    expect(lead).toMatchObject({ qualificationStatus: "qualified_cui_unknown", dataDeployable: true, routingState: "deployable" });

    await t.mutation(internal.personalization.applyBatch, {
      campaignId,
      rows: [{
        leadId: lead!._id,
        researchSummary: "Public company evidence",
        personalizationLine: "The company site documents precision manufacturing support for defense programs.",
        basis: "prospect_specific",
        provenanceKey: "research:company-site",
        sourceUrl: "https://example.com/capabilities",
        sourcedAt: 1_800_000_000_100,
      }],
    });
    const stored = await t.run(async (ctx) => await ctx.db.get(lead!._id));
    expect(stored).toMatchObject({ qualificationStatus: "qualified_cui_unknown", dataDeployable: true, routingState: "deployable" });
  });

  it("does not make a missing first name or absent personalization a hard lead gate", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "optional-copy-fields");
    const candidate = await seedCandidate(t, campaignId);
    await t.run(async (ctx) => await ctx.db.patch(candidate!._id, { firstName: undefined }));
    const lead = await qualifyAndVerify(t, campaignId, candidate!._id, "optional-copy-fields-verification");
    expect(lead?.firstName).toBeUndefined();
    expect(lead?.personalizationLine).toBeUndefined();
    expect(lead).toMatchObject({ qualificationStatus: "qualified_cui_unknown", dataDeployable: true, routingState: "deployable" });
  });

  it("rejects cross-campaign references in sanitized audit events", async () => {
    const t = testDb();
    const campaignA = await seedCampaign(t, "event-a");
    const campaignB = await seedCampaign(t, "event-b");
    const candidate = await seedCandidate(t, campaignA);
    await expect(t.mutation(internal.events.record, {
      campaignId: campaignB, eventType: "qualification_applied", candidateId: candidate!._id,
      reasonCode: "qualified", count: 1,
    })).rejects.toThrow("candidate does not belong to campaign");
  });
});
