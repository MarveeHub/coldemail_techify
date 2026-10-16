import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { campaignStatus, environment } from "./model";
import { insertAuditEvent } from "./lib/audit";
import { ensureCampaignStats } from "./lib/stats";
import { assertPositiveInteger } from "./lib/validation";

export const upsert = internalMutation({
  args: { slug: v.string(), environment, status: campaignStatus, verificationFreshnessDays: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const slug = args.slug.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("invalid campaign slug");
    const existing = await ctx.db.query("campaigns").withIndex("by_environment_slug", (q) => q.eq("environment", args.environment).eq("slug", slug)).unique();
    const verificationFreshnessDays = args.verificationFreshnessDays ?? existing?.verificationFreshnessDays ?? 30;
    assertPositiveInteger(verificationFreshnessDays, "verificationFreshnessDays");
    if (verificationFreshnessDays > 365) throw new Error("verificationFreshnessDays cannot exceed 365");
    const now = Date.now();
    let campaignId;
    if (existing) {
      await ctx.db.patch(existing._id, { status: args.status, verificationFreshnessDays, updatedAt: now });
      campaignId = existing._id;
    } else {
      campaignId = await ctx.db.insert("campaigns", {
        slug, environment: args.environment, sequencer: "instantly", status: args.status,
        verificationFreshnessDays, createdAt: now, updatedAt: now,
      });
    }
    await ensureCampaignStats(ctx, campaignId);
    await insertAuditEvent(ctx, { campaignId, eventType: "campaign_upserted", source: "convex" });
    return campaignId;
  },
});
