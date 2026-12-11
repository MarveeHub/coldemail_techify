import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import type { Environment } from "./config";
import type {
  PipelineStateClient,
  SourcingAllowance,
  SourcingEnvelopeStateClient,
  SourcingEnvelopeSyncInput,
  SourcingEnvelopeSyncResult,
  StartedRun,
  StartRunInput,
} from "./contracts";
import { candidateImportFields } from "./bounded-sourcing-processors";
import type {
  BatchCounters,
  BatchStage,
  BatchStatus,
  BoundedSourcingBatchState,
  BoundedSourcingPersistence,
  EmploymentOutcome,
  QualificationOutcome,
  SourcedCandidate,
  VerificationOutcome,
} from "./bounded-sourcing-run";
import type {
  LeadUploadCandidate,
  LeadUploadReceipt,
  LeadUploadReceiptInput,
  LeadUploadReviewReason,
  LeadUploadStateClient,
  PreparedLeadUpload,
} from "./instantly-lead-upload";
import type {
  PrepareProviderRunInput,
  ProviderRunSnapshot,
  ProviderRunStateClient,
} from "./providers/apify";
const startReference = makeFunctionReference<"mutation", StartRunInput & { serviceToken: string }, StartedRun>("pipeline:start");
const finishReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
}, unknown>("pipeline:finish");
const syncSourcingEnvelopeReference = makeFunctionReference<"mutation", {
  serviceToken: string; campaignSlug: string; environment: Environment;
  envelopeDocument: unknown; approvalRecord: unknown;
}, SourcingEnvelopeSyncResult>("pipeline:syncSourcingEnvelope");
/**
 * Recording what the infrastructure providers currently report.
 *
 * A write of observations only. It carries no approval and grants none: a campaign whose every
 * gate turns true because of this call is still paused, and still needs a person to launch it.
 */
export type InfrastructureStateInput = {
  campaignSlug: string; environment: Environment; observedAt: number;
  source: "inbox-insiders" | "existing-mailboxes";
  /** Present only for an Inbox Insiders order. */
  order?: {
    orderId: string; runId: string; status: string;
    currentStep?: string; errorMessage?: string;
  };
  domains: Array<{
    domain: string; providerStatusRaw?: string;
    /** Instantly's DNS reading, recorded only for the client's own domains. */
    authentication?: { mx: boolean; spf: boolean; dkim: boolean; dmarc: boolean; indeterminate: string[] };
  }>;
  mailboxes: Array<{
    email: string; displayName?: string; providerStatusRaw?: string;
    connectionHealthy: boolean; setupPending: boolean; warmupEnabled: boolean;
    warmupScore?: number; warmupStartedAt?: number;
  }>;
};

const recordInfrastructureStateReference = makeFunctionReference<"mutation",
  InfrastructureStateInput & { serviceToken: string }, InfrastructureStateResult>("pipeline:recordInfrastructureState");
