import { v } from "convex/values";

export const provider = v.union(
  v.literal("apify"),
  v.literal("inbox-insiders"),
  v.literal("instantly"),
  v.literal("convex"),
);

/**
 * The Inbox Insiders order lifecycle, in the provider's own words.
 *
 * Taken from their public API contract rather than invented here: `GET /instant-orders/{runId}`
 * reports exactly these. `completed` is the only one this product treats as provisioned;
 * `completed_with_warnings` is deliberately separate so it reaches a person instead of
 * quietly passing a launch check.
 */
export const infrastructureOrderStatus = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("completed"),
  v.literal("completed_with_warnings"),
  v.literal("failed"),
  v.literal("cancelled"),
);

/**
 * Where a campaign's sending domains and inboxes came from. `inbox-insiders` is vouched for by
 * its completed order; `existing-mailboxes`, the client's own inboxes, by Instantly's DNS check.
 */
export const infrastructureSource = v.union(
  v.literal("inbox-insiders"),
  v.literal("existing-mailboxes"),
);

export const campaignStatus = v.union(
  v.literal("pending"),
  v.literal("in_progress"),
  v.literal("complete"),
);

export const environment = v.union(
  v.literal("development"),
  v.literal("staging"),
  v.literal("production"),
);

export const pipelineRunStatus = v.union(
  v.literal("running"),
  v.literal("complete"),
  v.literal("failed"),
);

export const providerRunStatus = v.union(
  v.literal("prepared"),
  v.literal("attempted"),
  v.literal("complete"),
  v.literal("failed"),
  v.literal("needs_review"),
);

export const invalidEmailRecoveryState = v.union(
  v.literal("required"),
  v.literal("claimed"),
  v.literal("exhausted"),
  v.literal("recovered"),
);

export const instantlyUploadState = v.union(
  v.literal("prepared"),
  v.literal("attempted"),
  v.literal("uploaded"),
  v.literal("needs_review"),
);

export const instantlyUploadReviewReason = v.union(
  v.literal("eligibility_changed_before_attempt"),
  v.literal("provider_outcome_ambiguous"),
  v.literal("provider_rejected"),
  v.literal("remote_identity_mismatch"),
  v.literal("duplicate_conflict"),
  v.literal("malformed_provider_response"),
  v.literal("manual_review_required"),
);

export const employmentValidationStatus = v.union(
  v.literal("pending"),
  v.literal("confirmed"),
  v.literal("mismatch"),
  v.literal("unresolved"),
  v.literal("error"),
  // Imported without a LinkedIn link, so the job check could not run. The source's own
  // company stands in, and the lead is reported as "job not confirmed".
  v.literal("not_checked"),
);

/** Where a candidate entered the campaign: an Apify search or a file the client imported. */
export const candidateSource = v.union(v.literal("apify"), v.literal("import"));

export const routingState = v.union(
  v.literal("needs_profile_enrichment"),
  v.literal("employment_validation_pending"),
  v.literal("employment_review"),
  v.literal("needs_contact_enrichment"),
  v.literal("needs_email_enrichment"),
  v.literal("email_verification_pending"),
  v.literal("current_company_requalification_required"),
  v.literal("provider_retry_pending"),
  v.literal("manual_review"),
  v.literal("suppressed"),
  v.literal("rejected"),
  v.literal("qualified_non_deployable"),
  v.literal("deployable"),
);

export const approvedCompanyDomain = v.object({
  domain: v.string(),
  evidenceKey: v.string(),
  validatedAt: v.number(),
});

export const funnelStage = v.union(
  v.literal("gap_scan_booked"),
  v.literal("gap_scan_completed"),
  v.literal("proposal_sent"),
  v.literal("won"),
  v.literal("lost"),
);

export const qualificationStatus = v.union(
  v.literal("pending"),
  v.literal("qualified"),
  v.literal("qualified_cui_unknown"),
  v.literal("insufficient_evidence"),
  v.literal("disqualified"),
  v.literal("do_not_contact"),
);

export const cuiStatus = v.union(
  v.literal("confirmed"),
  v.literal("strong_indicator"),
  v.literal("unknown"),
  v.literal("confirmed_no"),
);

export const verificationStatus = v.union(
  v.literal("safe"),
  v.literal("risky"),
  v.literal("invalid"),
  v.literal("unknown"),
);

export const suppressionReason = v.union(
  v.literal("unsubscribe"),
  v.literal("manual"),
  v.literal("legal"),
  v.literal("policy"),
);

export const suppressionSource = v.union(
  v.literal("reply"),
  v.literal("operator"),
  v.literal("qualification"),
  v.literal("policy"),
);

export const suppressionEntry = v.object({
  reason: suppressionReason,
  source: suppressionSource,
  sourceKey: v.string(),
  createdAt: v.number(),
});

export const personalizationBasis = v.union(
  v.literal("category"),
  v.literal("prospect_specific"),
  v.literal("combined"),
);

export const messageEvent = v.union(
  v.literal("sent"),
  v.literal("delivered"),
  v.literal("bounced"),
  v.literal("failed"),
);

export const replyClassification = v.union(
  v.literal("positive"),
  v.literal("neutral"),
  v.literal("negative"),
  v.literal("unsubscribe"),
  v.literal("out_of_office"),
  v.literal("unknown"),
);

