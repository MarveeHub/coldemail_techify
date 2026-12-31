import {
  boundedRequestCount,
  buildEmploymentActorInput,
  buildEnrichmentActorInput,
  buildSourceActorInput,
  buildVerificationActorInput,
  providerAffordableUnits,
  type SourceSearchCriteria,
} from "./bounded-sourcing-contracts";
import {
  deterministicBoundedRequest,
  executeBoundedApifyProvider,
  type BoundedProviderResult,
} from "./bounded-sourcing-provider";
import type { Environment } from "./config";
import type { SourcingAllowance } from "./contracts";
import type {
  ApifyBatchClient, ApifySafeDiagnostic, ProviderRunSnapshot, ProviderRunStateClient,
} from "./providers/apify";
import type { ProviderStage } from "./providers/registry";
import { approvedSourcingProvider, type SourcingEnvelope, type SourcingProviderEntry } from "./sourcing-envelope";
import type { RunCallBudget } from "./run-budget";
import { paidBatchSize } from "./lead-import";

/**
 * The bounded multi-candidate sourcing run.
 *
 * One batch moves through source, normalize, dedupe, qualify, employment validation,
 * work-email enrichment, and independent verification, persisting results and the reason
 * for every rejection, and then stops. It never uploads a lead and never touches a
 * sequencer: that is a separate decision the client has not made here.
 *
 * Two rules shape the whole design.
 *
 * The first is that the approved envelope is re-read before every provider call, and the
 * call is sized to whatever is left. A run that finds the next call would not fit stops
 * cleanly and says why, rather than making a smaller unapproved mess or a larger approved
 * one. Stopping is a normal outcome here, not a failure.
 *
 * The second is that progress lives in the database, not in this process. Every stage
 * records where it got to, so a long Actor can be started in one firing and collected in
 * another, and a duplicate firing continues the same batch instead of paying again.
 */

export class BoundedSourcingRunError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "BoundedSourcingRunError";
  }
}

/** A candidate as it stands after normalization, before any paid validation. */
export type SourcedCandidate = {
  sourceKey: string;
  sourceId: string;
  firstName: string;
  lastName: string;
  jobTitle: string;
  companyName: string;
  companyDomain: string;
  linkedinUrl: string;
  /** A work email the source already supplied, if it is usable. */
  workEmail: string | null;
  /** Everything else the mapping produced, carried through for persistence. */
  fields: Record<string, unknown>;
};

export type QualificationOutcome = {
  sourceKey: string;
  status: "qualified" | "qualified_cui_unknown" | "insufficient_evidence" | "disqualified" | "do_not_contact";
  /** Plain reason retained for every candidate, and especially every rejection. */
  reason: string;
  /**
   * Present only for `do_not_contact`, which the lead model refuses to record without
   * provenance. Sourcing can only ever produce policy provenance — a candidate the
   * reviewed qualification found already excluded — never a manual or legal decision.
   */
  suppressionSourceKey?: string;
  /** The qualifier's blocking codes for anything that did not simply fit. */
  codes?: string[];
  /** An unsure lead the client chose to include. */
  likelyFit?: boolean;
};

export type EmploymentOutcome = {
  sourceKey: string;
  /** `not_checked`: the source gave no LinkedIn link, so the job check could not run. */
  status: "confirmed" | "not_checked" | "mismatch" | "unresolved" | "error";
  reason: string;
  firstNameTrusted?: boolean;
  currentJobTitle?: string;
  currentCompanyName?: string;
  currentCompanyDomain?: string;
  currentCompanyLinkedinUrl?: string;
  employmentEvidenceKey?: string;
};

export type EnrichmentOutcome = {
  sourceKey: string;
  email: string | null;
  reason: string;
};

export type VerificationOutcome = {
  sourceKey: string;
  email: string;
  classification: "safe" | "risky" | "invalid" | "unknown";
  providerStatusRaw: string;
  reason: string;
};

/**
 * The data steps, kept behind an interface so this file owns only the bounds and the
 * ordering. The default implementation delegates to the campaign's reviewed normalization
 * and qualification contracts rather than reimplementing them here.
 */
export interface BoundedSourcingProcessors {
  normalize(input: {
    items: Array<Record<string, unknown>>;
    provider: SourcingProviderEntry;
    externalRunId: string;
    datasetId: string;
  }): Promise<SourcedCandidate[]>;
  qualify(candidates: SourcedCandidate[]): Promise<QualificationOutcome[]>;
  validateEmployment(input: {
    candidates: SourcedCandidate[];
    items: Array<Record<string, unknown>>;
    provider: SourcingProviderEntry;
    externalRunId: string;
  }): Promise<EmploymentOutcome[]>;
  /** Record on each lead's row that its job was not checked, at the company its source named. */
  markJobNotChecked?(outcomes: EmploymentOutcome[]): void;
  normalizeEnrichment(input: {
    candidates: SourcedCandidate[];
    items: Array<Record<string, unknown>>;
    externalRunId: string;
    datasetId: string;
  }): Promise<EnrichmentOutcome[]>;
  normalizeVerification(input: {
    emails: Array<{ sourceKey: string; email: string }>;
    items: Array<Record<string, unknown>>;
  }): Promise<VerificationOutcome[]>;
}

