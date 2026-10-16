import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { personalizationBasis } from "./model";
import { insertAuditEvent } from "./lib/audit";
import { assertBatchSize, assertPublicUrl, assertTimestamp, normalizedText } from "./lib/validation";

export const applyBatch = internalMutation({
  args: {
    campaignId: v.id("campaigns"),
    rows: v.array(v.object({
      leadId: v.id("leads"), researchSummary: v.string(), personalizationLine: v.string(),
      basis: personalizationBasis, provenanceKey: v.string(), sourceUrl: v.optional(v.string()),
      sourcedAt: v.number(), providerRunId: v.optional(v.id("providerRuns")),
    })),
  },
  handler: async (ctx, args) => {
    assertBatchSize(args.rows, "personalization");
    for (const row of args.rows) {
      const lead = await ctx.db.get(row.leadId);
      if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
      if (!isFinite(row.sourcedAt)) throw new Error("invalid sourcedAt");
      assertTimestamp(row.sourcedAt, "sourcedAt");
      const provenanceKey = normalizedText(row.provenanceKey, "provenanceKey", 300);
      if (row.basis === "category") {
        if (!provenanceKey.startsWith("strategy:")) throw new Error("category personalization requires strategy provenance");
        if (row.sourceUrl !== undefined) throw new Error("category personalization must not imply prospect-specific sourcing");
      } else if (row.sourceUrl === undefined) {
        throw new Error("prospect-specific personalization requires a source URL");
      }
      if (row.providerRunId !== undefined) {
        const run = await ctx.db.get(row.providerRunId);
        const campaign = await ctx.db.get(args.campaignId);
        if (!run || !campaign || run.campaignId !== args.campaignId ||
          run.environment !== campaign.environment || run.operation !== "personalization" || run.status !== "complete") {
          throw new Error("personalization provider run must be complete and belong to the campaign environment");
        }
      }
      await ctx.db.patch(lead._id, {
        researchSummary: normalizedText(row.researchSummary, "researchSummary", 2000),
        personalizationLine: normalizedText(row.personalizationLine, "personalizationLine", 1000),
        personalizationBasis: row.basis,
        personalizationProvenanceKey: provenanceKey,
        personalizationSourceUrl: row.sourceUrl === undefined ? undefined : assertPublicUrl(row.sourceUrl),
        personalizationSourcedAt: row.sourcedAt,
        personalizationProviderRunId: row.providerRunId,
        updatedAt: Date.now(),
      });
    }
    await insertAuditEvent(ctx, { campaignId: args.campaignId, eventType: "personalization_applied", source: "convex", count: args.rows.length });
    return { updated: args.rows.length };
  },
});
