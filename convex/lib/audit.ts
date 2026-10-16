import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

export type AuditEventType =
  | "campaign_upserted"
  | "domain_upserted"
  | "mailbox_upserted"
  | "provider_run_started"
  | "provider_run_completed"
  | "provider_run_cost_reconciled"
  | "provider_run_failed"
  | "candidates_imported"
  | "qualification_applied"
  | "suppression_applied"
  | "verification_ingested"
  | "personalization_applied"
  | "messages_ingested"
  | "replies_ingested"
  | "metrics_snapshot_ingested"
  | "validation_applied"
  | "routing_applied"
  | "funnel_event_recorded"
  | "instantly_lead_upload_state_changed"
  | "sourcing_envelope_recorded"
  | "sourcing_batch_state_changed"
  | "infrastructure_order_observed";

export type AuditProvider = "apify" | "inbox-insiders" | "instantly" | "convex";

export async function insertAuditEvent(
  ctx: MutationCtx,
  event: {
    campaignId: Id<"campaigns">;
    eventType: AuditEventType;
    leadId?: Id<"leads">;
    candidateId?: Id<"leadCandidates">;
    providerRunId?: Id<"providerRuns">;
    messageId?: Id<"messages">;
    replyId?: Id<"replies">;
    source?: AuditProvider;
    reasonCode?: string;
    count?: number;
    sequenceStep?: number;
    variantId?: string;
    funnelEventId?: Id<"funnelEvents">;
    operatorIdentity?: string;
    previousState?: string;
    resultingState?: string;
  },
): Promise<Id<"leadEvents">> {
  return await ctx.db.insert("leadEvents", { ...event, createdAt: Date.now() });
}