/** The bounded persistence surface. Nothing here can upload, activate, or send. */
export interface BoundedSourcingPersistence {
  /**
   * People this campaign already holds under another source key, matched by LinkedIn
   * profile and by email. Returns each candidate's source key mapped to the earlier one.
   * The same person from a CSV and from a lead search is one person.
   */
  findSourcedPeople?(candidates: SourcedCandidate[]): Promise<Map<string, string>>;
  importCandidates(candidates: SourcedCandidate[], provenance: {
    externalRunId: string; datasetId: string;
  }): Promise<Map<string, string>>;
  recordQualification(rows: Array<{ candidateId: string; outcome: QualificationOutcome }>): Promise<void>;
  recordEmployment(rows: Array<{
    candidateId: string; outcome: EmploymentOutcome; validatedAt: number;
  }>): Promise<void>;
  recordVerification(input: {
    providerRunId: string;
    rows: Array<{ candidateId: string; outcome: VerificationOutcome; verifiedAt: number }>;
  }): Promise<void>;
}

/** The durable batch record this run reads and advances. */
export interface BoundedSourcingBatchState {
  getBatch(batchKey: string): Promise<{
    batchId: string; stage: BatchStage; status: BatchStatus;
    requestedCandidateCap: number; providedSourceKeys?: string[] | null;
  } | null>;
  open(input: { batchKey: string; requestedCandidateCap: number; providedSourceKeys?: string[] }): Promise<{
    batchId: string; reattached: boolean; stage: BatchStage; status: BatchStatus;
    requestedCandidateCap: number;
  }>;
  advance(input: {
    batchId: string; stage: BatchStage; status: BatchStatus;
    counters?: Partial<BatchCounters>; stoppedReason?: string;
  }): Promise<void>;
}

export type BatchStage =
  | "sourcing" | "normalizing" | "qualifying" | "employment_validation"
  | "email_enrichment" | "email_verification" | "persisting" | "complete";
export type BatchStatus = "in_progress" | "complete" | "stopped" | "failed";

export type BatchCounters = {
  sourcedCount: number;
  normalizedCount: number;
  duplicateCount: number;
  qualifiedCount: number;
  employmentConfirmedCount: number;
  enrichedCount: number;
  verifiedCount: number;
  /** Distinct current-company domains among safe people in this batch. */
  safeCompanyCount?: number;
  rejectedCount: number;
  /** Unsure leads held for the client's decision; never counted as rejected. */
  heldCount?: number;
  /** Leads kept with their job not confirmed. */
  jobNotCheckedCount?: number;
  /** Fit leads this batch had no room to check; the next run checks them first. */
  waitingCount?: number;
  persistedCount: number;
};

export type BoundedSourcingResult = {
  batchKey: string;
  batchId: string;
  status: "complete" | "checkpoint_complete" | "in_progress" | "stopped" | "failed";
  /** Where it stopped, in terms a person can act on. */
  reason?: string;
  /**
   * The internal code for why it stopped, kept alongside the client wording so scheduled
   * runs and later agent sessions can identify the exact gate that ended the work.
   */
  stoppedReason?: string;
  /** Safe provider details that the agent may show when the client must act. */
  providerDiagnostic?: ApifySafeDiagnostic;
  stage: BatchStage;
  counters: BatchCounters;
  /** Every candidate that did not survive, with why. */
  rejections: Array<{ sourceKey: string; reason: string }>;
  /** Unsure leads held for the client's decision, with the reason codes they are grouped by. */
  held?: Array<{ sourceKey: string; reason: string; codes: string[] }>;
  sourceReceipt?: { externalRunId: string; datasetId: string; savedCount: number };
};

/**
 * Plain wording for a provider failure at a dispatch stage.
 *
 * A client needs to know whether the search failed on their side or the service's, and a generic
 * "contact support" for every case hides that. Anything unmapped keeps the generic line rather
 * than inventing an explanation.
 */
function providerFailureMessage(
  reason: string | undefined,
  stageLabel: string,
  diagnostic?: ApifySafeDiagnostic,
): string {
  if (diagnostic?.errorType === "full-permission-actor-not-approved" && diagnostic.approvalUrl) {
    return `Apify needs your one-time approval before the ${stageLabel} can run. Open ${diagnostic.approvalUrl}, approve the Actor permissions, then tell me when it is done.`;
  }
  // Free-plan limits arrive as a refusal in the dataset: the lead finder refuses API runs, and
  // Harvest stops above 10 profiles. Both read "free" with "plan" or "users".
  if (reason === "apify_provider_error_dataset" && /\bfree\b.*\b(plan|users?)\b/i.test(diagnostic?.message ?? "")) {
    return `Apify's free plan does not allow the ${stageLabel} the agent runs. Apify said: "${diagnostic?.message}" Nothing more was collected. Choose a paid plan in Apify (SOP Part 3, Step 16), then tell me when it is done.`;
  }
  if (reason === "apify_provider_error_dataset") {
    return `The ${stageLabel} service returned an error instead of results, so nothing was collected.`;
  }
  if (reason === "apify_actor_forbidden" || reason === "apify_authentication_failed") {
    return `We do not currently have access to the ${stageLabel} service for this campaign.`;
  }
  if (reason === "apify_usage_ambiguous") {
    return `The ${stageLabel} service did not report what it did, so this needs a person to check it.`;
  }
  return `The ${stageLabel} could not be completed. Your coding agent can find out why.`;
}

const EMPTY_COUNTERS: BatchCounters = {
  sourcedCount: 0, normalizedCount: 0, duplicateCount: 0, qualifiedCount: 0,
  employmentConfirmedCount: 0, enrichedCount: 0, verifiedCount: 0,
  safeCompanyCount: 0,
  rejectedCount: 0, heldCount: 0, persistedCount: 0,
};

function emailDomain(value: string | null): string {
  return usableWorkEmail(value)?.split("@")[1] ?? "";
}