const sourcingAllowanceReference = makeFunctionReference<"query", {
  serviceToken: string; campaignSlug: string; environment: Environment;
}, SourcingAllowance>("pipeline:sourcingAllowance");
const openSourcingBatchReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  batchKey: string; requestedCandidateCap: number; providedSourceKeys?: string[];
}, {
  batchId: string; reattached: boolean; stage: BatchStage; status: BatchStatus;
  requestedCandidateCap: number; providedSourceKeys: string[] | null;
}>("pipeline:openSourcingBatch");
const advanceSourcingBatchReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  batchId: string; stage: BatchStage; status: BatchStatus;
  counters?: Partial<BatchCounters>; stoppedReason?: string;
}, unknown>("pipeline:advanceSourcingBatch");
const getSourcingBatchReference = makeFunctionReference<"query", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  batchKey: string;
}, {
  batchId: string; stage: BatchStage; status: BatchStatus; requestedCandidateCap: number;
  providedSourceKeys: string[] | null;
} | null>("pipeline:getSourcingBatch");
const listHeldCandidatesReference = makeFunctionReference<"query", {
  serviceToken: string; campaignSlug: string; environment: Environment; sourceKeys?: string[]; envelopeSha256?: string;
}, { candidates: HeldCandidate[]; openBatch: boolean }>("pipeline:listHeldCandidates");
const importSourcedCandidatesReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  candidates: Array<Record<string, unknown>>;
}, { inserted: number; updated: number }>("pipeline:importSourcedCandidates");
const applySourcingQualificationReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  updates: Array<{
    candidateId: string; status: string; reason?: string;
    suppression?: { sourceKey: string; createdAt: number };
  }>;
}, { updated: number }>("pipeline:applySourcingQualification");
const applySourcingEmploymentReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  rows: Array<Record<string, unknown>>;
}, { updated: number }>("pipeline:applySourcingEmployment");
const ingestSourcingVerificationsReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  providerRunId: string; rows: Array<Record<string, unknown>>;
}, { ingested: number; leadsInserted: number }>("pipeline:ingestSourcingVerifications");
const listSourcedCandidateIdsReference = makeFunctionReference<"query", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  sourceKeys: string[];
}, Array<{
  sourceKey: string; candidateId: string; apifyRunId: string; apifyDatasetId: string;
}>>("pipeline:listSourcedCandidateIds");
const findSourcedPeopleReference = makeFunctionReference<"query", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  linkedinUrls: string[]; emails: string[];
}, Array<{ sourceKey: string; linkedinUrl?: string; email?: string }>>("pipeline:findSourcedPeople");
const failReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string; errorCode: string;
}, unknown>("pipeline:fail");
const getLeadUploadCandidateReference = makeFunctionReference<"query", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string; leadId: string;
}, LeadUploadCandidate>("pipeline:getLeadUploadCandidate");
const recordInstantlyCampaignReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  campaignId: string; campaignName: string; remoteStatus: number; desiredStateSha256: string;
}, {
  campaignId: string; instantlyCampaignId: string; remoteStatus: number; prepared: boolean;
}>("pipeline:recordInstantlyCampaign");
const syncBackgroundUploadApprovalReference = makeFunctionReference<"mutation", {
  serviceToken: string; campaignSlug: string; environment: Environment; approvalRecord: unknown;
}, { remaining: number; instantlyCampaignId: string }>("pipeline:syncBackgroundUploadApproval");
const listEligibleLeadUploadsReference = makeFunctionReference<"query", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string; limit: number;
}, {
  campaignId: string; instantlyCampaignId: string;
  leads: Array<{ leadId: string }>;
}>("pipeline:listEligibleLeadUploads");
const prepareLeadUploadReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  leadId: string; requestSha256: string;
}, PreparedLeadUpload>("pipeline:prepareLeadUpload");
const markLeadUploadAttemptedReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  leadId: string; requestId: string; requestSha256: string;
}, { attempted: true; status: "attempted"; attemptedAt: number } | {
  attempted: false; status: "needs_review"; reason: "eligibility_changed_before_attempt";
}>("pipeline:markLeadUploadAttempted");
const completeLeadUploadReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
} & LeadUploadReceiptInput, LeadUploadReceipt>("pipeline:completeLeadUpload");
const recoverLeadUploadReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
} & LeadUploadReceiptInput, LeadUploadReceipt>("pipeline:recoverLeadUpload");
const markLeadUploadNeedsReviewReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  leadId: string; requestId: string; requestSha256: string; reasonCode: LeadUploadReviewReason;
}, { status: "needs_review"; reused: boolean }>("pipeline:markLeadUploadNeedsReview");
const prepareProviderRequestReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
} & PrepareProviderRunInput, ProviderRunSnapshot>("pipeline:prepareProviderRequest");
const getProviderRequestReference = makeFunctionReference<"query", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string; requestId: string;
}, ProviderRunSnapshot | null>("pipeline:getProviderRequest");
const markProviderRequestAttemptedReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string; providerRunId: string;
}, ProviderRunSnapshot>("pipeline:markProviderRequestAttempted");
const recordProviderRequestExternalRunReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  providerRunId: string; externalRunId: string; datasetId?: string; providerStatusRaw?: string;
}, ProviderRunSnapshot>("pipeline:recordProviderRequestExternalRun");
const completeProviderRequestReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  providerRunId: string; externalRunId?: string; datasetId?: string;
  actualCount: number; actualCostMicroUsd: number; providerStatusRaw?: string;
}, ProviderRunSnapshot>("pipeline:completeProviderRequest");
const failProviderRequestReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  providerRunId: string; errorCode: string; actualCount: number;
  actualCostMicroUsd: number; providerStatusRaw?: string; providerDiagnosticJson?: string;
}, ProviderRunSnapshot>("pipeline:failProviderRequest");
const markProviderRequestNeedsReviewReference = makeFunctionReference<"mutation", {
  serviceToken: string; runId: string; environment: Environment; lockToken: string;
  providerRunId: string; reasonCode: string; providerStatusRaw?: string;
  actualCount?: number; actualCostMicroUsd?: number;
}, ProviderRunSnapshot>("pipeline:markProviderRequestNeedsReview");
export type LeadUploadRunOwnership = {
  runId: string;
  environment: Environment;
  lockToken: string;
};

