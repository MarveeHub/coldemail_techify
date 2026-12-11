import type { Environment } from "./config";
import {
  assertCostCeilingMeetsProviderMinimum,
  providerBillablePrimaryEvents,
  providerEstimatedCostUsd,
} from "./bounded-sourcing-contracts";
import {
  ApifyProofError,
  apifyStatusFailureCode,
  canonicalRequestSha256,
  serializedApifyDiagnostic,
  type ApifyBatchClient,
  type ApifySafeDiagnostic,
  type ProviderRunStateClient,
} from "./providers/apify";
import type { SourcingProviderEntry } from "./sourcing-envelope";
import type { ProviderStage } from "./providers/registry";

/**
 * One bounded provider call, executed in a way that survives the process ending.
 *
 * A campaign-scale Actor can run for a quarter of an hour. Holding a scheduled container
 * open for that is both wasteful and unsafe: if it is killed mid-poll, the run it already
 * paid for is only findable if its identity was written down first. So this splits the
 * call into durable steps — reserve, start, record, then poll for a short slice — and is
 * designed to be entered again later and continue from whatever the database says.
 *
 * The invariant that matters most: a provider run is marked attempted *before* the Actor
 * is started, and a later entry never starts an Actor for a request that is already
 * attempted. A restart therefore cannot produce a second paid run. If a crash lands in the
 * window between marking attempted and recording the run's identity, the outcome is
 * genuinely unknown, and it is reported for review rather than guessed at in either
 * direction.
 */

export type BoundedProviderResult =
  | {
    status: "complete";
    providerRunId: string;
    externalRunId: string;
    datasetId: string;
    items: Array<Record<string, unknown>>;
    actualCostMicroUsd: number | null;
    actualCount: number | null;
    diagnostic?: ApifySafeDiagnostic;
    /** True when the result was already stored and no provider call was made. */
    reused: boolean;
  }
  | {
    /** The Actor is still running. Stop cleanly; a later firing reattaches to this run. */
    status: "in_progress";
    providerRunId: string;
    externalRunId: string;
    providerStatus: string;
  }
  | {
    status: "failed";
    providerRunId: string;
    reason: string;
    diagnostic?: ApifySafeDiagnostic;
    actualCostMicroUsd: number | null;
    actualCount: number | null;
  }
  | {
    /** The outcome cannot be established. Never retried automatically. */
    status: "needs_review";
    providerRunId: string;
    reason: string;
    diagnostic?: ApifySafeDiagnostic;
  };

/**
 * The identity of one bounded provider call.
 *
 * Deterministic in the batch, the stage, the provider, the subject and the exact input, so
 * re-entering the same work finds the same row and consumes no new budget, while any
 * genuinely different call is a different request. The batch key is inside it, so two
 * batches of the same campaign never collide.
 */
export function deterministicBoundedRequest(args: {
  environment: Environment;
  campaignSlug: string;
  batchKey: string;
  stage: ProviderStage;
  providerKey: string;
  subjectKey: string;
  actorId: string;
  buildId: string;
  actorInput: Record<string, unknown>;
  recordCap: number;
  costCapMicroUsd: number;
  requestedCount: number;
}): { requestId: string; requestSha256: string } {
  const subjectKey = args.subjectKey.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._:-]{0,79}$/.test(subjectKey)) {
    throw new ApifyProofError("bounded_subject_key_invalid");
  }
  return {
    requestId: [
      "bounded-sourcing-v1", args.environment, args.campaignSlug,
      args.batchKey, args.stage, args.providerKey, subjectKey,
    ].join(":"),
    requestSha256: canonicalRequestSha256({
      environment: args.environment,
      campaignSlug: args.campaignSlug,
      batchKey: args.batchKey,
      stage: args.stage,
      providerKey: args.providerKey,
      subjectKey,
      actorId: args.actorId,
      buildId: args.buildId,
      actorInput: args.actorInput,
      recordCap: args.recordCap,
      costCapMicroUsd: args.costCapMicroUsd,
      requestedCount: args.requestedCount,
    }),
  };
}

