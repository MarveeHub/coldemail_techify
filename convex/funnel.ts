import { internalMutation, internalQuery } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { v } from "convex/values";
import { funnelStage } from "./model";
import { insertAuditEvent } from "./lib/audit";
import {
  assertCurrency,
  assertNonNegativeInteger,
  assertReasonCode,
  assertTimestamp,
  normalizedText,
} from "./lib/validation";

const allowedNext = {
  gap_scan_booked: ["gap_scan_completed"],
  gap_scan_completed: ["proposal_sent"],
  proposal_sent: ["won", "lost"],
  won: [],
  lost: [],
} as const;

async function ensureFunnelStats(ctx: MutationCtx, campaignId: Id<"campaigns">) {
  const existing = await ctx.db.query("campaignFunnelStats")
    .withIndex("by_campaign", (q) => q.eq("campaignId", campaignId)).unique();
  if (existing) return existing;
  const id = await ctx.db.insert("campaignFunnelStats", {
    campaignId, gapScansBooked: 0, gapScansCompleted: 0, proposalsSent: 0,
    won: 0, lost: 0, wonValueMinor: 0, updatedAt: Date.now(),
  });
  const created = await ctx.db.get(id);
  if (!created) throw new Error("campaign funnel stats creation failed");
  return created;
}

export const record = internalMutation({
  args: {
    campaignId: v.id("campaigns"), leadId: v.id("leads"), eventKey: v.string(),
    stage: funnelStage, occurredAt: v.number(), valueMinor: v.optional(v.number()),
    currency: v.optional(v.string()), sourceKey: v.string(), operatorIdentity: v.string(),
    reasonCode: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const campaign = await ctx.db.get(args.campaignId);
    if (!campaign) throw new Error("campaign not found");
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
    const eventKey = normalizedText(args.eventKey, "eventKey", 300);
    const sourceKey = normalizedText(args.sourceKey, "sourceKey", 300);
    const operatorIdentity = normalizedText(args.operatorIdentity, "operatorIdentity", 200);
    const reasonCode = args.reasonCode === undefined ? undefined : assertReasonCode(args.reasonCode);
    assertTimestamp(args.occurredAt, "occurredAt");
    if (args.valueMinor !== undefined) assertNonNegativeInteger(args.valueMinor, "valueMinor");
    const currency = args.currency === undefined ? undefined : assertCurrency(args.currency);
    if ((args.valueMinor === undefined) !== (currency === undefined)) throw new Error("valueMinor and currency must be supplied together");
    if (args.stage !== "won" && args.valueMinor !== undefined) throw new Error("revenue value is only valid for won outcomes");

    const existing = await ctx.db.query("funnelEvents").withIndex("by_campaign_event_key", (q) =>
      q.eq("campaignId", args.campaignId).eq("eventKey", eventKey)).unique();
    if (existing) {
      const same = existing.leadId === args.leadId && existing.stage === args.stage &&
        existing.occurredAt === args.occurredAt && existing.valueMinor === args.valueMinor &&
        existing.currency === currency && existing.sourceKey === sourceKey &&
        existing.operatorIdentity === operatorIdentity && existing.reasonCode === reasonCode;
      if (!same) throw new Error("funnel eventKey collision");
      return existing._id;
    }
    const duplicateStage = await ctx.db.query("funnelEvents").withIndex("by_lead_stage", (q) =>
      q.eq("leadId", args.leadId).eq("stage", args.stage)).unique();
    if (duplicateStage) throw new Error("funnel stage already recorded for lead");
    const current = await ctx.db.query("leadOutcomes").withIndex("by_lead", (q) => q.eq("leadId", args.leadId)).unique();
    if (current === null) {
      if (args.stage !== "gap_scan_booked") throw new Error("funnel must begin with gap_scan_booked");
    } else {
      const allowed = allowedNext[current.stage] as readonly string[];
      if (!allowed.includes(args.stage)) throw new Error("invalid funnel stage transition");
      if (args.occurredAt < current.occurredAt) throw new Error("funnel event cannot predate current outcome");
    }

    const funnelEventId = await ctx.db.insert("funnelEvents", {
      campaignId: args.campaignId, leadId: args.leadId, eventKey, stage: args.stage,
      occurredAt: args.occurredAt, valueMinor: args.valueMinor, currency,
      sourceKey, operatorIdentity, reasonCode, createdAt: Date.now(),
    });
    if (current === null) {
      await ctx.db.insert("leadOutcomes", {
        campaignId: args.campaignId, leadId: args.leadId, stage: args.stage,
        occurredAt: args.occurredAt, funnelEventId, valueMinor: args.valueMinor,
        currency, updatedAt: Date.now(),
      });
    } else {
      await ctx.db.patch(current._id, {
        stage: args.stage, occurredAt: args.occurredAt, funnelEventId,
        valueMinor: args.valueMinor, currency, updatedAt: Date.now(),
      });
    }
    const stats = await ensureFunnelStats(ctx, args.campaignId);
    const patch: Record<string, number | string | undefined> = { updatedAt: Date.now() };
    if (args.stage === "gap_scan_booked") patch.gapScansBooked = stats.gapScansBooked + 1;
    if (args.stage === "gap_scan_completed") patch.gapScansCompleted = stats.gapScansCompleted + 1;
    if (args.stage === "proposal_sent") patch.proposalsSent = stats.proposalsSent + 1;
    if (args.stage === "won") {
      patch.won = stats.won + 1;
      patch.wonValueMinor = stats.wonValueMinor + (args.valueMinor ?? 0);
      if (currency !== undefined) {
        if (stats.currency !== undefined && stats.currency !== currency) throw new Error("campaign funnel currency conflict");
        patch.currency = currency;
      }
    }
    if (args.stage === "lost") patch.lost = stats.lost + 1;
    await ctx.db.patch(stats._id, patch);
    await insertAuditEvent(ctx, {
      campaignId: args.campaignId, leadId: args.leadId, funnelEventId,
      eventType: "funnel_event_recorded", source: "convex", operatorIdentity,
      reasonCode, previousState: current?.stage, resultingState: args.stage,
    });
    return funnelEventId;
  },
});

export const campaignSummary = internalQuery({
  args: { campaignId: v.id("campaigns") },
  handler: async (ctx, args) => {
    if (!await ctx.db.get(args.campaignId)) throw new Error("campaign not found");
    return await ctx.db.query("campaignFunnelStats").withIndex("by_campaign", (q) =>
      q.eq("campaignId", args.campaignId)).unique();
  },
});