export const metricBasis = v.union(
  v.literal("provider_snapshot"),
  v.literal("canonical_events"),
);

/**
 * Where a bounded sourcing batch has got to. The order is the pipeline order, and a batch
 * only ever moves forward, so a reattaching process can tell what is already done.
 */
export const sourcingBatchStage = v.union(
  v.literal("sourcing"),
  v.literal("normalizing"),
  v.literal("qualifying"),
  v.literal("employment_validation"),
  v.literal("email_enrichment"),
  v.literal("email_verification"),
  v.literal("persisting"),
  v.literal("complete"),
);
export type SourcingBatchStage =
  | "sourcing" | "normalizing" | "qualifying" | "employment_validation"
  | "email_enrichment" | "email_verification" | "persisting" | "complete";

/**
 * `in_progress` covers a batch whose Actor is still running and which a later firing must
 * reattach to. `stopped` is a clean halt, most often because the approved envelope has no
 * room left for the next call; it is never a partial overrun.
 */
export const sourcingBatchStatus = v.union(
  v.literal("in_progress"),
  v.literal("complete"),
  v.literal("stopped"),
  v.literal("failed"),
);
export type SourcingBatchStatus = "in_progress" | "complete" | "stopped" | "failed";

export const auditEventType = v.union(
  v.literal("campaign_upserted"),
  v.literal("domain_upserted"),
  v.literal("mailbox_upserted"),
  v.literal("infrastructure_order_observed"),
  v.literal("provider_run_started"),
  v.literal("provider_run_completed"),
  v.literal("provider_run_cost_reconciled"),
  v.literal("provider_run_failed"),
  v.literal("candidates_imported"),
  v.literal("qualification_applied"),
  v.literal("suppression_applied"),
  v.literal("verification_ingested"),
  v.literal("personalization_applied"),
  v.literal("messages_ingested"),
  v.literal("replies_ingested"),
  v.literal("metrics_snapshot_ingested"),
  v.literal("validation_applied"),
  v.literal("routing_applied"),
  v.literal("funnel_event_recorded"),
  v.literal("instantly_lead_upload_state_changed"),
  v.literal("sourcing_envelope_recorded"),
  v.literal("sourcing_batch_state_changed"),
);

export type QualificationStatus =
  | "pending"
  | "qualified"
  | "qualified_cui_unknown"
  | "insufficient_evidence"
  | "disqualified"
  | "do_not_contact";

export type VerificationStatus = "safe" | "risky" | "invalid" | "unknown";
export type Environment = "development" | "staging" | "production";
export type SuppressionReason = "unsubscribe" | "manual" | "legal" | "policy";
export type SuppressionSource = "reply" | "operator" | "qualification" | "policy";
export type SuppressionEntry = {
  reason: SuppressionReason;
  source: SuppressionSource;
  sourceKey: string;
  createdAt: number;
};

export type DeployabilityInput = {
  qualificationStatus: QualificationStatus;
  verificationStatus: VerificationStatus;
  suppressed: boolean;
};

export function isDeployable(lead: DeployabilityInput): boolean {
  return (
    (lead.qualificationStatus === "qualified" ||
      lead.qualificationStatus === "qualified_cui_unknown") &&
    lead.verificationStatus === "safe" &&
    !lead.suppressed
  );
}

export type OperationalDeployabilityInput = DeployabilityInput & {
  employmentValidationStatus?: "pending" | "confirmed" | "mismatch" | "unresolved" | "error" | "not_checked";
  currentCompanyRequalificationRequired?: boolean;
  approvedCompanyDomains?: Array<{ domain: string }>;
  normalizedEmail?: string;
  verificationExpiresAt?: number;
};

/** Confirmed by the job check, or, without a LinkedIn link, the company the source named. */
export function hasCurrentCompany(status: OperationalDeployabilityInput["employmentValidationStatus"]): boolean {
  return status === "confirmed" || status === "not_checked";
}

export function isOperationallyDeployable(lead: OperationalDeployabilityInput, now = Date.now()): boolean {
  const emailDomain = lead.normalizedEmail?.split("@")[1];
  return isDeployable(lead) && hasCurrentCompany(lead.employmentValidationStatus) &&
    lead.currentCompanyRequalificationRequired === false &&
    emailDomain !== undefined && (lead.approvedCompanyDomains ?? []).some((entry) => entry.domain === emailDomain) &&
    lead.verificationExpiresAt !== undefined && lead.verificationExpiresAt > now;
}

export function suppressionKey(entry: SuppressionEntry): string {
  return `${entry.reason}\u0000${entry.source}\u0000${entry.sourceKey}`;
}

export function mergeSuppressions(
  current: SuppressionEntry[],
  incoming: SuppressionEntry[],
): SuppressionEntry[] {
  const merged = new Map(current.map((entry) => [suppressionKey(entry), entry]));
  for (const entry of incoming) {
    const key = suppressionKey(entry);
    if (!merged.has(key)) merged.set(key, entry);
  }
  if (merged.size > 32) throw new Error("suppression ledger cannot exceed 32 entries");
  return [...merged.values()].sort((left, right) => left.createdAt - right.createdAt);
}

export function assertSuppressionInvariant(
  suppressed: boolean,
  suppressions: SuppressionEntry[],
): void {
  if (suppressed !== (suppressions.length > 0)) {
    throw new Error("suppressed must equal whether suppression ledger is non-empty");
  }
}
