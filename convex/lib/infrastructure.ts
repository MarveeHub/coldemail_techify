import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { insertAuditEvent } from "./audit";
import {
  assertNonNegativeNumber,
  assertTimestamp,
  normalizedDomain,
  normalizedEmail,
  normalizedText,
  optionalText,
} from "./validation";

/**
 * Writing down what the infrastructure providers currently report.
 *
 * The same three writes are reached two ways: through the internal mutations, and through the
 * service-token mutation the campaign build calls. They live here so there is one definition
 * of what a recorded observation looks like. Two implementations would be two definitions of
 * the state a launch review reads, and the one that drifted would be the one that let a
 * campaign through.
 *
 * Nothing here judges anything. It records a provider's own words, with the source and the
 * moment they were read, and leaves every decision to the readiness gates.
 */

export const AUTHENTICATION_RECORDS = ["mx", "spf", "dkim", "dmarc"] as const;

/** Instantly's reading of one domain's DNS records, in its own terms. */
export type DomainAuthentication = {
  mx: boolean; spf: boolean; dkim: boolean; dmarc: boolean;
  indeterminate: string[];
};

export type InfrastructureOrderStatus =
  | "queued" | "running" | "completed" | "completed_with_warnings" | "failed" | "cancelled";

export async function recordInfrastructureOrderRow(ctx: MutationCtx, input: {
  campaignId: Id<"campaigns">;
  orderId: string;
  runId: string;
  status: InfrastructureOrderStatus;
  currentStep?: string;
  errorMessage?: string;
  observedAt: number;
}): Promise<Id<"infrastructureOrders">> {
  if (!await ctx.db.get(input.campaignId)) throw new Error("campaign not found");
  assertTimestamp(input.observedAt, "observedAt");
  const value = {
    campaignId: input.campaignId,
    provider: "inbox-insiders" as const,
    orderId: normalizedText(input.orderId, "orderId", 200),
    runId: normalizedText(input.runId, "runId", 200),
    status: input.status,
    currentStep: optionalText(input.currentStep, "currentStep", 200),
    errorMessage: optionalText(input.errorMessage, "errorMessage", 500),
    source: "inbox_insiders_api_v1" as const,
    observedAt: input.observedAt,
    updatedAt: Date.now(),
  };
  // Keyed on the run, so re-reading one order updates a row rather than accumulating a
  // history of the same fact under different ids.
  const existing = await ctx.db.query("infrastructureOrders")
    .withIndex("by_campaign_run", (q) => q.eq("campaignId", input.campaignId).eq("runId", value.runId))
    .unique();
  let id: Id<"infrastructureOrders">;
  if (existing) { await ctx.db.patch(existing._id, value); id = existing._id; }
  else id = await ctx.db.insert("infrastructureOrders", { ...value, createdAt: Date.now() });
  await insertAuditEvent(ctx, {
    campaignId: input.campaignId, eventType: "infrastructure_order_observed", source: "inbox-insiders",
  });
  return id;
}

