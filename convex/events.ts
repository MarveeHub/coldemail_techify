import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { auditEventType, provider } from "./model";
import { insertAuditEvent } from "./lib/audit";
import { assertNonNegativeInteger, assertReasonCode, normalizedText } from "./lib/validation";

export const record = internalMutation({
  args: {
    campaignId: v.id("campaigns"), eventType: auditEventType, leadId: v.optional(v.id("leads")),
    candidateId: v.optional(v.id("leadCandidates")), providerRunId: v.optional(v.id("providerRuns")),
    messageId: v.optional(v.id("messages")), replyId: v.optional(v.id("replies")), source: v.optional(provider),
    reasonCode: v.optional(v.string()), count: v.optional(v.number()),
    sequenceStep: v.optional(v.number()), variantId: v.optional(v.string()),
    funnelEventId: v.optional(v.id("funnelEvents")),
    operatorIdentity: v.optional(v.string()), previousState: v.optional(v.string()), resultingState: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!await ctx.db.get(args.campaignId)) throw new Error("campaign not found");
    const references = [
      [args.leadId, "lead"], [args.candidateId, "candidate"], [args.providerRunId, "provider run"],
      [args.messageId, "message"], [args.replyId, "reply"], [args.funnelEventId, "funnel event"],
    ] as const;
    for (const [id, label] of references) {
      if (id === undefined) continue;
      const row = await ctx.db.get(id);
      if (!row || row.campaignId !== args.campaignId) throw new Error(`${label} does not belong to campaign`);
    }
    if (args.count !== undefined) assertNonNegativeInteger(args.count, "count");
    if (args.sequenceStep !== undefined) assertNonNegativeInteger(args.sequenceStep, "sequenceStep");
    return await insertAuditEvent(ctx, {
      ...args,
      reasonCode: args.reasonCode === undefined ? undefined : assertReasonCode(args.reasonCode),
      variantId: args.variantId === undefined ? undefined : normalizedText(args.variantId, "variantId", 100),
      operatorIdentity: args.operatorIdentity === undefined ? undefined : normalizedText(args.operatorIdentity, "operatorIdentity", 200),
      previousState: args.previousState === undefined ? undefined : normalizedText(args.previousState, "previousState", 100),
      resultingState: args.resultingState === undefined ? undefined : normalizedText(args.resultingState, "resultingState", 100),
    });
  },
});