function usableWorkEmail(value: string | null): string | null {
  if (!value) return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/**
 * Candidates the batch has not already seen.
 *
 * Deduplicated on the source's own key, on the normalized work email, and on the profile
 * URL, because the same person reached through two searches is one person and must not be
 * paid for, validated, or contacted twice.
 */
export function dedupeCandidates(candidates: SourcedCandidate[]): {
  unique: SourcedCandidate[];
  duplicates: Array<{ sourceKey: string; reason: string }>;
} {
  const seenKeys = new Set<string>();
  const seenEmails = new Set<string>();
  const seenProfiles = new Set<string>();
  const unique: SourcedCandidate[] = [];
  const duplicates: Array<{ sourceKey: string; reason: string }> = [];
  for (const candidate of candidates) {
    const key = candidate.sourceKey.trim().toLowerCase();
    const email = usableWorkEmail(candidate.workEmail);
    const profile = candidate.linkedinUrl.trim().toLowerCase().replace(/\/$/, "");
    if (seenKeys.has(key)) {
      duplicates.push({ sourceKey: candidate.sourceKey, reason: "Already found earlier in this search." });
      continue;
    }
    if (email && seenEmails.has(email)) {
      duplicates.push({ sourceKey: candidate.sourceKey, reason: "The same work email was already found for this search." });
      continue;
    }
    if (profile && seenProfiles.has(profile)) {
      duplicates.push({ sourceKey: candidate.sourceKey, reason: "The same person was already found for this search." });
      continue;
    }
    seenKeys.add(key);
    if (email) seenEmails.add(email);
    if (profile) seenProfiles.add(profile);
    unique.push(candidate);
  }
  return { unique, duplicates };
}

type Allowance = Extract<SourcingAllowance, { approved: true }>;

/**
 * Whether one more provider call fits inside the approved envelope, and how large it may
 * be. Consulted before every dispatch; a `false` here is a clean stop, never a smaller
 * unapproved call.
 */
function roomForCall(
  allowance: Allowance,
  provider: SourcingProviderEntry,
  wanted: number,
  stage: ProviderStage,
): { ok: true; requestedCount: number } | { ok: false; reason: string } {
  if (allowance.remainingDispatches < 1) {
    return { ok: false, reason: "The approved number of search calls for this campaign has been used up." };
  }
  const ceilingMicroUsd = Math.round(provider.costCeilingUsdPerCall * 1_000_000);
  if (allowance.remainingMicroUsd < ceilingMicroUsd) {
    return {
      ok: false,
      reason: allowance.limitedBy === "weekly"
        ? "This week's lead-search budget is used. The search carries on from here as older spending drops out of the last 7 days."
        : "There is not enough of the approved budget left for the next step of the search.",
    };
  }
  // Only the sourcing stage consumes the candidate allowance: the later stages work on
  // candidates that were already counted when they were sourced.
  const remainingCandidates = stage === "source_leads" ? allowance.remainingCandidates : wanted;
  const requestedCount = boundedRequestCount({
    stage,
    wanted,
    providerMaxRecords: providerAffordableUnits(
      provider.actorId,
      provider.costCeilingUsdPerCall,
      provider.maxRecordsPerCall,
      stage,
    ),
    remainingCandidates,
  });
  if (requestedCount < 1) {
    return { ok: false, reason: "The approved number of leads for this campaign has been reached." };
  }
  return { ok: true, requestedCount };
}

export type BoundedSourcingRunOptions = {
  environment: Environment;
  campaignSlug: string;
  envelope: SourcingEnvelope;
  criteria: SourceSearchCriteria;
  /** Deterministic, so a duplicate firing continues this batch rather than opening another. */
  batchKey: string;
  /** How many candidates this batch would like, before any bound is applied. */
  batchTarget: number;
  budget: RunCallBudget;
  providerState: ProviderRunStateClient;
  apify: ApifyBatchClient;
  processors: BoundedSourcingProcessors;
  persistence: BoundedSourcingPersistence;
  batchState: BoundedSourcingBatchState;
  allowance(): Promise<SourcingAllowance>;
  pollSliceMs?: number;
  /**
   * Leads that do not come from a paid search: normalized rows from the client's own file
   * (`import`), or unsure leads the client has now released (`held`, with their saved ids).
   */
  providedLeads?: {
    kind: "import" | "held";
    candidates: SourcedCandidate[];
    externalRunId: string;
    datasetId: string;
    candidateIds?: Map<string, string>;
  };
  /** Stop successfully after the source dataset is normalized and saved to Convex. */
  sourceCheckpointOnly?: boolean;
  /** Measure verification yield without keeping leads or crossing the approved lead cap. */
  verificationCheckpointOnly?: boolean;
  now?: () => number;
};

function stageProvider(envelope: SourcingEnvelope, stage: ProviderStage): SourcingProviderEntry {
  const plan = envelope.stages[stage];
  if (!plan) throw new BoundedSourcingRunError("sourcing_stage_not_approved");
  // The preferred provider only. A substitute is never reached automatically here: an
  // approved fallback still requires its own dispatch decision, which this run does not make.
  return approvedSourcingProvider(envelope, stage, plan.preferred.providerKey);
}

export function candidatesFromStoredSnapshot(
  candidates: SourcedCandidate[],
  stored: ProviderRunSnapshot,
  stage: ProviderStage,
): SourcedCandidate[] {
  const keys = stored.candidateSourceKeys;
  if (!keys || keys.length !== stored.requestedCount) {
    throw new BoundedSourcingRunError(
      "sourcing_stage_snapshot_missing",
      `The saved ${stage} request does not contain its candidate snapshot.`,
    );
  }
  const byKey = new Map(candidates.map((candidate) => [candidate.sourceKey, candidate]));
  const frozen = keys.map((key) => byKey.get(key));
  if (frozen.some((candidate) => candidate === undefined)) {
    throw new BoundedSourcingRunError(
      "sourcing_stage_snapshot_candidate_missing",
      `The saved ${stage} candidate snapshot cannot be reconstructed.`,
    );
  }
  return frozen as SourcedCandidate[];
}

export async function runBoundedSourcing(options: BoundedSourcingRunOptions): Promise<BoundedSourcingResult> {
  const now = options.now ?? Date.now;
  const counters: BatchCounters = { ...EMPTY_COUNTERS };
  const rejections: Array<{ sourceKey: string; reason: string }> = [];
  // Unsure leads: kept, grouped by reason, and held for the client's decision.
  const held: Array<{ sourceKey: string; reason: string; codes: string[] }> = [];

  const firstAllowance = await options.allowance();
  if (!firstAllowance.approved) {
    throw new BoundedSourcingRunError(
      "sourcing_not_approved",
      "This campaign's lead search has not been approved, so nothing can be searched for yet.",
    );
  }
  const sourceProvider = stageProvider(options.envelope, "source_leads");
  const existingBatch = await options.batchState.getBatch(options.batchKey);
  if (options.verificationCheckpointOnly && (!existingBatch || existingBatch.status !== "in_progress"
    || existingBatch.stage === "sourcing" || existingBatch.stage === "normalizing")) {
    throw new BoundedSourcingRunError(
      "verification_source_checkpoint_missing",
      "The saved source checkpoint is not ready for a verification-only pilot.",
    );
  }
  if (existingBatch?.status === "complete") {
    return {
      batchKey: options.batchKey, batchId: existingBatch.batchId, status: "complete",
      stage: "complete", counters, rejections, held,
    };
  }
  // Leads already in hand do not use the search allowance; their batch holds exactly them.
  const availableOpenCap = options.providedLeads ? Math.max(1, options.providedLeads.candidates.length) : boundedRequestCount({
    stage: "source_leads",
    wanted: options.batchTarget,
    providerMaxRecords: providerAffordableUnits(
      sourceProvider.actorId,
      sourceProvider.costCeilingUsdPerCall,
      sourceProvider.maxRecordsPerCall,
    ),
    remainingCandidates: firstAllowance.remainingCandidates,
  });
  if (!existingBatch && availableOpenCap < 1) {
    // Nothing left to search for. Reported as a clean stop rather than an error, because
    // reaching an approved limit is the system working.
    const batch = await options.batchState.open({
      batchKey: options.batchKey, requestedCandidateCap: 1,
    });
    await options.batchState.advance({
      batchId: batch.batchId, stage: batch.stage, status: "stopped",
      stoppedReason: "candidate_allowance_exhausted",
    });
    return {
      batchKey: options.batchKey, batchId: batch.batchId, status: "stopped",
      reason: "The approved number of leads for this campaign has been reached.",
      stoppedReason: "candidate_allowance_exhausted",
      stage: batch.stage, counters, rejections, held,
    };
  }

  // A batch fixes its candidate cap when it opens. Re-entry must use that original cap
  // so it can find the exact deterministic provider request already paid for.
  const openCap = existingBatch?.requestedCandidateCap ?? availableOpenCap;
  const batch = await options.batchState.open({
    batchKey: options.batchKey, requestedCandidateCap: openCap,
    ...(options.providedLeads
      ? { providedSourceKeys: options.providedLeads.candidates.map((candidate) => candidate.sourceKey) } : {}),
  });
  if (batch.status === "complete") {
    return {
      batchKey: options.batchKey, batchId: batch.batchId, status: "complete",
      stage: "complete", counters, rejections, held,
    };
  }

  const stop = async (
    stage: BatchStage,
    reason: string,
    clientReason: string,
    providerDiagnostic?: ApifySafeDiagnostic,
  ): Promise<BoundedSourcingResult> => {
    await options.batchState.advance({
      batchId: batch.batchId, stage, status: "stopped", counters, stoppedReason: reason,
    });
    return {
      batchKey: options.batchKey, batchId: batch.batchId, status: "stopped",
      reason: clientReason, stoppedReason: reason, stage, counters, rejections, held,
      ...(providerDiagnostic ? { providerDiagnostic } : {}),
    };
  };
  const waiting = async (stage: BatchStage): Promise<BoundedSourcingResult> => {
    await options.batchState.advance({
      batchId: batch.batchId, stage, status: "in_progress", counters,
    });
    return {
      batchKey: options.batchKey, batchId: batch.batchId, status: "in_progress",
      reason: "The search is still running. It will carry on from here next time.",
      stage, counters, rejections, held,
    };
  };

  /** Dispatch one stage, claiming the in-process budget and the envelope first. */
  const dispatch = async (input: {
    stage: ProviderStage;
    provider: SourcingProviderEntry;
    subjectKey: string;
    actorInput: Record<string, unknown>;
    requestedCount: number;
    candidateSourceKeys?: string[];
  }): Promise<BoundedProviderResult> => {
    options.budget.reserve(input.stage);
    const reservation = options.budget.reserveCost(
      input.stage, Math.round(input.provider.costCeilingUsdPerCall * 1_000_000),
    );
    const result = await executeBoundedApifyProvider({
      environment: options.environment,
      campaignSlug: options.campaignSlug,
      batchKey: options.batchKey,
      stage: input.stage,
      provider: input.provider,
      subjectKey: input.subjectKey,
      actorInput: input.actorInput,
      requestedCount: input.requestedCount,
      ...(input.candidateSourceKeys === undefined ? {} : { candidateSourceKeys: input.candidateSourceKeys }),
      state: options.providerState,
      apify: options.apify,
      ...(options.pollSliceMs === undefined ? {} : { pollSliceMs: options.pollSliceMs }),
    });
    // An unfinished run has not resolved its cost, so the full ceiling stays committed.
    if (result.status !== "in_progress") {
      options.budget.settleCost(reservation, "actualCostMicroUsd" in result ? result.actualCostMicroUsd : null);
    }
    return result;
  };

  const storedRequestFor = async (input: {
    stage: ProviderStage;
    provider: SourcingProviderEntry;
    actorInput: Record<string, unknown>;
    requestedCount: number;
  }): Promise<ProviderRunSnapshot | null> => {
    const identity = deterministicBoundedRequest({
      environment: options.environment,
      campaignSlug: options.campaignSlug,
      batchKey: options.batchKey,
      stage: input.stage,
      providerKey: input.provider.providerKey,
      subjectKey: "batch",
      actorId: input.provider.actorId,
      buildId: input.provider.buildId,
      actorInput: input.actorInput,
      recordCap: input.provider.maxRecordsPerCall,
      costCapMicroUsd: Math.round(input.provider.costCeilingUsdPerCall * 1_000_000),
      requestedCount: input.requestedCount,
    });
    return await options.providerState.getProviderRequest(identity.requestId);
  };

  // ---- Source -------------------------------------------------------------------
  // Leads from the client's own file, or unsure leads the client released, skip the paid
  // search: they are already in hand.
  const provided = options.providedLeads;
  const noneNew = provided?.kind === "import" ? "The file had no new leads."
    : provided?.kind === "held" ? "None of the held leads can go ahead yet."
      : "The search returned no new leads this time.";
  let normalized: SourcedCandidate[];
  let receipt: { externalRunId: string; datasetId: string };
  if (provided) {
    counters.sourcedCount = provided.candidates.length;
    normalized = provided.candidates;
    receipt = { externalRunId: provided.externalRunId, datasetId: provided.datasetId };
  } else {
    const sourceActorInput = buildSourceActorInput({
      criteria: options.criteria,
      fetchCount: batch.requestedCandidateCap,
    });
    const sourceIdentity = deterministicBoundedRequest({
      environment: options.environment,
      campaignSlug: options.campaignSlug,
      batchKey: options.batchKey,
      stage: "source_leads",
      providerKey: sourceProvider.providerKey,
      subjectKey: "batch",
      actorId: sourceProvider.actorId,
      buildId: sourceProvider.buildId,
      actorInput: sourceActorInput,
      recordCap: sourceProvider.maxRecordsPerCall,
      costCapMicroUsd: Math.round(sourceProvider.costCeilingUsdPerCall * 1_000_000),
      requestedCount: batch.requestedCandidateCap,
    });
    const storedSourceRequest = await options.providerState.getProviderRequest(sourceIdentity.requestId);
    const sourceRoom = storedSourceRequest
      ? { ok: true as const, requestedCount: batch.requestedCandidateCap }
      : roomForCall(firstAllowance, sourceProvider, batch.requestedCandidateCap, "source_leads");
    if (!sourceRoom.ok) return await stop("sourcing", "envelope_exhausted", sourceRoom.reason);
    const sourced = await dispatch({
      stage: "source_leads",
      provider: sourceProvider,
      subjectKey: "batch",
      // fetch_count comes from the bound, never from the provider's own default.
      actorInput: sourceActorInput,
      requestedCount: sourceRoom.requestedCount,
    });
    if (sourced.status === "in_progress") return await waiting("sourcing");
    if (sourced.status !== "complete") {
      return await stop(
        "sourcing", sourced.reason, providerFailureMessage(sourced.reason, "lead search", sourced.diagnostic),
        sourced.diagnostic,
      );
    }
    counters.sourcedCount = sourced.items.length;

    // ---- Normalize ----------------------------------------------------------------
    normalized = await options.processors.normalize({
      items: sourced.items, provider: sourceProvider,
      externalRunId: sourced.externalRunId, datasetId: sourced.datasetId,
    });
    receipt = { externalRunId: sourced.externalRunId, datasetId: sourced.datasetId };
  }
  counters.normalizedCount = normalized.length;

  // ---- Dedupe and save ----------------------------------------------------------
  let candidateIds: Map<string, string>;
  let fresh: SourcedCandidate[];
  if (provided?.kind === "held") {
    // Released leads are already saved in the campaign; they are qualified again under the
    // client's decisions, not imported a second time.
    candidateIds = provided.candidateIds ?? new Map<string, string>();
    fresh = normalized.filter((candidate) => candidateIds.has(candidate.sourceKey));
  } else {
    const { unique, duplicates } = dedupeCandidates(normalized);
    counters.duplicateCount = duplicates.length;
    rejections.push(...duplicates);
    if (unique.length === 0) {
      counters.rejectedCount = rejections.length - counters.duplicateCount;
      return await stop("normalizing", "no_new_candidates", noneNew);
    }
    const known = await options.persistence.findSourcedPeople?.(unique) ?? new Map<string, string>();
    const crossSource = unique.filter((candidate) => {
      const earlier = known.get(candidate.sourceKey);
      return earlier !== undefined && earlier !== candidate.sourceKey;
    });
    for (const candidate of crossSource) {
      rejections.push({ sourceKey: candidate.sourceKey, reason: "Already in your campaign from another source." });
    }
    counters.duplicateCount += crossSource.length;
    const newPeople = unique.filter((candidate) => !crossSource.includes(candidate));
    if (newPeople.length === 0) {
      counters.rejectedCount = rejections.length - counters.duplicateCount;
      return await stop("normalizing", "no_new_candidates", noneNew);
    }
    candidateIds = await options.persistence.importCandidates(newPeople, {
      externalRunId: receipt.externalRunId, datasetId: receipt.datasetId,
    });
    fresh = newPeople.filter((candidate) => candidateIds.has(candidate.sourceKey));
    const seenEarlier = newPeople.filter((candidate) => !candidateIds.has(candidate.sourceKey));
    for (const candidate of seenEarlier) {
      rejections.push({ sourceKey: candidate.sourceKey, reason: "Already found in an earlier search batch." });
    }
    counters.duplicateCount += seenEarlier.length;
    counters.persistedCount = candidateIds.size;
  }
  const sourceReceipt = { ...receipt, savedCount: candidateIds.size };
  if (fresh.length === 0) {
    counters.rejectedCount = rejections.length - counters.duplicateCount;
    return await stop("normalizing", "no_new_candidates", noneNew);
  }
  if (options.sourceCheckpointOnly) {
    await options.batchState.advance({
      batchId: batch.batchId, stage: "qualifying", status: "in_progress", counters,
    });
    return {
      batchKey: options.batchKey, batchId: batch.batchId, status: "checkpoint_complete",
      reason: "The lead search finished and its results were saved.",
      stage: "qualifying", counters, rejections, held, sourceReceipt,
    };
  }

  // ---- Qualify -------------------------------------------------------------------
  const qualification = await options.processors.qualify(fresh);
  await options.persistence.recordQualification(qualification.flatMap((outcome) => {
    const candidateId = candidateIds.get(outcome.sourceKey);
    return candidateId ? [{ candidateId, outcome }] : [];
  }));
  const qualified = fresh.filter((candidate) => {
    const outcome = qualification.find((entry) => entry.sourceKey === candidate.sourceKey);
    if (!outcome) {
      rejections.push({ sourceKey: candidate.sourceKey, reason: "No qualification result was produced." });
      return false;
    }
    if (outcome.status === "qualified" || outcome.status === "qualified_cui_unknown") return true;
    if (outcome.status === "insufficient_evidence") {
      held.push({ sourceKey: candidate.sourceKey, reason: outcome.reason, codes: outcome.codes ?? [] });
      return false;
    }
    rejections.push({ sourceKey: candidate.sourceKey, reason: outcome.reason });
    return false;
  });
  counters.qualifiedCount = qualified.length;
  counters.heldCount = held.length;
  counters.rejectedCount = rejections.length - counters.duplicateCount;
  if (qualified.length === 0) {
    return await stop("qualifying", "no_qualified_candidates", held.length > 0
      ? `None of the leads found this time were a clear fit. ${held.length} are unsure and held for your decision.`
      : "None of the leads found this time were a fit.");
  }

  // ---- Room ----------------------------------------------------------------------
  // Each paid check takes a limited number of people per call. Fit leads beyond what one call
  // of every check takes are not left behind: they stay saved as waiting, and the next run
  // checks them before it buys a new search.
  const working = qualified.slice(0, paidBatchSize(options.envelope));
  counters.waitingCount = qualified.length - working.length;

  // ---- Employment validation ----------------------------------------------------
  // A lead the source gave no LinkedIn link cannot have its job checked. It is not dropped:
  // it continues as "job not confirmed", at the company the source named, and the email
  // check still decides whether it is usable.
  const unlinked = working.filter((candidate) => !candidate.linkedinUrl.trim());
  let current = working.filter((candidate) => candidate.linkedinUrl.trim());
  const unchecked: SourcedCandidate[] = [];
  if (unlinked.length > 0) {
    const validatedAt = now();
    const outcomes: EmploymentOutcome[] = [];
    for (const candidate of unlinked) {
      const domain = candidate.companyDomain || emailDomain(candidate.workEmail);
      if (!candidate.companyName.trim() || !domain) {
        const reason = "There is no LinkedIn link to check their job, and no company name and website to go by.";
        rejections.push({ sourceKey: candidate.sourceKey, reason });
        // Recorded, so the lead is settled and never released again as waiting.
        outcomes.push({ sourceKey: candidate.sourceKey, status: "unresolved", reason });
        continue;
      }
      outcomes.push({
        sourceKey: candidate.sourceKey, status: "not_checked",
        reason: "Job not confirmed: the source had no LinkedIn link.",
        ...(candidate.jobTitle ? { currentJobTitle: candidate.jobTitle } : {}),
        currentCompanyName: candidate.companyName, currentCompanyDomain: domain,
        employmentEvidenceKey: `source:${candidate.sourceKey}`,
      });
      unchecked.push({ ...candidate, companyDomain: domain });
    }
    options.processors.markJobNotChecked?.(outcomes.filter((outcome) => outcome.status === "not_checked"));
    await options.persistence.recordEmployment(outcomes.flatMap((outcome) => {
      const candidateId = candidateIds.get(outcome.sourceKey);
      return candidateId ? [{ candidateId, outcome, validatedAt }] : [];
    }));
    counters.jobNotCheckedCount = unchecked.length;
  }
  const employmentPlan = options.envelope.stages.employment_validation;
  if (employmentPlan && current.length > 0) {
    const provider = stageProvider(options.envelope, "employment_validation");
    const allowance = await options.allowance();
    if (!allowance.approved) return await stop("employment_validation", "envelope_unreadable", "The approved lead-search limits could not be read.");
    const proposedInput = buildEmploymentActorInput({
      profileUrls: current.map((candidate) => candidate.linkedinUrl),
    });
    const stored = await storedRequestFor({
      stage: "employment_validation", provider, actorInput: proposedInput, requestedCount: current.length,
    });
    const frozen = stored ? candidatesFromStoredSnapshot(current, stored, "employment_validation") : null;
    const room = stored
      ? { ok: true as const, requestedCount: stored.requestedCount }
      : roomForCall(allowance, provider, current.length, "employment_validation");
    if (!room.ok) return await stop("employment_validation", "envelope_exhausted", room.reason);
    const batchCandidates = frozen ?? current.slice(0, room.requestedCount);
    const result = await dispatch({
      stage: "employment_validation",
      provider,
      subjectKey: "batch",
      actorInput: buildEmploymentActorInput({
        profileUrls: batchCandidates.map((candidate) => candidate.linkedinUrl),
      }),
      requestedCount: room.requestedCount,
      candidateSourceKeys: batchCandidates.map((candidate) => candidate.sourceKey),
    });
    if (result.status === "in_progress") return await waiting("employment_validation");
    if (result.status !== "complete") {
      return await stop(
        "employment_validation", result.reason, providerFailureMessage(result.reason, "job check", result.diagnostic),
        result.diagnostic,
      );
    }
    const outcomes = await options.processors.validateEmployment({
      candidates: batchCandidates, items: result.items, provider, externalRunId: result.externalRunId,
    });
    const validatedAt = now();
    await options.persistence.recordEmployment(outcomes.flatMap((outcome) => {
      const candidateId = candidateIds.get(outcome.sourceKey);
      return candidateId ? [{ candidateId, outcome, validatedAt }] : [];
    }));
    current = batchCandidates.filter((candidate) => {
      const outcome = outcomes.find((entry) => entry.sourceKey === candidate.sourceKey);
      if (outcome?.status === "confirmed") return true;
      if (outcome?.status === "not_checked") {
        // Found only by company name: kept with the job not confirmed, at the source's company.
        unchecked.push({ ...candidate, companyDomain: outcome.currentCompanyDomain ?? candidate.companyDomain });
        counters.jobNotCheckedCount = unchecked.length;
        return false;
      }
      rejections.push({
        sourceKey: candidate.sourceKey,
        reason: outcome?.reason ?? "Their current job could not be confirmed.",
      });
      return false;
    }).map((candidate) => {
      const outcome = outcomes.find((entry) => entry.sourceKey === candidate.sourceKey);
      return outcome?.currentCompanyDomain
        ? { ...candidate, companyDomain: outcome.currentCompanyDomain }
        : candidate;
    });
    counters.employmentConfirmedCount = current.length;
    counters.rejectedCount = rejections.length - counters.duplicateCount;
  }
  current = [...current, ...unchecked];
  counters.rejectedCount = rejections.length - counters.duplicateCount;
  if (current.length === 0) {
    return await stop("employment_validation", "no_confirmed_employment", "None of the leads found this time could be confirmed at their company.");
  }

  // ---- Work-email enrichment, only where one is actually missing -----------------
  const emails = new Map<string, string>();
  for (const candidate of current) {
    const email = usableWorkEmail(candidate.workEmail);
    if (email) emails.set(candidate.sourceKey, email);
  }
  // The email lookup works from a LinkedIn profile, so a lead with neither cannot get one.
  for (const candidate of current) {
    if (!emails.has(candidate.sourceKey) && !candidate.linkedinUrl.trim()) {
      rejections.push({ sourceKey: candidate.sourceKey, reason: "No work email, and no LinkedIn link to look one up." });
    }
  }
  const missing = current.filter((candidate) => !emails.has(candidate.sourceKey) && candidate.linkedinUrl.trim());
  counters.rejectedCount = rejections.length - counters.duplicateCount;
  if (missing.length > 0 && options.verificationCheckpointOnly) {
    // This pilot approves checking source-supplied addresses, not a surprise email-finder run.
    for (const candidate of missing) {
      rejections.push({ sourceKey: candidate.sourceKey, reason: "No source-supplied work email was available for this verification pilot." });
    }
  }
  if (missing.length > 0 && !options.verificationCheckpointOnly) {
    const enrichmentPlan = options.envelope.stages.email_enrichment;
    if (!enrichmentPlan) {
      // No enrichment was approved, so a missing email is a rejection rather than a call.
      for (const candidate of missing) {
        rejections.push({ sourceKey: candidate.sourceKey, reason: "No work email was found for them." });
      }
    } else {
      const provider = stageProvider(options.envelope, "email_enrichment");
      const allowance = await options.allowance();
      if (!allowance.approved) return await stop("email_enrichment", "envelope_unreadable", "The approved lead-search limits could not be read.");
      const proposedInput = buildEnrichmentActorInput({
        profileUrls: missing.map((candidate) => candidate.linkedinUrl),
      });
      const stored = await storedRequestFor({
        stage: "email_enrichment", provider, actorInput: proposedInput, requestedCount: missing.length,
      });
      const frozen = stored ? candidatesFromStoredSnapshot(current, stored, "email_enrichment") : null;
      const room = stored
        ? { ok: true as const, requestedCount: stored.requestedCount }
        : roomForCall(allowance, provider, missing.length, "email_enrichment");
      if (!room.ok) return await stop("email_enrichment", "envelope_exhausted", room.reason);
      const targets = frozen ?? missing.slice(0, room.requestedCount);
      const result = await dispatch({
        stage: "email_enrichment",
        provider,
        subjectKey: "batch",
        actorInput: buildEnrichmentActorInput({
          profileUrls: targets.map((candidate) => candidate.linkedinUrl),
        }),
        requestedCount: room.requestedCount,
        candidateSourceKeys: targets.map((candidate) => candidate.sourceKey),
      });
      if (result.status === "in_progress") return await waiting("email_enrichment");
      if (result.status !== "complete") {
        return await stop(
          "email_enrichment", result.reason, providerFailureMessage(result.reason, "email lookup", result.diagnostic),
          result.diagnostic,
        );
      }
      const outcomes = await options.processors.normalizeEnrichment({
        candidates: targets, items: result.items,
        externalRunId: result.externalRunId, datasetId: result.datasetId,
      });
      for (const candidate of targets) {
        const outcome = outcomes.find((entry) => entry.sourceKey === candidate.sourceKey);
        const email = usableWorkEmail(outcome?.email ?? null);
        if (email) emails.set(candidate.sourceKey, email);
        else {
          rejections.push({
            sourceKey: candidate.sourceKey,
            reason: outcome?.reason ?? "No work email could be found for them.",
          });
        }
      }
      counters.enrichedCount = targets.filter((candidate) => emails.has(candidate.sourceKey)).length;
    }
    // Anyone beyond what the enrichment call could cover keeps their place for a later
    // batch rather than being silently dropped or silently charged for.
    counters.rejectedCount = rejections.length - counters.duplicateCount;
  }

  const verifiable = current.filter((candidate) => emails.has(candidate.sourceKey));
  if (verifiable.length === 0) {
    return await stop("email_enrichment", "no_work_emails", "No usable work emails were found for the leads in this batch.");
  }

  // ---- Independent verification -------------------------------------------------
  const verificationPlan = options.envelope.stages.email_verification;
  if (!verificationPlan) {
    return await stop("email_verification", "verification_not_approved", "Email checking is not part of the approved search, so no leads can be confirmed as usable.");
  }
  const verifyProvider = stageProvider(options.envelope, "email_verification");
  const verifyAllowance = await options.allowance();
  if (!verifyAllowance.approved) return await stop("email_verification", "envelope_unreadable", "The approved lead-search limits could not be read.");
  const proposedVerificationInput = buildVerificationActorInput({
    actorId: verifyProvider.actorId,
    emails: verifiable.map((candidate) => emails.get(candidate.sourceKey) as string),
  });
  const storedVerification = await storedRequestFor({
    stage: "email_verification", provider: verifyProvider,
    actorInput: proposedVerificationInput, requestedCount: verifiable.length,
  });
  const frozenVerification = storedVerification
    ? candidatesFromStoredSnapshot(current, storedVerification, "email_verification")
    : null;
  if (frozenVerification?.some((candidate) => !emails.has(candidate.sourceKey))) {
    throw new BoundedSourcingRunError(
      "sourcing_stage_snapshot_email_missing",
      "The saved email-verification snapshot cannot be reconstructed.",
    );
  }
  const verifyRoom = storedVerification
    ? { ok: true as const, requestedCount: storedVerification.requestedCount }
    : roomForCall(verifyAllowance, verifyProvider, verifiable.length, "email_verification");
  if (!verifyRoom.ok) return await stop("email_verification", "envelope_exhausted", verifyRoom.reason);
  const verifyTargets = frozenVerification ?? verifiable.slice(0, verifyRoom.requestedCount);
  const verification = await dispatch({
    stage: "email_verification",
    provider: verifyProvider,
    subjectKey: "batch",
    actorInput: buildVerificationActorInput({
      actorId: verifyProvider.actorId,
      emails: verifyTargets.map((candidate) => emails.get(candidate.sourceKey) as string),
    }),
    requestedCount: verifyRoom.requestedCount,
    candidateSourceKeys: verifyTargets.map((candidate) => candidate.sourceKey),
  });
  if (verification.status === "in_progress") return await waiting("email_verification");
  if (verification.status !== "complete") {
    return await stop(
      "email_verification",
      verification.reason,
      providerFailureMessage(verification.reason, "email check", verification.diagnostic),
      verification.diagnostic,
    );
  }
  const verified = await options.processors.normalizeVerification({
    emails: verifyTargets.map((candidate) => ({
      sourceKey: candidate.sourceKey, email: emails.get(candidate.sourceKey) as string,
    })),
    items: verification.items,
  });
  const verifiedAt = now();
  const safe = verified.filter((outcome) => outcome.classification === "safe");
  for (const outcome of verified) {
    if (outcome.classification !== "safe") {
      rejections.push({ sourceKey: outcome.sourceKey, reason: outcome.reason });
    }
  }
  counters.verifiedCount = safe.length;
  const verifiedDomains = new Map(verifyTargets.map((candidate) => [
    candidate.sourceKey, candidate.companyDomain.trim().toLowerCase(),
  ]));
  counters.safeCompanyCount = new Set(safe
    .map((outcome) => verifiedDomains.get(outcome.sourceKey) ?? "")
    .filter(Boolean)).size;
  counters.rejectedCount = rejections.length - counters.duplicateCount;
  if (options.verificationCheckpointOnly) {
    await options.batchState.advance({
      batchId: batch.batchId, stage: "persisting", status: "in_progress", counters,
    });
    return {
      batchKey: options.batchKey, batchId: batch.batchId, status: "checkpoint_complete",
      reason: "The email checks finished. No verified leads were kept or uploaded.",
      stage: "persisting", counters, rejections, held,
    };
  }
  await options.persistence.recordVerification({
    providerRunId: verification.providerRunId,
    rows: safe.flatMap((outcome) => {
      const candidateId = candidateIds.get(outcome.sourceKey);
      return candidateId ? [{ candidateId, outcome, verifiedAt }] : [];
    }),
  });

  await options.batchState.advance({
    batchId: batch.batchId, stage: "complete", status: "complete", counters,
  });
  return {
    batchKey: options.batchKey, batchId: batch.batchId, status: "complete",
    stage: "complete", counters, rejections, held,
  };
}
