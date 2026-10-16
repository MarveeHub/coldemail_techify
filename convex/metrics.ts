import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { metricBasis } from "./model";
import { insertAuditEvent } from "./lib/audit";
import { assertMetricDate, assertNonNegativeInteger, assertTimestamp } from "./lib/validation";

export const upsertDailySnapshot = internalMutation({
  args: {
    campaignId: v.id("campaigns"), metricDate: v.string(), basis: metricBasis,
    providerRunId: v.optional(v.id("providerRuns")), sent: v.number(), delivered: v.number(),
    bounced: v.number(), replied: v.number(), positiveReplies: v.number(), optOuts: v.number(), snapshotAt: v.number(),
  },
  handler: async (ctx, args) => {
    if (!await ctx.db.get(args.campaignId)) throw new Error("campaign not found");
    const metricDate = assertMetricDate(args.metricDate);
    assertTimestamp(args.snapshotAt, "snapshotAt");
    for (const field of ["sent", "delivered", "bounced", "replied", "positiveReplies", "optOuts"] as const) {
      assertNonNegativeInteger(args[field], field);
    }
    if (args.positiveReplies > args.replied) throw new Error("positiveReplies cannot exceed replied");
    if (args.optOuts > args.replied) throw new Error("optOuts cannot exceed replied");
    if (args.basis === "provider_snapshot") {
      if (args.providerRunId === undefined) throw new Error("provider snapshot requires providerRunId");
      const run = await ctx.db.get(args.providerRunId);
      if (!run || run.campaignId !== args.campaignId || run.provider !== "instantly") throw new Error("metric provider run must be Instantly and belong to campaign");
      if (run.status !== "complete") throw new Error("metric provider run must be complete");
    } else if (args.providerRunId !== undefined) {
      throw new Error("canonical event metrics must not claim a provider run");
    }
    const existing = await ctx.db.query("dailyMetrics").withIndex("by_campaign_date", (q) => q.eq("campaignId", args.campaignId).eq("metricDate", metricDate)).unique();
    const value = {
      campaignId: args.campaignId, metricDate, basis: args.basis, providerRunId: args.providerRunId,
      sent: args.sent, delivered: args.delivered, bounced: args.bounced, replied: args.replied,
      positiveReplies: args.positiveReplies, optOuts: args.optOuts, snapshotAt: args.snapshotAt,
      updatedAt: Date.now(),
    };
    let metricId;
    if (existing) {
      if (args.snapshotAt < existing.snapshotAt) throw new Error("stale metric snapshot");
      if (args.snapshotAt === existing.snapshotAt) {
        const same = existing.basis === args.basis && existing.providerRunId === args.providerRunId &&
          existing.sent === args.sent && existing.delivered === args.delivered && existing.bounced === args.bounced &&
          existing.replied === args.replied && existing.positiveReplies === args.positiveReplies && existing.optOuts === args.optOuts;
        if (!same) throw new Error("conflicting metric snapshot at identical timestamp");
        return existing._id;
      }
      await ctx.db.patch(existing._id, value);
      metricId = existing._id;
    } else metricId = await ctx.db.insert("dailyMetrics", { ...value, createdAt: Date.now() });
    await insertAuditEvent(ctx, { campaignId: args.campaignId, providerRunId: args.providerRunId, eventType: "metrics_snapshot_ingested", source: args.basis === "provider_snapshot" ? "instantly" : "convex", count: 1 });
    return metricId;
  },
});