export async function upsertDomainRow(ctx: MutationCtx, input: {
  campaignId: Id<"campaigns">;
  domain: string;
  registrar?: string;
  orderId?: string;
  providerStatusRaw?: string;
  purchasedAt?: number;
  /** Instantly's DNS reading for the domain, stamped with the observation it came from. */
  authentication?: DomainAuthentication;
  authenticationObservedAt?: number;
}): Promise<Id<"domains">> {
  if (!await ctx.db.get(input.campaignId)) throw new Error("campaign not found");
  const domain = normalizedDomain(input.domain);
  if (input.purchasedAt !== undefined) assertTimestamp(input.purchasedAt, "purchasedAt");
  if ((input.authentication === undefined) !== (input.authenticationObservedAt === undefined)) {
    throw new Error("a domain authentication reading needs the moment it was observed");
  }
  if (input.authenticationObservedAt !== undefined) assertTimestamp(input.authenticationObservedAt, "authenticationObservedAt");
  const indeterminate = input.authentication?.indeterminate ?? [];
  if (indeterminate.some((name) => !AUTHENTICATION_RECORDS.includes(name as never))) {
    throw new Error("authentication indeterminate names an unknown record");
  }
  const value = {
    campaignId: input.campaignId,
    domain,
    registrar: optionalText(input.registrar, "registrar", 200),
    orderId: optionalText(input.orderId, "orderId", 200),
    providerStatusRaw: optionalText(input.providerStatusRaw, "providerStatusRaw", 200),
    purchasedAt: input.purchasedAt,
    // Written as a whole every time, so a reading that no longer reports a domain clears it
    // rather than leaving an older pass behind.
    authenticationMx: input.authentication?.mx,
    authenticationSpf: input.authentication?.spf,
    authenticationDkim: input.authentication?.dkim,
    authenticationDmarc: input.authentication?.dmarc,
    authenticationIndeterminate: input.authentication === undefined ? undefined : [...new Set(indeterminate)].sort(),
    authenticationObservedAt: input.authenticationObservedAt,
    updatedAt: Date.now(),
  };
  const existing = await ctx.db.query("domains")
    .withIndex("by_campaign_domain", (q) => q.eq("campaignId", input.campaignId).eq("domain", domain))
    .unique();
  let id: Id<"domains">;
  if (existing) { await ctx.db.patch(existing._id, value); id = existing._id; }
  else id = await ctx.db.insert("domains", { ...value, createdAt: Date.now() });
  await insertAuditEvent(ctx, {
    campaignId: input.campaignId, eventType: "domain_upserted",
    source: input.authentication === undefined ? "inbox-insiders" : "instantly",
  });
  return id;
}

export async function upsertMailboxRow(ctx: MutationCtx, input: {
  campaignId: Id<"campaigns">;
  domainId?: Id<"domains">;
  email: string;
  displayName?: string;
  providerStatusRaw?: string;
  warmupEnabled: boolean;
  warmupScore?: number;
  warmupStartedAt?: number;
  connectionHealthy?: boolean;
  setupPending?: boolean;
  source?: "instantly_v2_api";
  observedAt?: number;
}): Promise<Id<"mailboxes">> {
  if (!await ctx.db.get(input.campaignId)) throw new Error("campaign not found");
  if (input.domainId !== undefined) {
    const domain = await ctx.db.get(input.domainId);
    if (!domain || domain.campaignId !== input.campaignId) throw new Error("domain does not belong to campaign");
  }
  if (input.warmupScore !== undefined) {
    assertNonNegativeNumber(input.warmupScore, "warmupScore");
    if (input.warmupScore > 100) throw new Error("warmupScore cannot exceed 100");
  }
  if (input.warmupStartedAt !== undefined) assertTimestamp(input.warmupStartedAt, "warmupStartedAt");
  if (input.observedAt !== undefined) assertTimestamp(input.observedAt, "observedAt");
  const email = normalizedEmail(input.email);
  const value = {
    campaignId: input.campaignId,
    domainId: input.domainId,
    email,
    provider: "instantly" as const,
    displayName: optionalText(input.displayName, "displayName", 200),
    providerStatusRaw: optionalText(input.providerStatusRaw, "providerStatusRaw", 200),
    warmupEnabled: input.warmupEnabled,
    warmupScore: input.warmupScore,
    warmupStartedAt: input.warmupStartedAt,
    connectionHealthy: input.connectionHealthy,
    setupPending: input.setupPending,
    source: input.source,
    observedAt: input.observedAt,
    updatedAt: Date.now(),
  };
  const existing = await ctx.db.query("mailboxes")
    .withIndex("by_campaign_email", (q) => q.eq("campaignId", input.campaignId).eq("email", email))
    .unique();
  let id: Id<"mailboxes">;
  if (existing) { await ctx.db.patch(existing._id, value); id = existing._id; }
  else id = await ctx.db.insert("mailboxes", { ...value, createdAt: Date.now() });
  await insertAuditEvent(ctx, {
    campaignId: input.campaignId, eventType: "mailbox_upserted", source: "inbox-insiders",
  });
  return id;
}
