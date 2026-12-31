import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  auditEventType,
  approvedCompanyDomain,
  campaignStatus,
  cuiStatus,
  employmentValidationStatus,
  environment,
  funnelStage,
  infrastructureOrderStatus,
  infrastructureSource,
  invalidEmailRecoveryState,
  instantlyUploadState,
  metricBasis,
  personalizationBasis,
  pipelineRunStatus,
  provider,
  providerRunStatus,
  qualificationStatus,
  replyClassification,
  routingState,
  sourcingBatchStage,
  sourcingBatchStatus,
  suppressionEntry,
  verificationStatus,
  candidateSource,
} from "./model";

export default defineSchema({
  campaigns: defineTable({
    slug: v.string(), environment, sequencer: v.literal("instantly"), status: campaignStatus,
    verificationFreshnessDays: v.optional(v.number()),
    instantlyCampaignId: v.optional(v.string()), instantlyCampaignName: v.optional(v.string()),
    instantlyCampaignStatus: v.optional(v.number()),
    instantlyDesiredStateSha256: v.optional(v.string()), instantlyReconciledAt: v.optional(v.number()),
    backgroundUploadMax: v.optional(v.number()),
    backgroundUploadReserved: v.optional(v.number()),
    backgroundUploadSourceEnvelopeSha256: v.optional(v.string()),
    backgroundUploadInstantlyCampaignId: v.optional(v.string()),
    // The client's approved campaign-wide sourcing envelope. Absent means no envelope has
    // been approved, which permits no campaign-scale sourcing at all. These are ceilings
    // for the whole campaign, never for one pipeline run, so a new run cannot hand the
    // campaign a fresh budget. Every one is derived server-side from a verified envelope
    // document, never accepted as an argument, so a caller cannot state a ceiling it was
    // not approved for.
    sourcingEnvelopeSha256: v.optional(v.string()),
    sourcingMaxTotalCostMicroUsd: v.optional(v.number()),
    sourcingMaxTotalCandidates: v.optional(v.number()),
    sourcingMaxTotalLeads: v.optional(v.number()),
    sourcingMaxProviderDispatches: v.optional(v.number()),
    // Optional rolling limit on what the search may spend in any 7 days, inside the total.
    sourcingMaxCostPer7DaysMicroUsd: v.optional(v.number()),
    // The exact Actor-and-build pairs the envelope approved. An Actor absent here, or
    // the right Actor at a different build, cannot be dispatched under this envelope.
    sourcingAllowedActors: v.optional(v.array(v.object({ actorId: v.string(), buildId: v.string() }))),
    // No longer written: backup services were removed. Kept because existing campaign rows hold it.
    sourcingFallbacksAllowed: v.optional(v.boolean()),
    // The client's own approval wording, kept so the decision stays auditable.
    sourcingApprovalStatement: v.optional(v.string()),
    sourcingApprovedAt: v.optional(v.number()),
    sourcingEnvelopeRecordedAt: v.optional(v.number()),
    // Where the sending infrastructure came from, and the moment it was last observed. Absent
    // source reads as an Inbox Insiders order, which is what every earlier campaign used. The
    // observation time marks the reading itself, so an observation in which Instantly listed
    // no mailboxes still makes the older mailbox rows stale.
    infrastructureSource: v.optional(infrastructureSource),
    infrastructureObservedAt: v.optional(v.number()),
    createdAt: v.number(), updatedAt: v.number(),
  }).index("by_environment_slug", ["environment", "slug"]),

  pipelineRuns: defineTable({
    campaignId: v.id("campaigns"), environment, runKey: v.string(), status: pipelineRunStatus,
    currentStage: v.string(), lockToken: v.string(), lockExpiresAt: v.number(),
    startedAt: v.number(), updatedAt: v.number(), completedAt: v.optional(v.number()),
    errorCode: v.optional(v.string()),
    // Approved run spend ceiling, fixed when the run starts. Absent on runs that
    // started before the budget existed, which permits them no paid request.
    budgetMicroUsd: v.optional(v.number()),
    sourcingEnvelopeSha256: v.optional(v.string()),
  })
    .index("by_campaign_environment_status", ["campaignId", "environment", "status"])
    .index("by_campaign_environment_started_at", ["campaignId", "environment", "startedAt"])
    .index("by_environment_run_key", ["environment", "runKey"]),

  /**
   * Durable progress for one bounded sourcing batch.
   *
   * A campaign-scale Actor can run for many minutes, so a Railway process must be able to
   * start it, exit, and reattach on a later firing. That is only safe if the batch's stage
   * and identity live somewhere a restart cannot lose, which is here rather than in a
   * container file. `batchKey` is deterministic, so a duplicate scheduled firing finds the
   * existing row and continues it instead of beginning a second paid batch.
   */
  sourcingBatches: defineTable({
    campaignId: v.id("campaigns"), environment,
    sourcingEnvelopeSha256: v.string(), batchKey: v.string(),
    stage: sourcingBatchStage, status: sourcingBatchStatus,
    /** Candidates this batch was authorized to request, fixed when the batch opened. */
    requestedCandidateCap: v.number(),
    sourcedCount: v.optional(v.number()),
    normalizedCount: v.optional(v.number()),
    duplicateCount: v.optional(v.number()),
    qualifiedCount: v.optional(v.number()),
    employmentConfirmedCount: v.optional(v.number()),
    enrichedCount: v.optional(v.number()),
    verifiedCount: v.optional(v.number()),
    safeCompanyCount: v.optional(v.number()),
    rejectedCount: v.optional(v.number()),
    persistedCount: v.optional(v.number()),
    /**
     * The exact leads a batch works on when they were not found by a search: rows of the
     * client's file, or released unsure leads. Kept so a resumed batch has the same leads.
     */
    providedSourceKeys: v.optional(v.array(v.string())),
    /** Unsure leads held for the client's decision. */
    heldCount: v.optional(v.number()),
    /** Leads kept with their job not confirmed. */
    jobNotCheckedCount: v.optional(v.number()),
    /** Fit leads this batch had no room to check; the next run checks them first. */
    waitingCount: v.optional(v.number()),
    stoppedReason: v.optional(v.string()),
    createdAt: v.number(), updatedAt: v.number(), completedAt: v.optional(v.number()),
  })
    .index("by_campaign_batch_key", ["campaignId", "batchKey"])
    .index("by_campaign_envelope_status", ["campaignId", "sourcingEnvelopeSha256", "status"]),

  /**
   * The provisioning order behind a campaign's sending infrastructure, when Inbox Insiders
   * provisioned it.
   *
   * A completed Inbox Insiders order is the provider's own statement that what it provisioned
   * was set up correctly, and it is a fact the API actually reports. The client's own inboxes
   * have no order; for them the domain rows carry Instantly's DNS reading instead.
   */
  infrastructureOrders: defineTable({
    campaignId: v.id("campaigns"), provider: v.literal("inbox-insiders"),
    orderId: v.string(), runId: v.string(),
    status: infrastructureOrderStatus,
    currentStep: v.optional(v.string()), errorMessage: v.optional(v.string()),
    // Where the status came from and when it was seen, so a stale reading is visible as one.
    source: v.literal("inbox_insiders_api_v1"), observedAt: v.number(),
    createdAt: v.number(), updatedAt: v.number(),
  })
    .index("by_campaign_run", ["campaignId", "runId"])
    .index("by_campaign_observed_at", ["campaignId", "observedAt"]),

  domains: defineTable({
    campaignId: v.id("campaigns"), domain: v.string(), registrar: v.optional(v.string()),
    orderId: v.optional(v.string()), providerStatusRaw: v.optional(v.string()),
    purchasedAt: v.optional(v.number()),
    // Instantly's own DNS reading (`/accounts/test/vitals`), recorded for the client's own
    // domains. `authenticationIndeterminate` names records whose lookup failed; they do not pass.
    authenticationMx: v.optional(v.boolean()), authenticationSpf: v.optional(v.boolean()),
    authenticationDkim: v.optional(v.boolean()), authenticationDmarc: v.optional(v.boolean()),
    authenticationIndeterminate: v.optional(v.array(v.string())),
    authenticationObservedAt: v.optional(v.number()),
    createdAt: v.number(), updatedAt: v.number(),
  }).index("by_campaign_domain", ["campaignId", "domain"]),

  mailboxes: defineTable({
    campaignId: v.id("campaigns"), domainId: v.optional(v.id("domains")), email: v.string(),
    provider: v.literal("instantly"), displayName: v.optional(v.string()),
    providerStatusRaw: v.optional(v.string()), warmupEnabled: v.boolean(),
    warmupScore: v.optional(v.number()), warmupStartedAt: v.optional(v.number()),
    // Observed connection health, straight from the Instantly account record. A mailbox that
    // is still being set up, or whose connection is broken, is not one a campaign can send on.
    connectionHealthy: v.optional(v.boolean()), setupPending: v.optional(v.boolean()),
    source: v.optional(v.literal("instantly_v2_api")), observedAt: v.optional(v.number()),
    createdAt: v.number(), updatedAt: v.number(),
  }).index("by_campaign_email", ["campaignId", "email"]),

  providerRuns: defineTable({
    campaignId: v.id("campaigns"), provider, operation: v.string(), requestId: v.string(),
    environment, requestSha256: v.string(),
    actorId: v.optional(v.string()), buildId: v.optional(v.string()),
    externalRunId: v.optional(v.string()), datasetId: v.optional(v.string()), status: providerRunStatus,
    providerStatusRaw: v.optional(v.string()), recordCap: v.number(), costCapMicroUsd: v.number(),
    requestedCount: v.number(), estimatedCostMicroUsd: v.number(), actualCount: v.optional(v.number()),
    candidateSourceKeys: v.optional(v.array(v.string())),
    // bounceRateEstimate is no longer read or written. It stays so a deploy accepts rows that already hold it.
    actualCostMicroUsd: v.optional(v.number()), bounceRateEstimate: v.optional(v.number()),
    capBreached: v.boolean(), errorCode: v.optional(v.string()),
    providerDiagnosticJson: v.optional(v.string()), preparedAt: v.number(),
    attemptedAt: v.optional(v.number()), completedAt: v.optional(v.number()),
    // Owning pipeline run. Optional so rows written before this existed remain
    // valid; such rows are never counted toward a current run's budget.
    pipelineRunId: v.optional(v.id("pipelineRuns")),
    // The approved campaign sourcing envelope this request was authorized under.
    // Stamped server-side from the campaign record, never supplied by the caller, so
    // cumulative campaign usage cannot be escaped by relabelling a request.
    sourcingEnvelopeSha256: v.optional(v.string()),
  })
    .index("by_campaign_request", ["campaignId", "requestId"])
    .index("by_pipeline_run", ["pipelineRunId"])
    .index("by_campaign_sourcing_envelope", ["campaignId", "sourcingEnvelopeSha256"])
    .index("by_campaign_provider_external_run", ["campaignId", "provider", "externalRunId"])
    .index("by_campaign_provider_operation_status_completed_at", ["campaignId", "provider", "operation", "status", "completedAt"]),

  leadCandidates: defineTable({
    campaignId: v.id("campaigns"), source: candidateSource, sourceKey: v.string(), sourceId: v.string(),
    // The source receipt: an Apify run and dataset, or `import:` identifiers for an imported file.
    apifyRunId: v.string(), apifyDatasetId: v.string(), email: v.optional(v.string()),
    normalizedEmail: v.optional(v.string()), firstName: v.optional(v.string()), firstNameTrusted: v.optional(v.boolean()),
    lastName: v.optional(v.string()),
    jobTitle: v.optional(v.string()), companyName: v.optional(v.string()),
    normalizedCompanyName: v.optional(v.string()), companyDomain: v.optional(v.string()),
    linkedinUrl: v.optional(v.string()), normalizedLinkedin: v.optional(v.string()), city: v.optional(v.string()), region: v.optional(v.string()),
    country: v.optional(v.string()), companyEmployeeCountRaw: v.optional(v.string()),
    companyEmployeeCountMin: v.optional(v.number()), companyEmployeeCountMax: v.optional(v.number()),
    companyRevenueRaw: v.optional(v.string()), companyRevenueUsdMin: v.optional(v.number()),
    companyRevenueUsdMax: v.optional(v.number()), naicsCode: v.optional(v.string()), samUei: v.optional(v.string()),
    defenseExposureEvidence: v.optional(v.string()), defenseExposureSourceUrl: v.optional(v.string()),
    cuiStatus: v.optional(cuiStatus), cuiEvidence: v.optional(v.string()), cuiSourceUrl: v.optional(v.string()),
    intentSignals: v.optional(v.string()), evidenceObservedAt: v.optional(v.number()),
    qualificationStatus, qualificationReason: v.optional(v.string()),
    // The qualifier's blocking codes. Unsure leads are grouped by them for the client's decision.
    qualificationCodes: v.optional(v.array(v.string())), suppressed: v.boolean(),
    employmentValidationStatus: v.optional(employmentValidationStatus), employmentValidatedAt: v.optional(v.number()),
    currentJobTitle: v.optional(v.string()), currentCompanyName: v.optional(v.string()),
    currentCompanyDomain: v.optional(v.string()), currentCompanyLinkedinUrl: v.optional(v.string()),
    employmentEvidenceKey: v.optional(v.string()),
    currentCompanyRequalificationRequired: v.optional(v.boolean()),
    approvedCompanyDomains: v.optional(v.array(approvedCompanyDomain)),
    routingState: v.optional(routingState), routingReasonCode: v.optional(v.string()),
    // The normalized source row, so an unsure lead can be released later without a new search.
    sourceRowJson: v.optional(v.string()),
    suppressions: v.array(suppressionEntry), sourceArtifactRef: v.optional(v.string()), importedAt: v.number(), sourceUpdatedAt: v.number(),
  }).index("by_campaign_source_key", ["campaignId", "sourceKey"])
    .index("by_campaign_linkedin", ["campaignId", "normalizedLinkedin"])
    .index("by_campaign_normalized_email", ["campaignId", "normalizedEmail"])
    .index("by_campaign_qualification", ["campaignId", "qualificationStatus"]),

  leads: defineTable({
    campaignId: v.id("campaigns"), normalizedEmail: v.string(), firstName: v.optional(v.string()),
    firstNameTrusted: v.optional(v.boolean()),
    lastName: v.optional(v.string()), jobTitle: v.optional(v.string()), companyName: v.optional(v.string()),
    normalizedCompanyName: v.optional(v.string()), companyDomain: v.optional(v.string()),
    linkedinUrl: v.optional(v.string()), city: v.optional(v.string()), region: v.optional(v.string()),
    country: v.optional(v.string()), companyEmployeeCountRaw: v.optional(v.string()),
    companyEmployeeCountMin: v.optional(v.number()), companyEmployeeCountMax: v.optional(v.number()),
    companyRevenueRaw: v.optional(v.string()), companyRevenueUsdMin: v.optional(v.number()),
    companyRevenueUsdMax: v.optional(v.number()), naicsCode: v.optional(v.string()), samUei: v.optional(v.string()),
    defenseExposureEvidence: v.optional(v.string()), defenseExposureSourceUrl: v.optional(v.string()),
    cuiStatus: v.optional(cuiStatus), cuiEvidence: v.optional(v.string()), cuiSourceUrl: v.optional(v.string()),
    intentSignals: v.optional(v.string()), evidenceObservedAt: v.optional(v.number()),
    qualificationStatus, qualificationReason: v.optional(v.string()),
    researchSummary: v.optional(v.string()), personalizationLine: v.optional(v.string()),
    personalizationBasis: v.optional(personalizationBasis), personalizationProvenanceKey: v.optional(v.string()),
    personalizationSourceUrl: v.optional(v.string()), personalizationSourcedAt: v.optional(v.number()),
    personalizationProviderRunId: v.optional(v.id("providerRuns")), verificationStatus,
    verifiedAt: v.number(), verificationExpiresAt: v.optional(v.number()),
    employmentValidationStatus: v.optional(employmentValidationStatus), employmentValidatedAt: v.optional(v.number()),
    currentJobTitle: v.optional(v.string()), currentCompanyName: v.optional(v.string()),
    currentCompanyDomain: v.optional(v.string()), currentCompanyLinkedinUrl: v.optional(v.string()),
    employmentEvidenceKey: v.optional(v.string()),
    currentCompanyRequalificationRequired: v.optional(v.boolean()),
    approvedCompanyDomains: v.optional(v.array(approvedCompanyDomain)),
    routingState: v.optional(routingState), routingReasonCode: v.optional(v.string()),
    dataDeployable: v.optional(v.boolean()),
    invalidEmailRecoveryRequired: v.optional(v.boolean()),
    invalidEmailRecoveryUsed: v.optional(v.boolean()),
    invalidEmailRecoveryState: v.optional(invalidEmailRecoveryState),
    invalidEmailRecoveryEmail: v.optional(v.string()),
    invalidEmailRecoveryRequestId: v.optional(v.string()),
    invalidEmailRecoveryProviderRunId: v.optional(v.id("providerRuns")),
    instantlyUploadState: v.optional(instantlyUploadState),
    instantlyUploadRequestId: v.optional(v.string()),
    instantlyUploadRequestSha256: v.optional(v.string()),
    instantlyUploadCampaignId: v.optional(v.string()),
    instantlyLeadId: v.optional(v.string()),
    instantlyUploadPreparedAt: v.optional(v.number()),
    instantlyUploadAttemptedAt: v.optional(v.number()),
    instantlyUploadedAt: v.optional(v.number()),
    instantlyUploadErrorCode: v.optional(v.string()),
    suppressed: v.boolean(), suppressions: v.array(suppressionEntry),
    createdAt: v.number(), updatedAt: v.number(),
  })
    .index("by_campaign_normalized_email", ["campaignId", "normalizedEmail"])
    .index("by_campaign_data_deployable_expires_at", ["campaignId", "dataDeployable", "verificationExpiresAt"])
    .index("by_campaign_upload_state_deployable_expires_at", ["campaignId", "instantlyUploadState", "dataDeployable", "verificationExpiresAt"])
    .index("by_campaign_instantly_lead_id", ["campaignId", "instantlyLeadId"]),

  leadProvenance: defineTable({
    campaignId: v.id("campaigns"), leadId: v.id("leads"), candidateId: v.id("leadCandidates"),
    source: candidateSource, sourceId: v.string(), createdAt: v.number(),
  })
    .index("by_lead_candidate", ["leadId", "candidateId"])
    .index("by_candidate", ["candidateId"]),

  verifications: defineTable({
    campaignId: v.id("campaigns"), leadId: v.id("leads"), candidateId: v.id("leadCandidates"),
    providerRunId: v.id("providerRuns"), provider: v.literal("apify"),
    email: v.optional(v.string()),
    providerStatusRaw: v.string(), classification: verificationStatus, verifiedAt: v.number(),
    evidenceJson: v.optional(v.string()),
    createdAt: v.number(), updatedAt: v.number(),
  })
    .index("by_lead_verified_at", ["leadId", "verifiedAt"])
    .index("by_lead_provider_run", ["leadId", "providerRunId"])
    .index("by_candidate_provider_run", ["candidateId", "providerRunId"]),

  leadEvents: defineTable({
    campaignId: v.id("campaigns"), eventType: auditEventType, leadId: v.optional(v.id("leads")),
    candidateId: v.optional(v.id("leadCandidates")), providerRunId: v.optional(v.id("providerRuns")),
    messageId: v.optional(v.id("messages")), replyId: v.optional(v.id("replies")), source: v.optional(provider),
    reasonCode: v.optional(v.string()), count: v.optional(v.number()),
    sequenceStep: v.optional(v.number()), variantId: v.optional(v.string()), createdAt: v.number(),
    funnelEventId: v.optional(v.id("funnelEvents")),
    operatorIdentity: v.optional(v.string()), previousState: v.optional(v.string()), resultingState: v.optional(v.string()),
  }).index("by_campaign_created_at", ["campaignId", "createdAt"]),

  funnelEvents: defineTable({
    campaignId: v.id("campaigns"), leadId: v.id("leads"), eventKey: v.string(), stage: funnelStage,
    occurredAt: v.number(), valueMinor: v.optional(v.number()), currency: v.optional(v.string()),
    sourceKey: v.string(), operatorIdentity: v.string(), reasonCode: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_campaign_event_key", ["campaignId", "eventKey"])
    .index("by_lead_stage", ["leadId", "stage"]),

  leadOutcomes: defineTable({
    campaignId: v.id("campaigns"), leadId: v.id("leads"), stage: funnelStage,
    occurredAt: v.number(), funnelEventId: v.id("funnelEvents"),
    valueMinor: v.optional(v.number()), currency: v.optional(v.string()), updatedAt: v.number(),
  }).index("by_lead", ["leadId"]),

  campaignFunnelStats: defineTable({
    campaignId: v.id("campaigns"), gapScansBooked: v.number(), gapScansCompleted: v.number(),
    proposalsSent: v.number(), won: v.number(), lost: v.number(), wonValueMinor: v.number(),
    currency: v.optional(v.string()), updatedAt: v.number(),
  }).index("by_campaign", ["campaignId"]),

  messages: defineTable({
    campaignId: v.id("campaigns"), leadId: v.id("leads"), mailboxId: v.optional(v.id("mailboxes")),
    providerRunId: v.id("providerRuns"),
    provider: v.literal("instantly"), messageKey: v.string(), providerMessageId: v.optional(v.string()),
    providerThreadId: v.optional(v.string()), providerStatusRaw: v.optional(v.string()),
    sequenceStep: v.number(), variantId: v.string(), firstObservedAt: v.number(), lastObservedAt: v.number(),
    sentAt: v.optional(v.number()), deliveredAt: v.optional(v.number()), bouncedAt: v.optional(v.number()),
    failedAt: v.optional(v.number()), createdAt: v.number(), updatedAt: v.number(),
  })
    .index("by_campaign_message_key", ["campaignId", "messageKey"])
    .index("by_campaign_provider_message_id", ["campaignId", "provider", "providerMessageId"])
    .index("by_campaign_sent_at", ["campaignId", "sentAt"])
    .index("by_lead_sent_at", ["leadId", "sentAt"]),

  replies: defineTable({
    campaignId: v.id("campaigns"), leadId: v.id("leads"), messageId: v.optional(v.id("messages")),
    providerRunId: v.id("providerRuns"),
    provider: v.literal("instantly"), replyKey: v.string(), providerReplyId: v.optional(v.string()),
    providerThreadId: v.optional(v.string()), providerClassificationRaw: v.optional(v.string()),
    classification: replyClassification, receivedAt: v.number(), createdAt: v.number(), updatedAt: v.number(),
  })
    .index("by_campaign_reply_key", ["campaignId", "replyKey"])
    .index("by_campaign_provider_reply_id", ["campaignId", "provider", "providerReplyId"])
    .index("by_message_received_at", ["messageId", "receivedAt"])
    .index("by_campaign_received_at", ["campaignId", "receivedAt"]),

  dailyMetrics: defineTable({
    campaignId: v.id("campaigns"), metricDate: v.string(), basis: metricBasis,
    providerRunId: v.optional(v.id("providerRuns")), sent: v.number(), delivered: v.number(),
    bounced: v.number(), replied: v.number(), positiveReplies: v.number(), optOuts: v.number(),
    snapshotAt: v.number(), createdAt: v.number(), updatedAt: v.number(),
  })
    .index("by_campaign_date", ["campaignId", "metricDate"])
    .index("by_campaign_snapshot_at", ["campaignId", "snapshotAt"]),

  campaignStats: defineTable({
    campaignId: v.id("campaigns"), statsVersion: v.literal(1), candidateCount: v.number(),
    leadCount: v.number(), deployableLeadCount: v.number(), messageCount: v.number(),
    replyCount: v.number(), positiveReplyCount: v.number(), updatedAt: v.number(),
  }).index("by_campaign", ["campaignId"]),
});