export type ProviderRunOwnership = LeadUploadRunOwnership;

export function sourceKeysFromPriorReceipts(
  rows: Array<{ sourceKey: string; apifyRunId: string; apifyDatasetId: string }>,
  provenance: { externalRunId: string; datasetId: string },
): Set<string> {
  return new Set(rows
    .filter((row) => row.apifyRunId !== provenance.externalRunId || row.apifyDatasetId !== provenance.datasetId)
    .map((row) => row.sourceKey));
}

/** Drop absent members so an optional field is omitted rather than sent as undefined. */
function withoutUndefined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, member]) => member !== undefined));
}

/** What Convex reports back after an observation is stored. */
export type InfrastructureStateResult = {
  campaignId: string;
  gates: Record<string, boolean>;
  infrastructureSource: "inbox-insiders" | "existing-mailboxes";
  infrastructureOrder: { status: string; currentStep: string | null; observedAt: number; source: string } | null;
  domainAuthentication: Array<{ domain: string; failing: string[] | null }> | null;
  domainCount: number;
  mailboxCount: number;
};

export class ConvexPipelineClient implements PipelineStateClient, SourcingEnvelopeStateClient {
  private readonly client: ConvexHttpClient;

  constructor(convexUrl: string, private readonly serviceToken: string) {
    if (!/^https:\/\/.+/.test(convexUrl)) throw new Error("CONVEX_URL must be an HTTPS URL");
    if (!serviceToken.trim()) throw new Error("PIPELINE_SERVICE_TOKEN is required");
    this.client = new ConvexHttpClient(convexUrl);
  }

  async start(input: StartRunInput): Promise<StartedRun> {
    return await this.client.mutation(startReference, { ...input, serviceToken: this.serviceToken });
  }

  async syncBackgroundUploadApproval(input: {
    campaignSlug: string; environment: Environment; approvalRecord: unknown;
  }): Promise<{ remaining: number; instantlyCampaignId: string }> {
    return await this.client.mutation(syncBackgroundUploadApprovalReference, {
      ...input, serviceToken: this.serviceToken,
    });
  }

  async recordInstantlyCampaign(input: {
    campaignId: string; campaignName: string; remoteStatus: number; desiredStateSha256: string;
  }, ownership: LeadUploadRunOwnership): Promise<void> {
    const recorded = await this.client.mutation(recordInstantlyCampaignReference, {
      ...input, ...ownership, serviceToken: this.serviceToken,
    });
    if (recorded.instantlyCampaignId !== input.campaignId || recorded.remoteStatus !== 2 || !recorded.prepared) {
      throw new Error("paused Instantly campaign receipt is invalid");
    }
  }

  async recordInfrastructureState(input: InfrastructureStateInput): Promise<InfrastructureStateResult> {
    return await this.client.mutation(recordInfrastructureStateReference, {
      ...input, serviceToken: this.serviceToken,
    });
  }

  async finish(input: { runId: string; environment: Environment; lockToken: string }): Promise<void> {
    await this.client.mutation(finishReference, { ...input, serviceToken: this.serviceToken });
  }

