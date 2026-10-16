import { describe, expect, it } from "vitest";
import { internal } from "../../convex/_generated/api";
import { seedCampaign, seedCandidate, testDb } from "./helpers";

describe("candidate imports and suppression", () => {
  it("preserves qualification and suppression on idempotent re-import", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    const candidate = await seedCandidate(t, campaignId);
    await t.mutation(internal.leads.applyQualification, {
      campaignId,
      updates: [{
        candidateId: candidate!._id,
        status: "do_not_contact",
        reason: "operator request",
        suppression: { reason: "manual", sourceKey: "ticket-123", createdAt: 1_800_000_000_000 },
      }],
    });

    await seedCandidate(t, campaignId);
    const stored = await t.run(async (ctx) => await ctx.db.get(candidate!._id));
    const stats = await t.run(async (ctx) => await ctx.db.query("campaignStats").withIndex("by_campaign", (q) => q.eq("campaignId", campaignId)).unique());

    expect(stored?.qualificationStatus).toBe("do_not_contact");
    expect(stored?.suppressions).toMatchObject([{ reason: "manual", source: "qualification", sourceKey: "ticket-123" }]);
    expect(stored?.suppressed).toBe(true);
    expect(stats?.candidateCount).toBe(1);
  });

  it("rejects ambiguous normalized ranges and unproven do-not-contact states", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    const candidate = await seedCandidate(t, campaignId);
    await expect(t.mutation(internal.leads.applyQualification, {
      campaignId,
      updates: [{ candidateId: candidate!._id, status: "do_not_contact" }],
    })).rejects.toThrow("requires suppression provenance");
    await expect(t.mutation(internal.leads.importCandidates, {
      campaignId,
      candidates: [{
        sourceKey: "bad", sourceId: "bad", apifyRunId: "run", apifyDatasetId: "data",
        companyEmployeeCountRaw: "maybe dozens", companyEmployeeCountMin: 50,
        companyEmployeeCountMax: 10, sourceArtifactRef: "bad.json",
      }],
    })).rejects.toThrow("min exceeds max");
  });

  it("rejects a re-import that changes a mapped candidate's canonical email", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    const candidate = await seedCandidate(t, campaignId);
    await t.run(async (ctx) => {
      const leadId = await ctx.db.insert("leads", {
        campaignId, normalizedEmail: "one@example.com", qualificationStatus: "qualified",
        verificationStatus: "safe", verifiedAt: 1_800_000_000_000, suppressed: false,
        suppressions: [], createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000,
      });
      await ctx.db.insert("leadProvenance", {
        campaignId, leadId, candidateId: candidate!._id, source: "apify",
        sourceId: candidate!.sourceId, createdAt: 1_800_000_000_000,
      });
    });
    await expect(t.mutation(internal.leads.importCandidates, {
      campaignId,
      candidates: [{
        sourceKey: "source-one", sourceId: "source-id-one", apifyRunId: "new-run",
        apifyDatasetId: "new-data", email: "changed@example.com", sourceArtifactRef: "artifacts/new.json",
      }],
    })).rejects.toThrow("cannot change the email");
  });

  it("keeps first-seen Apify provenance immutable across repeated later imports", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    const candidate = await seedCandidate(t, campaignId);
    const later = {
      sourceKey: candidate!.sourceKey,
      sourceId: candidate!.sourceId,
      apifyRunId: "later-run",
      apifyDatasetId: "later-dataset",
      firstName: "Updated",
      sourceArtifactRef: "artifacts/later.json",
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await t.mutation(internal.leads.importCandidates, { campaignId, candidates: [later] });
    }

    const stored = await t.run(async (ctx) => await ctx.db.get(candidate!._id));
    expect(stored).toMatchObject({
      firstName: "Updated",
      apifyRunId: "apify-run",
      apifyDatasetId: "apify-dataset",
      sourceArtifactRef: "private-test://one.json",
    });
  });
});
