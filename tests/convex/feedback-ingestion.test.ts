import { describe, expect, it } from "vitest";
import { internal } from "../../convex/_generated/api";
import { completeRun, qualifyAndVerify, seedCampaign, seedCandidate, testDb } from "./helpers";

describe("message, reply, and metric ingestion", () => {
  it("deduplicates lifecycle events and keeps stats correct through reply reclassification", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    const candidate = await seedCandidate(t, campaignId);
    const lead = await qualifyAndVerify(t, campaignId, candidate!._id);
    const runId = await completeRun(t, campaignId, "instantly", "sync-1");
    const baseMessage = { campaignId, rows: [{ leadId: lead!._id, providerRunId: runId, messageKey: "msg-1", providerMessageId: "provider-msg-1", providerThreadId: "thread-1", sequenceStep: 1, variantId: "A", event: "sent" as const, observedAt: 1_800_000_001_000 }] };
    await t.mutation(internal.messages.upsertOutboundBatch, baseMessage);
    await t.mutation(internal.messages.upsertOutboundBatch, baseMessage);
    await t.mutation(internal.messages.upsertOutboundBatch, { ...baseMessage, rows: [{ ...baseMessage.rows[0], event: "delivered", observedAt: 1_800_000_001_100 }] });
    const message = await t.run(async (ctx) => await ctx.db.query("messages").withIndex("by_campaign_message_key", (q) => q.eq("campaignId", campaignId).eq("messageKey", "msg-1")).unique());

    const positive = { campaignId, rows: [{ leadId: lead!._id, messageId: message!._id, providerRunId: runId, replyKey: "reply-1", providerReplyId: "provider-reply-1", providerThreadId: "thread-1", classification: "positive" as const, receivedAt: 1_800_000_002_000 }] };
    await t.mutation(internal.replies.upsertBatch, positive);
    await t.mutation(internal.replies.upsertBatch, positive);
    await t.mutation(internal.replies.upsertBatch, { ...positive, rows: [{ ...positive.rows[0], classification: "unsubscribe" }] });
    await t.mutation(internal.replies.upsertBatch, { ...positive, rows: [{ ...positive.rows[0], classification: "unsubscribe" }] });

    const stats = await t.run(async (ctx) => await ctx.db.query("campaignStats").withIndex("by_campaign", (q) => q.eq("campaignId", campaignId)).unique());
    const storedLead = await t.run(async (ctx) => await ctx.db.get(lead!._id));
    expect(stats).toMatchObject({ messageCount: 1, replyCount: 1, positiveReplyCount: 0, deployableLeadCount: 0 });
    expect(storedLead?.suppressions).toContainEqual(expect.objectContaining({ reason: "unsubscribe", source: "reply", sourceKey: "reply-1" }));
  });

  it("accepts idempotent completed-provider metric snapshots and rejects stale ones", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    const runId = await completeRun(t, campaignId, "instantly", "metrics-1");
    const snapshot = { campaignId, metricDate: "2026-08-07", basis: "provider_snapshot" as const, providerRunId: runId, sent: 100, delivered: 98, bounced: 2, replied: 5, positiveReplies: 2, optOuts: 1, snapshotAt: 1_800_000_000_000 };
    const first = await t.mutation(internal.metrics.upsertDailySnapshot, snapshot);
    const second = await t.mutation(internal.metrics.upsertDailySnapshot, snapshot);
    expect(second).toBe(first);
    await expect(t.mutation(internal.metrics.upsertDailySnapshot, { ...snapshot, snapshotAt: 1_700_000_000_000 })).rejects.toThrow("stale metric snapshot");
  });
});