  async fail(input: { runId: string; environment: Environment; lockToken: string; errorCode: string }): Promise<void> {
    await this.client.mutation(failReference, { ...input, serviceToken: this.serviceToken });
  }

  /**
   * Hand the server the approved envelope document and its approval record so it can
   * verify both for itself. No ceiling is sent, because a ceiling the server was told is a
   * ceiling the server has to trust.
   */
  async syncSourcingEnvelope(input: SourcingEnvelopeSyncInput): Promise<SourcingEnvelopeSyncResult> {
    return await this.client.mutation(syncSourcingEnvelopeReference, {
      ...input, serviceToken: this.serviceToken,
    });
  }

  async sourcingAllowance(input: { campaignSlug: string; environment: Environment }): Promise<SourcingAllowance> {
    return await this.client.query(sourcingAllowanceReference, { ...input, serviceToken: this.serviceToken });
  }

  /**
   * Every saved lead to release (unsure leads held for the client, fit leads waiting for their
   * checks), or the named leads in any state. `openBatch` says whether a batch under the given
   * approval is still running.
   */
  async listHeldCandidates(input: {
    campaignSlug: string; environment: Environment; sourceKeys?: string[]; envelopeSha256?: string;
  }): Promise<{ candidates: HeldCandidate[]; openBatch: boolean }> {
    return await this.client.query(listHeldCandidatesReference, { ...input, serviceToken: this.serviceToken });
  }
}

/**
 * The durable batch record and the bounded persistence surface for one owned sourcing run.
 *
 * Every call carries the run's lock, so progress can only be written by the process that
 * holds the campaign, and only through the named sourcing operations.
 */
export class ConvexBoundedSourcingClient implements BoundedSourcingBatchState, BoundedSourcingPersistence {
  private readonly client: ConvexHttpClient;

  constructor(
    convexUrl: string,
    private readonly serviceToken: string,
    private readonly ownership: ProviderRunOwnership,
  ) {
    if (!/^https:\/\/.+/.test(convexUrl)) throw new Error("CONVEX_URL must be an HTTPS URL");
    if (!serviceToken.trim()) throw new Error("PIPELINE_SERVICE_TOKEN is required");
    this.client = new ConvexHttpClient(convexUrl);
  }

  private authenticated<T extends Record<string, unknown>>(input: T) {
    return { ...input, ...this.ownership, serviceToken: this.serviceToken };
  }

  async open(input: { batchKey: string; requestedCandidateCap: number; providedSourceKeys?: string[] }) {
    return await this.client.mutation(openSourcingBatchReference, this.authenticated(input));
  }

  async advance(input: {
    batchId: string; stage: BatchStage; status: BatchStatus;
    counters?: Partial<BatchCounters>; stoppedReason?: string;
  }): Promise<void> {
    await this.client.mutation(advanceSourcingBatchReference, this.authenticated(input));
  }

  /**
   * The stored record for one batch key, or `null` when that batch was never opened.
   *
   * Read-only, and the reason a background firing can tell resumable work from finished
   * work before it opens anything. It names a batch by its deterministic key, so asking
   * about a batch can never bring one into existence.
   */
  async getBatch(batchKey: string): Promise<{
    batchId: string; stage: BatchStage; status: BatchStatus; requestedCandidateCap: number;
    sourcedCount?: number; providedSourceKeys?: string[] | null;
  } | null> {
    return await this.client.query(getSourcingBatchReference, this.authenticated({ batchKey }));
  }