function microUsd(valueUsd: number): number {
  const result = Math.round(valueUsd * 1_000_000);
  if (!Number.isSafeInteger(result) || result <= 0) throw new ApifyProofError("apify_cost_cap_invalid");
  return result;
}

/**
 * How long one entry may spend waiting for an Actor before handing the batch back.
 *
 * Short on purpose. The point is not to finish the run here; it is to give a fast Actor a
 * chance to finish while never becoming the reason a container is held open.
 */
export const DEFAULT_POLL_SLICE_MS = 45_000;
export const BILLING_SETTLEMENT_SLICE_MS = 10_000;
/** How long after a run ends its charges may still be arriving before a person must check. */
export const BILLING_SETTLEMENT_LIMIT_MS = 15 * 60_000;

export async function executeBoundedApifyProvider(args: {
  environment: Environment;
  campaignSlug: string;
  batchKey: string;
  stage: ProviderStage;
  provider: SourcingProviderEntry;
  subjectKey: string;
  actorInput: Record<string, unknown>;
  requestedCount: number;
  candidateSourceKeys?: string[];
  state: ProviderRunStateClient;
  apify: ApifyBatchClient;
  /** Wall-clock slice for polling within this entry. */
  pollSliceMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<BoundedProviderResult> {
  const now = args.now ?? Date.now;
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const provider = args.provider;
  // An Actor whose approved per-call ceiling is below the provider's own minimum will be
  // refused at the provider with an opaque error. Catch it here, with a reason.
  assertCostCeilingMeetsProviderMinimum(provider.actorId, provider.costCeilingUsdPerCall);
  if (!Number.isSafeInteger(args.requestedCount) || args.requestedCount < 1
    || args.requestedCount > provider.maxRecordsPerCall) {
    throw new ApifyProofError("bounded_record_cap_exceeded");
  }
  const costCapMicroUsd = microUsd(provider.costCeilingUsdPerCall);
  const estimatedCostMicroUsd = microUsd(providerEstimatedCostUsd(
    provider.actorId,
    provider.costCeilingUsdPerCall,
    args.requestedCount,
    args.stage,
  ));
  if (estimatedCostMicroUsd > costCapMicroUsd) {
    throw new ApifyProofError("apify_estimated_cost_exceeds_cap");
  }
  const identity = deterministicBoundedRequest({
    environment: args.environment,
    campaignSlug: args.campaignSlug,
    batchKey: args.batchKey,
    stage: args.stage,
    providerKey: provider.providerKey,
    subjectKey: args.subjectKey,
    actorId: provider.actorId,
    buildId: provider.buildId,
    actorInput: args.actorInput,
    recordCap: provider.maxRecordsPerCall,
    costCapMicroUsd,
    requestedCount: args.requestedCount,
  });

  // Reserving is where the campaign envelope is claimed, before any Actor exists. A
  // refusal here has cost nothing and started nothing.
  const prepared = await args.state.prepareProviderRequest({
    provider: "apify",
    operation: args.stage,
    requestId: identity.requestId,
    requestSha256: identity.requestSha256,
    actorId: provider.actorId,
    buildId: provider.buildId,
    recordCap: provider.maxRecordsPerCall,
    costCapMicroUsd,
    requestedCount: args.requestedCount,
    estimatedCostMicroUsd,
    ...(args.candidateSourceKeys === undefined ? {} : { candidateSourceKeys: args.candidateSourceKeys }),
  });

  if (prepared.status === "complete") {
    if (!prepared.externalRunId || !prepared.datasetId) {
      return { status: "needs_review", providerRunId: prepared.providerRunId, reason: "stored_provider_result_incomplete" };
    }
    const items = await args.apify.readCompletedDataset(prepared.datasetId, prepared.recordCap);
    if (items.length > prepared.recordCap) {
      return { status: "needs_review", providerRunId: prepared.providerRunId, reason: "stored_provider_result_cap_breached" };
    }
    return {
      status: "complete", providerRunId: prepared.providerRunId,
      externalRunId: prepared.externalRunId, datasetId: prepared.datasetId, items,
      actualCostMicroUsd: prepared.actualCostMicroUsd, actualCount: prepared.actualCount,
      reused: true,
    };
  }
  const canRecoverMissingUsage = prepared.status === "needs_review"
    && prepared.errorCode === "apify_usage_ambiguous"
    && prepared.externalRunId !== null
    && prepared.providerStatusRaw === "SUCCEEDED";
  const canRecoverMisclassifiedErrorDataset = prepared.status === "failed"
    && prepared.errorCode === "apify_provider_error_dataset"
    && prepared.externalRunId !== null
    && prepared.datasetId !== null
    && prepared.actualCostMicroUsd !== null
    && prepared.providerStatusRaw === "SUCCEEDED";
  if (canRecoverMisclassifiedErrorDataset) {
    const items = await args.apify.readCompletedDataset(prepared.datasetId as string, prepared.recordCap);
    if (!isProviderErrorDataset(items)) {
      const completed = await args.state.completeProviderRequest({
        providerRunId: prepared.providerRunId,
        externalRunId: prepared.externalRunId as string,
        datasetId: prepared.datasetId as string,
        actualCount: items.length,
        actualCostMicroUsd: prepared.actualCostMicroUsd as number,
        providerStatusRaw: prepared.providerStatusRaw as string,
      });
      if (completed.status === "complete") {
        return {
          status: "complete", providerRunId: prepared.providerRunId,
          externalRunId: prepared.externalRunId as string,
          datasetId: prepared.datasetId as string, items,
          actualCostMicroUsd: completed.actualCostMicroUsd,
          actualCount: completed.actualCount,
          reused: true,
        };
      }
      return {
        status: "needs_review", providerRunId: prepared.providerRunId,
        reason: completed.errorCode ?? "cap_breached",
      };
    }
  }
  if (prepared.status === "failed" || (prepared.status === "needs_review" && !canRecoverMissingUsage)) {
    return {
      status: prepared.status === "failed" ? "failed" : "needs_review",
      providerRunId: prepared.providerRunId,
      reason: prepared.errorCode ?? "provider_request_not_retryable",
      ...(prepared.status === "failed"
        ? { actualCostMicroUsd: prepared.actualCostMicroUsd, actualCount: prepared.actualCount }
        : {}),
    } as BoundedProviderResult;
  }

  let externalRunId = prepared.externalRunId;
  if (prepared.status === "prepared") {
    // Attempted is written first. From here on, no entry will start an Actor for this
    // request, which is what makes a restart safe rather than expensive.
    const attempted = await args.state.markProviderRequestAttempted(prepared.providerRunId);
    if (attempted.status !== "attempted") {
      return { status: "needs_review", providerRunId: prepared.providerRunId, reason: "provider_request_not_retryable" };
    }
    let started: {
      runId: string; datasetId: string | null; providerStatus: string;
      buildId: string | null; approvedBuildId: string;
    };
    try {
      started = await args.apify.startActorRun({
        actorId: provider.actorId,
        buildId: provider.buildId,
        actorInput: args.actorInput,
        costCapMicroUsd,
      });
    } catch (error) {
      const code = error instanceof ApifyProofError ? error.code : "apify_outcome_ambiguous";
      const providerDiagnosticJson = serializedApifyDiagnostic(error);
      if (ZERO_USAGE_START_REJECTIONS.has(code)) {
        // Refused before a run existed, so recording no usage is a supportable claim.
        const failed = await args.state.failProviderRequest({
          providerRunId: prepared.providerRunId, errorCode: code, actualCount: 0, actualCostMicroUsd: 0,
          ...(providerDiagnosticJson ? { providerDiagnosticJson } : {}),
        });
        return {
          status: "failed", providerRunId: prepared.providerRunId, reason: code,
          actualCostMicroUsd: failed.actualCostMicroUsd, actualCount: failed.actualCount,
          ...(error instanceof ApifyProofError && error.diagnostic ? { diagnostic: error.diagnostic } : {}),
        };
      }
      await markForReview(args.state, prepared.providerRunId, code);
      return {
        status: "needs_review", providerRunId: prepared.providerRunId, reason: code,
        ...(error instanceof ApifyProofError && error.diagnostic ? { diagnostic: error.diagnostic } : {}),
      };
    }
    // The run's identity is written down immediately. This is the record a later firing
    // reattaches through, so it must not wait on the run finishing.
    await args.state.recordProviderRequestExternalRun({
      providerRunId: prepared.providerRunId,
      externalRunId: started.runId,
      datasetId: started.datasetId ?? undefined,
      providerStatusRaw: started.providerStatus,
    });
    externalRunId = started.runId;
  }

  if (!externalRunId) {
    // Attempted, but no run identity was ever recorded: the process died in between. It is
    // unknowable from here whether an Actor started, so this is for a person, and in
    // particular it is never a reason to dispatch again.
    await markForReview(args.state, prepared.providerRunId, "apify_attempt_outcome_unknown");
    return { status: "needs_review", providerRunId: prepared.providerRunId, reason: "apify_attempt_outcome_unknown" };
  }

  const deadline = now() + (args.pollSliceMs ?? DEFAULT_POLL_SLICE_MS);
  const interval = args.pollIntervalMs ?? 2_000;
  let polled = await args.apify.pollActorRun(externalRunId);
  // Checked on every entry, not only the one that started the run: a later firing reattaches to
  // a run it did not create, and must satisfy itself that it is still the approved build.
  args.apify.assertRunBuild(provider.buildId, polled.buildId);
  while (!polled.terminal && now() + interval <= deadline) {
    await sleep(interval);
    polled = await args.apify.pollActorRun(externalRunId);
    args.apify.assertRunBuild(provider.buildId, polled.buildId);
  }
  if (!polled.terminal) {
    // Still running. The batch stops here and comes back; nothing is lost and nothing is
    // paid twice, because the run is recorded and this request stays attempted.
    return {
      status: "in_progress", providerRunId: prepared.providerRunId,
      externalRunId, providerStatus: polled.status,
    };
  }

  if (polled.actualCostMicroUsd === null || (polled.status !== "SUCCEEDED" && polled.actualCount === null)) {
    await markForReview(
      args.state, prepared.providerRunId, "apify_usage_ambiguous", polled.status,
      { actualCount: polled.actualCount, actualCostMicroUsd: polled.actualCostMicroUsd },
    );
    return { status: "needs_review", providerRunId: prepared.providerRunId, reason: "apify_usage_ambiguous" };
  }
  if (polled.status !== "SUCCEEDED") {
    if (polled.actualCount === null) {
      throw new ApifyProofError("apify_usage_ambiguous");
    }
    const failed = await args.state.failProviderRequest({
      providerRunId: prepared.providerRunId,
      errorCode: apifyStatusFailureCode(polled.status),
      actualCount: polled.actualCount,
      actualCostMicroUsd: polled.actualCostMicroUsd,
      providerStatusRaw: polled.status,
    });
    return {
      status: failed.status === "needs_review" ? "needs_review" : "failed",
      providerRunId: prepared.providerRunId,
      reason: failed.errorCode ?? apifyStatusFailureCode(polled.status),
      actualCostMicroUsd: failed.actualCostMicroUsd, actualCount: failed.actualCount,
    } as BoundedProviderResult;
  }
  if (!polled.datasetId) {
    await markForReview(
      args.state, prepared.providerRunId, "apify_dataset_id_missing", polled.status,
      { actualCount: polled.actualCount, actualCostMicroUsd: polled.actualCostMicroUsd },
    );
    return { status: "needs_review", providerRunId: prepared.providerRunId, reason: "apify_dataset_id_missing" };
  }
  const items = await args.apify.readCompletedDataset(polled.datasetId, provider.maxRecordsPerCall);
  const billingDeadline = now() + BILLING_SETTLEMENT_SLICE_MS;
  // A refusal written into the dataset is never a billed row, so its run is settled once the
  // start charge is in. Waiting for per-row charges here held a refused run "still running".
  const errorDataset = isProviderErrorDataset(items);
  const expectedPrimaryEvents = errorDataset ? 0 : providerBillablePrimaryEvents(provider.actorId, items);
  const settled = () => Boolean(polled.payPerEventBilling
    && (provider.actorId === "harvestapi/linkedin-profile-scraper" && args.stage === "email_enrichment"
      ? polled.payPerEventBilling.harvestProfileEventCount >= (errorDataset ? 0 : items.length)
      : polled.payPerEventBilling.primaryEventCount >= expectedPrimaryEvents)
    && polled.payPerEventBilling.oneTimeEventsSettled
    && polled.payPerEventBilling.billedCostMicroUsd !== null
    && polled.actualCostMicroUsd !== null
    && polled.actualCostMicroUsd >= polled.payPerEventBilling.billedCostMicroUsd);
  while (!settled() && now() + interval <= billingDeadline) {
    await sleep(interval);
    polled = await args.apify.pollActorRun(externalRunId);
    args.apify.assertRunBuild(provider.buildId, polled.buildId);
  }
  if (!settled() && polled.status === "SUCCEEDED" && polled.finishedAt != null
    && Date.now() - polled.finishedAt < BILLING_SETTLEMENT_LIMIT_MS) {
    // Apify posts pay-per-event charges some time after a run ends. Late is not missing: the
    // request stays attempted, and the next entry re-reads the same run and pays nothing.
    return {
      status: "in_progress", providerRunId: prepared.providerRunId,
      externalRunId, providerStatus: polled.status,
    };
  }
  if (!settled()) {
    await markForReview(
      args.state, prepared.providerRunId, "apify_usage_ambiguous", polled.status,
      { actualCount: items.length },
    );
    return { status: "needs_review", providerRunId: prepared.providerRunId, reason: "apify_usage_ambiguous" };
  }
  if (polled.status !== "SUCCEEDED" || polled.datasetId === null || polled.actualCostMicroUsd === null) {
    await markForReview(args.state, prepared.providerRunId, "apify_usage_ambiguous", polled.status, {
      actualCount: items.length,
    });
    return { status: "needs_review", providerRunId: prepared.providerRunId, reason: "apify_usage_ambiguous" };
  }
  const settledDatasetId = polled.datasetId;
  const settledCostMicroUsd = polled.actualCostMicroUsd;
  const actualCount = polled.actualCount ?? items.length;
  if (errorDataset) {
    // The provider explained a refusal in its output. That is a provider failure with a known
    // cost, not a batch of leads, and nothing downstream should ever see it.
    const failed = await args.state.failProviderRequest({
      providerRunId: prepared.providerRunId,
      errorCode: "apify_provider_error_dataset",
      actualCount: 0,
      actualCostMicroUsd: settledCostMicroUsd,
      providerStatusRaw: polled.status,
    });
    return {
      status: "failed", providerRunId: prepared.providerRunId,
      reason: failed.errorCode ?? "apify_provider_error_dataset",
      actualCostMicroUsd: failed.actualCostMicroUsd, actualCount: failed.actualCount,
      diagnostic: providerErrorDiagnostic(items),
    };
  }
  if (polled.actualCount !== null
    && polled.actualCount <= provider.maxRecordsPerCall
    && polled.actualCount !== items.length) {
    await markForReview(
      args.state, prepared.providerRunId, "apify_dataset_count_mismatch", polled.status,
      { actualCount: polled.actualCount, actualCostMicroUsd: settledCostMicroUsd },
    );
    return { status: "needs_review", providerRunId: prepared.providerRunId, reason: "apify_dataset_count_mismatch" };
  }
  const completed = await args.state.completeProviderRequest({
    providerRunId: prepared.providerRunId,
    externalRunId,
    datasetId: settledDatasetId,
    actualCount,
    actualCostMicroUsd: settledCostMicroUsd,
    providerStatusRaw: polled.status,
  });
  if (completed.status === "needs_review") {
    return {
      status: "needs_review", providerRunId: prepared.providerRunId,
      reason: completed.errorCode ?? "cap_breached",
    };
  }
  return {
    status: "complete", providerRunId: prepared.providerRunId,
    externalRunId, datasetId: settledDatasetId, items,
    actualCostMicroUsd: completed.actualCostMicroUsd, actualCount: completed.actualCount,
    reused: false,
  };
}

/** Rejections that happen before a run can exist, so zero usage is a fact not a guess. */
const ZERO_USAGE_START_REJECTIONS = new Set([
  "apify_request_rejected",
  "apify_authentication_failed",
  "apify_actor_not_found",
  "apify_actor_forbidden",
  // Resolving the approved build happens before the Actor is started, so a refusal there
  // leaves nothing running and nothing spent.
  "apify_build_not_successful",
  "apify_build_reference_invalid",
  "apify_build_actor_mismatch",
]);

async function markForReview(
  state: ProviderRunStateClient,
  providerRunId: string,
  reasonCode: string,
  providerStatusRaw?: string,
  known: { actualCount?: number | null; actualCostMicroUsd?: number | null } = {},
): Promise<void> {
  try {
    await state.markProviderRequestNeedsReview({
      providerRunId, reasonCode, providerStatusRaw,
      // Only whichever half the provider actually stated. An uncertain count does not make a
      // stated cost uncertain, and charging the full ceiling for a known $0.02 is not caution,
      // it is just wrong.
      ...(typeof known.actualCount === "number" ? { actualCount: known.actualCount } : {}),
      ...(typeof known.actualCostMicroUsd === "number"
        ? { actualCostMicroUsd: known.actualCostMicroUsd } : {}),
    });
  } catch {
    // The persisted attempted state already prevents a blind retry if this cannot be stored.
  }
}

/** The provider's own refusal text, so the client is told why rather than only that it failed. */
function providerErrorDiagnostic(items: Array<Record<string, unknown>>): ApifySafeDiagnostic {
  const text = Object.entries(items[0] ?? {})
    .find(([key, value]) => /^(error|errorMessage|error_message)$/i.test(key) && typeof value === "string");
  return {
    httpStatus: 200,
    errorType: "provider_error_dataset",
    message: typeof text?.[1] === "string" ? text[1].trim().slice(0, 300) : null,
  };
}

/**
 * A dataset that carries a provider's error instead of records.
 *
 * Some Actors report a refusal by writing an error object into their dataset and exiting
 * successfully, which is what the live QA run hit: a run that "succeeded" while fetching nothing
 * and explaining why in its output. Such a dataset is never lead data, so it stops the batch
 * rather than flowing into normalization as if it were a candidate.
 *
 * Deliberately strict: if every record looks like an error, the batch stops. Stopping on data we
 * cannot confidently read is the safe direction, because the alternative is inventing leads.
 */
export function isProviderErrorDataset(items: Array<Record<string, unknown>>): boolean {
  if (items.length === 0) return false;
  return items.every((item) => {
    const errorValues = Object.entries(item)
      .filter(([key]) => /^(error|errorMessage|error_message)$/i.test(key))
      .map(([, value]) => value);
    return errorValues.some((value) => {
      if (typeof value === "string") return value.trim().length > 0;
      if (typeof value === "object" && value !== null) return Object.keys(value).length > 0;
      return value !== undefined && value !== null && value !== false;
    });
  });
}
