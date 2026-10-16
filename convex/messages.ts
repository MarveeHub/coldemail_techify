import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { messageEvent } from "./model";
import { insertAuditEvent } from "./lib/audit";
import { adjustCampaignStats } from "./lib/stats";
import { assertBatchSize, assertNonNegativeInteger, assertTimestamp, normalizedText, optionalText } from "./lib/validation";

export const upsertOutboundBatch = internalMutation({
  args: {
    campaignId: v.id("campaigns"),
    rows: v.array(v.object({
      leadId: v.id("leads"), mailboxId: v.optional(v.id("mailboxes")), providerRunId: v.id("providerRuns"), messageKey: v.string(),
      providerMessageId: v.optional(v.string()), providerThreadId: v.optional(v.string()),
      providerStatusRaw: v.optional(v.string()), sequenceStep: v.number(), variantId: v.string(),
      event: messageEvent, observedAt: v.number(),
    })),
  },
  handler: async (ctx, args) => {
    assertBatchSize(args.rows, "message");
    let inserted = 0;
    let updated = 0;
    const run = await ctx.db.get(args.rows[0]?.providerRunId);
    for (const row of args.rows) {
      const rowRun = run?._id === row.providerRunId ? run : await ctx.db.get(row.providerRunId);
      if (!rowRun || rowRun.campaignId !== args.campaignId || rowRun.provider !== "instantly") throw new Error("message provider run must be Instantly and belong to campaign");
      const lead = await ctx.db.get(row.leadId);
      if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
      if (row.mailboxId !== undefined) {
        const mailbox = await ctx.db.get(row.mailboxId);
        if (!mailbox || mailbox.campaignId !== args.campaignId) throw new Error("mailbox does not belong to campaign");
      }
      assertNonNegativeInteger(row.sequenceStep, "sequenceStep");
      assertTimestamp(row.observedAt, "observedAt");
      const messageKey = normalizedText(row.messageKey, "messageKey", 300);
      const providerMessageId = optionalText(row.providerMessageId, "providerMessageId", 300);
      const providerThreadId = optionalText(row.providerThreadId, "providerThreadId", 300);
      const variantId = normalizedText(row.variantId, "variantId", 100);
      if (providerMessageId !== undefined) {
        const collision = await ctx.db.query("messages").withIndex("by_campaign_provider_message_id", (q) => q.eq("campaignId", args.campaignId).eq("provider", "instantly").eq("providerMessageId", providerMessageId)).unique();
        if (collision && collision.messageKey !== messageKey) throw new Error("providerMessageId collision");
      }
      const existing = await ctx.db.query("messages").withIndex("by_campaign_message_key", (q) => q.eq("campaignId", args.campaignId).eq("messageKey", messageKey)).unique();
      const eventPatch = {
        ...(row.event === "sent" ? { sentAt: row.observedAt } : {}),
        ...(row.event === "delivered" ? { deliveredAt: row.observedAt } : {}),
        ...(row.event === "bounced" ? { bouncedAt: row.observedAt } : {}),
        ...(row.event === "failed" ? { failedAt: row.observedAt } : {}),
      };
      if (existing) {
        if (existing.leadId !== row.leadId || existing.sequenceStep !== row.sequenceStep || existing.variantId !== variantId || existing.providerRunId !== row.providerRunId) throw new Error("messageKey collision");
        if (providerMessageId !== undefined && existing.providerMessageId !== undefined && existing.providerMessageId !== providerMessageId) throw new Error("message provider identity conflict");
        const timestampField = `${row.event}At` as "sentAt" | "deliveredAt" | "bouncedAt" | "failedAt";
        const prior = existing[timestampField];
        await ctx.db.patch(existing._id, {
          mailboxId: row.mailboxId ?? existing.mailboxId,
          providerMessageId: providerMessageId ?? existing.providerMessageId,
          providerThreadId: providerThreadId ?? existing.providerThreadId,
          providerStatusRaw: optionalText(row.providerStatusRaw, "providerStatusRaw", 200) ?? existing.providerStatusRaw,
          [timestampField]: prior === undefined ? row.observedAt : Math.min(prior, row.observedAt),
          firstObservedAt: Math.min(existing.firstObservedAt, row.observedAt),
          lastObservedAt: Math.max(existing.lastObservedAt, row.observedAt),
          updatedAt: Date.now(),
        });
        updated += 1;
      } else {
        await ctx.db.insert("messages", {
          campaignId: args.campaignId, leadId: row.leadId, mailboxId: row.mailboxId, providerRunId: row.providerRunId,
          provider: "instantly", messageKey, providerMessageId, providerThreadId,
          providerStatusRaw: optionalText(row.providerStatusRaw, "providerStatusRaw", 200),
          sequenceStep: row.sequenceStep, variantId, firstObservedAt: row.observedAt,
          lastObservedAt: row.observedAt, ...eventPatch, createdAt: Date.now(), updatedAt: Date.now(),
        });
        inserted += 1;
      }
    }
    await adjustCampaignStats(ctx, args.campaignId, { messageCount: inserted });
    await insertAuditEvent(ctx, { campaignId: args.campaignId, eventType: "messages_ingested", source: "instantly", count: args.rows.length });
    return { inserted, updated };
  },
});