  async findSourcedPeople(candidates: SourcedCandidate[]): Promise<Map<string, string>> {
    const byProfile = new Map<string, string>();
    const byEmail = new Map<string, string>();
    for (const candidate of candidates) {
      if (candidate.linkedinUrl.trim()) byProfile.set(candidate.linkedinUrl.trim(), candidate.sourceKey);
      if (candidate.workEmail) byEmail.set(candidate.workEmail.trim().toLowerCase(), candidate.sourceKey);
    }
    const profiles = [...byProfile.keys()];
    const emails = [...byEmail.keys()];
    const found = new Map<string, string>();
    for (let start = 0; start < Math.max(profiles.length, emails.length); start += 500) {
      const rows = await this.client.query(findSourcedPeopleReference, this.authenticated({
        linkedinUrls: profiles.slice(start, start + 500), emails: emails.slice(start, start + 500),
      }));
      for (const row of rows) {
        const own = row.linkedinUrl !== undefined ? byProfile.get(row.linkedinUrl) : byEmail.get(row.email?.trim().toLowerCase() ?? "");
        // A match on the candidate's own key is this batch resuming, not an earlier person.
        if (own !== undefined && (!found.has(own) || found.get(own) === own)) found.set(own, row.sourceKey);
      }
    }
    return found;
  }

  /**
   * Persist the batch's candidates, then read back the identifiers they were stored under.
   *
   * The read-back is what later stages key on, so a candidate that did not actually store
   * is simply absent from the map rather than silently assumed to exist.
   */
  async importCandidates(
    candidates: SourcedCandidate[],
    provenance: { externalRunId: string; datasetId: string },
  ): Promise<Map<string, string>> {
    const sourceKeys = candidates.map((candidate) => candidate.sourceKey);
    const existingRows = await this.client.query(listSourcedCandidateIdsReference, this.authenticated({ sourceKeys }));
    const priorBatchKeys = sourceKeysFromPriorReceipts(existingRows, provenance);
    await this.client.mutation(importSourcedCandidatesReference, this.authenticated({
      // Mapped field by field rather than spread: the normalized row uses the reviewed
      // contract's own column names, and the lead model accepts only its own, strictly.
      candidates: candidates.map((candidate) => withoutUndefined({
        ...candidateImportFields(candidate),
        sourceKey: candidate.sourceKey,
        apifyRunId: provenance.externalRunId,
        apifyDatasetId: provenance.datasetId,
        ...(candidate.workEmail === null ? {} : { email: candidate.workEmail }),
        // The normalized row, kept so a held lead can be released later without a new search.
        ...sourceRowJson(candidate),
      })),
    }));
    const rows = await this.client.query(listSourcedCandidateIdsReference, this.authenticated({
      sourceKeys,
    }));
    // Candidates from this exact source receipt belong to the interrupted batch and must be
    // allowed to resume. A source key first seen under another receipt is an older-batch
    // duplicate: it may be refreshed locally, but must not trigger another paid check.
    return new Map(rows
      .filter((row) => !priorBatchKeys.has(row.sourceKey))
      .map((row) => [row.sourceKey, row.candidateId]));
  }

  async recordQualification(rows: Array<{ candidateId: string; outcome: QualificationOutcome }>): Promise<void> {
    if (rows.length === 0) return;
    await this.client.mutation(applySourcingQualificationReference, this.authenticated({
      updates: rows.map((row) => ({
        candidateId: row.candidateId, status: row.outcome.status, reason: row.outcome.reason,
        ...(row.outcome.codes === undefined ? {} : { codes: row.outcome.codes }),
        ...(row.outcome.status === "do_not_contact" && row.outcome.suppressionSourceKey !== undefined
          ? { suppression: { sourceKey: row.outcome.suppressionSourceKey, createdAt: Date.now() } }
          : {}),
      })),
    }));
  }

