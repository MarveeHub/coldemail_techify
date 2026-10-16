import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

export type StatsDelta = Partial<{
  candidateCount: number;
  leadCount: number;
  deployableLeadCount: number;
  messageCount: number;
  replyCount: number;
  positiveReplyCount: number;
}>;

const countFields = [
  "candidateCount",
  "leadCount",
  "deployableLeadCount",
  "messageCount",
  "replyCount",
  "positiveReplyCount",
] as const;

export async function ensureCampaignStats(ctx: MutationCtx, campaignId: Id<"campaigns">) {
  const existing = await ctx.db
    .query("campaignStats")
    .withIndex("by_campaign", (q) => q.eq("campaignId", campaignId))
    .unique();
  if (existing) return existing;
  const now = Date.now();
  const id = await ctx.db.insert("campaignStats", {
    campaignId,
    statsVersion: 1,
    candidateCount: 0,
    leadCount: 0,
    deployableLeadCount: 0,
    messageCount: 0,
    replyCount: 0,
    positiveReplyCount: 0,
    updatedAt: now,
  });
  return (await ctx.db.get(id))!;
}

export async function adjustCampaignStats(
  ctx: MutationCtx,
  campaignId: Id<"campaigns">,
  delta: StatsDelta,
): Promise<void> {
  if (Object.values(delta).every((value) => !value)) return;
  const stats = await ensureCampaignStats(ctx, campaignId);
  const patch: Record<string, number> = { updatedAt: Date.now() };
  for (const field of countFields) {
    const next = stats[field] + (delta[field] ?? 0);
    if (!Number.isSafeInteger(next) || next < 0) throw new Error(`campaignStats ${field} invariant failed`);
    patch[field] = next;
  }
  await ctx.db.patch(stats._id, patch);
}
