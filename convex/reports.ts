import { internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { assertMetricDate } from "./lib/validation";
import { readCampaignReadiness } from "./lib/readiness";

export const campaignReadiness = internalQuery({
  args: { campaignId: v.id("campaigns") },
  handler: async (ctx, args) => {
    const campaign = await ctx.db.get(args.campaignId);
    if (!campaign) throw new Error("campaign not found");
    const now = Date.now();
    // The gates come from the shared reader so every readiness report uses the same rules.
    const [readiness, latestMetrics, funnel] = await Promise.all([
      readCampaignReadiness(ctx, args.campaignId, now),
      ctx.db.query("dailyMetrics").withIndex("by_campaign_snapshot_at", (q) => q.eq("campaignId", args.campaignId)).order("desc").first(),
      ctx.db.query("campaignFunnelStats").withIndex("by_campaign", (q) => q.eq("campaignId", args.campaignId)).unique(),
    ]);
    return {
      campaign: { id: campaign._id, slug: campaign.slug, environment: campaign.environment ?? null, sequencer: campaign.sequencer, status: campaign.status },
      counts: readiness.stats === null ? null : {
        domains: readiness.domainCount, mailboxes: readiness.mailboxCount,
        candidates: readiness.stats.candidateCount, leads: readiness.stats.leadCount,
        deployable: readiness.stats.deployableLeadCount,
        messages: readiness.stats.messageCount, replies: readiness.stats.replyCount,
        positiveReplies: readiness.stats.positiveReplyCount,
      },
      gates: readiness.gates,
      // Carried so a refusal can say which provisioning state, or which failing DNS records, it saw.
      infrastructureSource: readiness.infrastructureSource,
      infrastructureOrder: readiness.infrastructureOrder,
      domainAuthentication: readiness.domainAuthentication,
      verification: readiness.verification,
      latestMetrics: latestMetrics === null ? null : { metricDate: latestMetrics.metricDate, snapshotAt: latestMetrics.snapshotAt },
      funnel: funnel === null ? { gapScansBooked: 0, gapScansCompleted: 0, proposalsSent: 0, won: 0, lost: 0, wonValueMinor: 0, currency: null } : {
        gapScansBooked: funnel.gapScansBooked, gapScansCompleted: funnel.gapScansCompleted,
        proposalsSent: funnel.proposalsSent, won: funnel.won, lost: funnel.lost,
        wonValueMinor: funnel.wonValueMinor, currency: funnel.currency ?? null,
      },
    };
  },
});

export const campaignPerformance = internalQuery({
  args: { campaignId: v.id("campaigns"), startDate: v.string(), endDate: v.string() },
  handler: async (ctx, args) => {
    if (!await ctx.db.get(args.campaignId)) throw new Error("campaign not found");
    const startDate = assertMetricDate(args.startDate);
    const endDate = assertMetricDate(args.endDate);
    if (startDate > endDate) throw new Error("startDate must not exceed endDate");
    const rows = await ctx.db.query("dailyMetrics").withIndex("by_campaign_date", (q) => q.eq("campaignId", args.campaignId).gte("metricDate", startDate).lte("metricDate", endDate)).take(367);
    if (rows.length > 366) throw new Error("performance range exceeds 366 daily snapshots");
    const totals = rows.reduce((sum, row) => ({
      sent: sum.sent + row.sent, delivered: sum.delivered + row.delivered,
      bounced: sum.bounced + row.bounced, replied: sum.replied + row.replied,
      positiveReplies: sum.positiveReplies + row.positiveReplies, optOuts: sum.optOuts + row.optOuts,
    }), { sent: 0, delivered: 0, bounced: 0, replied: 0, positiveReplies: 0, optOuts: 0 });
    return { startDate, endDate, totals, days: rows };
  },
});
