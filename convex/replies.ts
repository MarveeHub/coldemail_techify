import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { isOperationallyDeployable, mergeSuppressions, replyClassification, type SuppressionEntry } from "./model";
import { insertAuditEvent } from "./lib/audit";
import { adjustCampaignStats } from "./lib/stats";
import { assertBatchSize, assertTimestamp, normalizedText, optionalText } from "./lib/validation";

export const upsertBatch = internalMutation({
  args: {
    campaignId: v.id("campaigns"),
    rows: v.array(v.object({
      leadId: v.id("leads"), messageId: v.optional(v.id("messages")), providerRunId: v.id("providerRuns"), replyKey: v.string(),
      providerReplyId: v.optional(v.string()), providerThreadId: v.optional(v.string()),
      providerClassificationRaw: v.optional(v.string()), classification: replyClassification,
      receivedAt: v.number(),
    })),
  },
  handler: async (ctx, args) => {
    assertBatchSize(args.rows, "reply");
    let inserted = 0;
    let updated = 0;
    let positiveDelta = 0;
    let deployableDelta = 0;
    for (const row of args.rows) {
      const run = await ctx.db.get(row.providerRunId);
      if (!run || run.campaignId !== args.campaignId || run.provider !== "instantly") throw new Error("reply provider run must be Instantly and belong to campaign");
      let lead = await ctx.db.get(row.leadId);
      if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
      if (row.messageId !== undefined) {
        const message = await ctx.db.get(row.messageId);
        if (!message || message.campaignId !== args.campaignId || message.leadId !== row.leadId) throw new Error("message does not belong to campaign and lead");
      }
      assertTimestamp(row.receivedAt, "receivedAt");
      const replyKey = normalizedText(row.replyKey, "replyKey", 300);
      const providerReplyId = optionalText(row.providerReplyId, "providerReplyId", 300);
      const providerThreadId = optionalText(row.providerThreadId, "providerThreadId", 300);
      if (providerReplyId !== undefined) {
        const collision = await ctx.db.query("replies").withIndex("by_campaign_provider_reply_id", (q) => q.eq("campaignId", args.campaignId).eq("provider", "instantly").eq("providerReplyId", providerReplyId)).unique();
        if (collision && collision.replyKey !== replyKey) throw new Error("providerReplyId collision");
      }
      const existing = await ctx.db.query("replies").withIndex("by_campaign_reply_key", (q) => q.eq("campaignId", args.campaignId).eq("replyKey", replyKey)).unique();
      let replyId;
      if (existing) {
        if (existing.leadId !== row.leadId || existing.providerRunId !== row.providerRunId || (existing.messageId !== undefined && row.messageId !== undefined && existing.messageId !== row.messageId)) throw new Error("replyKey collision");
        if (providerReplyId !== undefined && existing.providerReplyId !== undefined && existing.providerReplyId !== providerReplyId) throw new Error("reply provider identity conflict");
        positiveDelta += Number(row.classification === "positive") - Number(existing.classification === "positive");
        await ctx.db.patch(existing._id, {
          messageId: row.messageId ?? existing.messageId,
          providerReplyId: providerReplyId ?? existing.providerReplyId,
          providerThreadId: providerThreadId ?? existing.providerThreadId,
          providerClassificationRaw: optionalText(row.providerClassificationRaw, "providerClassificationRaw", 200) ?? existing.providerClassificationRaw,
          classification: row.classification,
          receivedAt: Math.min(existing.receivedAt, row.receivedAt),
          updatedAt: Date.now(),
        });
        replyId = existing._id;
        updated += 1;
      } else {
        replyId = await ctx.db.insert("replies", {
          campaignId: args.campaignId, leadId: row.leadId, messageId: row.messageId, providerRunId: row.providerRunId,
          provider: "instantly", replyKey, providerReplyId, providerThreadId,
          providerClassificationRaw: optionalText(row.providerClassificationRaw, "providerClassificationRaw", 200),
          classification: row.classification, receivedAt: row.receivedAt,
          createdAt: Date.now(), updatedAt: Date.now(),
        });
        inserted += 1;
        positiveDelta += Number(row.classification === "positive");
      }
      if (row.classification === "unsubscribe") {
        const before = lead.dataDeployable === true && isOperationallyDeployable(lead);
        const entry: SuppressionEntry = {
          reason: "unsubscribe", source: "reply", sourceKey: replyKey, createdAt: row.receivedAt,
        };
        const suppressions = mergeSuppressions(lead.suppressions as SuppressionEntry[], [entry]);
        if (suppressions.length !== lead.suppressions.length) {
          await ctx.db.patch(lead._id, { suppressions, suppressed: true, dataDeployable: false, routingState: "suppressed", updatedAt: Date.now() });
          lead = { ...lead, suppressions, suppressed: true, dataDeployable: false, routingState: "suppressed" as const };
          deployableDelta -= Number(before);
        }
      }
    }
    await adjustCampaignStats(ctx, args.campaignId, {
      replyCount: inserted, positiveReplyCount: positiveDelta, deployableLeadCount: deployableDelta,
    });
    await insertAuditEvent(ctx, { campaignId: args.campaignId, eventType: "replies_ingested", source: "instantly", count: args.rows.length });
    return { inserted, updated };
  },
});
