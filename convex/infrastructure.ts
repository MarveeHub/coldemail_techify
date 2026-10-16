import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { infrastructureOrderStatus } from "./model";
import {
  recordInfrastructureOrderRow,
  upsertDomainRow,
  upsertMailboxRow,
} from "./lib/infrastructure";

/**
 * The internal entry points for recording a campaign's observed sending infrastructure.
 *
 * The writes themselves live in `lib/infrastructure.ts`, because the campaign build reaches
 * the same three writes through the service-token mutation in `pipeline.ts`. Two copies would
 * be two definitions of the state a launch review reads.
 *
 * Every field is something a provider reported. There is deliberately no way here to assert
 * that a domain's SPF, DKIM or DMARC is configured: nothing in this product can observe that,
 * and a field only a person can fill in is a field that will eventually be filled in wrongly.
 */

export const upsertDomain = internalMutation({
  args: {
    campaignId: v.id("campaigns"), domain: v.string(), registrar: v.optional(v.string()),
    orderId: v.optional(v.string()), providerStatusRaw: v.optional(v.string()),
    purchasedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => upsertDomainRow(ctx, args),
});

export const upsertMailbox = internalMutation({
  args: {
    campaignId: v.id("campaigns"), domainId: v.optional(v.id("domains")), email: v.string(),
    displayName: v.optional(v.string()), providerStatusRaw: v.optional(v.string()),
    warmupEnabled: v.boolean(), warmupScore: v.optional(v.number()), warmupStartedAt: v.optional(v.number()),
    connectionHealthy: v.optional(v.boolean()), setupPending: v.optional(v.boolean()),
    source: v.optional(v.literal("instantly_v2_api")), observedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => upsertMailboxRow(ctx, args),
});

export const recordInfrastructureOrder = internalMutation({
  args: {
    campaignId: v.id("campaigns"), orderId: v.string(), runId: v.string(),
    status: infrastructureOrderStatus,
    currentStep: v.optional(v.string()), errorMessage: v.optional(v.string()),
    observedAt: v.number(),
  },
  handler: async (ctx, args) => recordInfrastructureOrderRow(ctx, args),
});