  async recordEmployment(rows: Array<{
    candidateId: string; outcome: EmploymentOutcome; validatedAt: number;
  }>): Promise<void> {
    if (rows.length === 0) return;
    await this.client.mutation(applySourcingEmploymentReference, this.authenticated({
      rows: rows.map((row) => ({
        candidateId: row.candidateId,
        employmentStatus: row.outcome.status,
        employmentValidatedAt: row.validatedAt,
        firstNameTrusted: row.outcome.status === "confirmed" && row.outcome.firstNameTrusted === true,
        // A confirmed match needs no requalification; anything else keeps the campaign
        // from treating the candidate as settled at that company.
        // A lead with no LinkedIn link keeps the company its source named; that is what
        // the email check is measured against.
        currentCompanyRequalificationRequired: row.outcome.status !== "confirmed" && row.outcome.status !== "not_checked",
        ...(row.outcome.currentJobTitle === undefined ? {} : { currentJobTitle: row.outcome.currentJobTitle }),
        ...(row.outcome.currentCompanyName === undefined ? {} : { currentCompanyName: row.outcome.currentCompanyName }),
        ...(row.outcome.currentCompanyDomain === undefined ? {} : { currentCompanyDomain: row.outcome.currentCompanyDomain }),
        ...(row.outcome.currentCompanyLinkedinUrl === undefined
          ? {} : { currentCompanyLinkedinUrl: row.outcome.currentCompanyLinkedinUrl }),
        ...(row.outcome.employmentEvidenceKey === undefined
          ? {} : { employmentEvidenceKey: row.outcome.employmentEvidenceKey }),
        approvedCompanyDomains: row.outcome.currentCompanyDomain && row.outcome.employmentEvidenceKey
          ? [{
            domain: row.outcome.currentCompanyDomain,
            evidenceKey: row.outcome.employmentEvidenceKey,
            validatedAt: row.validatedAt,
          }]
          : [],
        routingState: row.outcome.status === "confirmed" || row.outcome.status === "not_checked"
          ? "email_verification_pending" : "employment_review",
        reasonCode: row.outcome.reason.slice(0, 100),
      })),
    }));
  }

  async recordVerification(input: {
    providerRunId: string;
    rows: Array<{ candidateId: string; outcome: VerificationOutcome; verifiedAt: number }>;
  }): Promise<void> {
    if (input.rows.length === 0) return;
    await this.client.mutation(ingestSourcingVerificationsReference, this.authenticated({
      providerRunId: input.providerRunId,
      rows: input.rows.map((row) => ({
        candidateId: row.candidateId,
        email: row.outcome.email,
        classification: row.outcome.classification,
        providerStatusRaw: row.outcome.providerStatusRaw,
        verifiedAt: row.verifiedAt,
      })),
    }));
  }
}

export class ConvexLeadUploadClient implements LeadUploadStateClient {
  private readonly client: ConvexHttpClient;

  constructor(
    convexUrl: string,
    private readonly serviceToken: string,
    private readonly ownership: LeadUploadRunOwnership,
  ) {
    if (!/^https:\/\/.+/.test(convexUrl)) throw new Error("CONVEX_URL must be an HTTPS URL");
    if (!serviceToken.trim()) throw new Error("PIPELINE_SERVICE_TOKEN is required");
    this.client = new ConvexHttpClient(convexUrl);
  }

  async listEligibleLeadUploads(limit: number): Promise<{
    campaignId: string; instantlyCampaignId: string; leadIds: string[];
  }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("lead upload lookup limit must be between 1 and 100");
    }
    const result = await this.client.query(listEligibleLeadUploadsReference, this.authenticated({ limit }));
    if (!Array.isArray(result.leads) || result.leads.length > limit
      || result.leads.some((lead) => typeof lead.leadId !== "string" || !lead.leadId.trim())) {
      throw new Error("lead upload lookup response is invalid");
    }
    return {
      campaignId: result.campaignId,
      instantlyCampaignId: result.instantlyCampaignId,
      leadIds: result.leads.map((lead) => lead.leadId),
    };
  }

  private authenticated<T extends Record<string, unknown>>(input: T): T & {
    serviceToken: string; runId: string; environment: Environment; lockToken: string;
  } {
    return { ...input, ...this.ownership, serviceToken: this.serviceToken };
  }

  async getLeadUploadCandidate(leadId: string): Promise<LeadUploadCandidate> {
    return await this.client.query(getLeadUploadCandidateReference, this.authenticated({ leadId }));
  }

  async prepareLeadUpload(input: { leadId: string; requestSha256: string }): Promise<PreparedLeadUpload> {
    return await this.client.mutation(prepareLeadUploadReference, this.authenticated(input));
  }

  async markLeadUploadAttempted(input: { leadId: string; requestId: string; requestSha256: string }) {
    return await this.client.mutation(markLeadUploadAttemptedReference, this.authenticated(input));
  }

  async completeLeadUpload(input: LeadUploadReceiptInput): Promise<LeadUploadReceipt> {
    return await this.client.mutation(completeLeadUploadReference, this.authenticated(input));
  }

  async recoverLeadUpload(input: LeadUploadReceiptInput): Promise<LeadUploadReceipt> {
    return await this.client.mutation(recoverLeadUploadReference, this.authenticated(input));
  }

  async markLeadUploadNeedsReview(input: {
    leadId: string; requestId: string; requestSha256: string; reasonCode: LeadUploadReviewReason;
  }): Promise<{ status: "needs_review"; reused: boolean }> {
    return await this.client.mutation(markLeadUploadNeedsReviewReference, this.authenticated(input));
  }
}

export class ConvexProviderRunClient implements ProviderRunStateClient {
  private readonly client: ConvexHttpClient;

  constructor(
    convexUrl: string,
    private readonly serviceToken: string,
    private readonly ownership: ProviderRunOwnership,
  ) {
    if (!/^https:\/\/.+/.test(convexUrl)) throw new Error("CONVEX_URL must be an HTTPS URL");
    if (!serviceToken.trim()) throw new Error("PIPELINE_SERVICE_TOKEN is required");
    this.client = new ConvexHttpClient(convexUrl);
  }

  private authenticated<T extends Record<string, unknown>>(input: T): T & {
    serviceToken: string; runId: string; environment: Environment; lockToken: string;
  } {
    return { ...input, ...this.ownership, serviceToken: this.serviceToken };
  }

  async prepareProviderRequest(input: PrepareProviderRunInput): Promise<ProviderRunSnapshot> {
    return await this.client.mutation(prepareProviderRequestReference, this.authenticated(input));
  }

  async getProviderRequest(requestId: string): Promise<ProviderRunSnapshot | null> {
    return await this.client.query(getProviderRequestReference, this.authenticated({ requestId }));
  }

  async markProviderRequestAttempted(providerRunId: string): Promise<ProviderRunSnapshot> {
    return await this.client.mutation(markProviderRequestAttemptedReference, this.authenticated({ providerRunId }));
  }

  async recordProviderRequestExternalRun(input: {
    providerRunId: string; externalRunId: string; datasetId?: string; providerStatusRaw?: string;
  }): Promise<ProviderRunSnapshot> {
    return await this.client.mutation(recordProviderRequestExternalRunReference, this.authenticated(input));
  }

  async completeProviderRequest(input: {
    providerRunId: string; externalRunId?: string; datasetId?: string;
    actualCount: number; actualCostMicroUsd: number; providerStatusRaw?: string;
  }): Promise<ProviderRunSnapshot> {
    return await this.client.mutation(completeProviderRequestReference, this.authenticated(input));
  }

  async failProviderRequest(input: {
    providerRunId: string; errorCode: string; actualCount: number;
    actualCostMicroUsd: number; providerStatusRaw?: string; providerDiagnosticJson?: string;
  }): Promise<ProviderRunSnapshot> {
    return await this.client.mutation(failProviderRequestReference, this.authenticated(input));
  }

  async markProviderRequestNeedsReview(input: {
    providerRunId: string; reasonCode: string; providerStatusRaw?: string;
    actualCount?: number; actualCostMicroUsd?: number;
  }): Promise<ProviderRunSnapshot> {
    return await this.client.mutation(markProviderRequestNeedsReviewReference, this.authenticated(input));
  }
}

/** A saved lead to release, as Convex keeps it, with the normalized row it came from. */
export type HeldCandidate = {
  candidateId: string; sourceKey: string; codes: string[]; reason: string; sourceRowJson: string;
  /** False for a lead saved before rows were kept: its row is rebuilt from fewer fields. */
  rowSaved: boolean; apifyRunId: string; apifyDatasetId: string;
  /** A fit lead waiting for its checks, rather than an unsure lead held for a decision. */
  waiting: boolean;
};

function sourceRowJson(candidate: SourcedCandidate): { sourceRowJson?: string } {
  const json = JSON.stringify(candidate.fields);
  return json.length <= 30000 ? { sourceRowJson: json } : {};
}
