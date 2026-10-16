import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  assertBoundedCampaignSourcingSafety,
  boundedCampaignRunBudget,
  startBoundedSourcingRun,
  BoundedCampaignSourcingError,
} from "./bounded-campaign-sourcing";
import {
  assertCostCeilingMeetsProviderMinimum,
  type SourceSearchCriteria,
} from "./bounded-sourcing-contracts";
import { BoundedSourcingLocalProcessors } from "./bounded-sourcing-processors";
import { runBoundedSourcing, type BatchStatus, type BoundedSourcingResult } from "./bounded-sourcing-run";
import { environmentMatchesDeployment, loadCampaignConfig, type CampaignConfig } from "./config";
import { ConvexBoundedSourcingClient, ConvexPipelineClient, ConvexProviderRunClient } from "./convex-client";
import { ApifyBatchClient } from "./providers/apify";
import {
  parseReviewedSourcingCriteria,
  resolveNextSegment,
  reviewedCriteriaDocument,
  segmentBatchKey,
  topLevelSegments,
  SourcingSegmentError,
  type ReviewedSourcingCriteria,
  type SegmentCursorResult,
  type SourcingSegmentPlan,
} from "./sourcing-segments";
import {
  loadSourcingApproval,
  loadSourcingEnvelope,
  documentFingerprint,
  presentSourcingProgress,
  sourcingApprovalPath,
  sourcingEnvelopePath,
  type SourcingEnvelope,
} from "./sourcing-envelope";

/**
 * The bounded sourcing entry point: everything that must be true before a paid Actor may
 * start, and what to say afterwards.
 *
 * The gates are all checked before a credential is read or an HTTP client exists, so a
 * refusal here has contacted nothing. They are also checked in this order deliberately: the
 * client's approval first, because a campaign whose search is unapproved should be told that
 * rather than something about its configuration.
 */

export class BoundedSourcingCommandError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "BoundedSourcingCommandError";
  }
}

export type BoundedSourcingLaunch = {
  campaignSlug: string;
  batchKey: string;
  /** Candidates this batch may request, already narrowed by the remaining allowance. */
  maxCandidates: number;
  approvedTotalUsd: number;
  usedUsd: number;
  remainingUsd: number;
  /** Present when the campaign searches in slices: which slice this batch searched. */
  segment?: { filters: Record<string, string[]>; searchedBefore: number };
};

/** The criteria file that sits beside the envelope, holding what the campaign searches for. */
export function sourcingCriteriaPath(campaignDirectory: string): string {
  return resolve(campaignDirectory, "leads", "sourcing-criteria.json");
}

export async function loadSourcingCriteria(campaignDirectory: string): Promise<SourceSearchCriteria> {
  return (await loadSourcingCriteriaDocument(campaignDirectory)).criteria;
}

/** The saved criteria with their slice plan, when the campaign searches in slices. */
async function loadSourcingCriteriaDocument(campaignDirectory: string): Promise<ReviewedSourcingCriteria> {
  let raw: string;
  try {
    raw = await readFile(sourcingCriteriaPath(campaignDirectory), "utf8");
  } catch {
    throw new BoundedSourcingCommandError(
      "sourcing_criteria_missing",
      "This campaign has no saved search criteria yet, so there is nothing to search for.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BoundedSourcingCommandError(
      "sourcing_criteria_unreadable",
      "The saved search criteria could not be read, so they cannot be trusted.",
    );
  }
  try {
    return parseReviewedSourcingCriteria(parsed);
  } catch (error) {
    if (error instanceof SourcingSegmentError) throw new BoundedSourcingCommandError(error.code, error.message);
    throw error;
  }
}

/** A filter-only approval covers the exact normalized query, not just a description. */
export async function loadReviewedFilterCriteria(
  campaignDirectory: string,
  envelope: SourcingEnvelope,
): Promise<SourceSearchCriteria> {
  return (await loadReviewedSourcing(campaignDirectory, envelope)).criteria;
}

/**
 * The approved criteria and, when present, the approved slice plan. The envelope's digest
 * covers both, so a changed slice is as stale as a changed filter.
 */
export async function loadReviewedSourcing(
  campaignDirectory: string,
  envelope: SourcingEnvelope,
): Promise<ReviewedSourcingCriteria> {
  const reviewed = await loadSourcingCriteriaDocument(campaignDirectory);
  const { criteria } = reviewed;
  if (criteria.company_domain !== undefined) {
    throw new BoundedSourcingCommandError(
      "sourcing_company_domains_in_criteria",
      "The saved search filters contain company domains that were not reviewed as a filter-only search.",
    );
  }
  if (reviewed.plan !== null && envelope.schemaVersion !== 2) {
    throw new BoundedSourcingCommandError("sourcing_segments_invalid");
  }
  if (envelope.schemaVersion === 2
    && documentFingerprint(reviewedCriteriaDocument(reviewed)) !== envelope.sourceCriteriaSha256) {
    throw new BoundedSourcingCommandError(
      "sourcing_criteria_approval_stale",
      "The saved search filters changed after this lead search was prepared. Review them again before sourcing.",
    );
  }
  return reviewed;
}

/**
 * Every gate that does not need the network.
 *
 * The envelope must exist and parse, the approval must cover it as it stands, provider calls
 * must be switched on, the campaign must be paused and non-sending, the lead ceiling must
 * hold, the run must have a spend ceiling, and every approved provider's per-call ceiling
 * must meet the provider's own minimum — because a ceiling the provider will refuse is a
 * run that fails confusingly rather than safely.
 */
export async function assertReadyToSource(options: {
  campaignDirectory: string;
  config: CampaignConfig;
}): Promise<{
  envelope: SourcingEnvelope; approval: unknown; criteria: SourceSearchCriteria;
  segmentPlan: SourcingSegmentPlan | null;
}> {
  const envelope = await loadSourcingEnvelope(sourcingEnvelopePath(options.campaignDirectory));
  const approval = await loadSourcingApproval(sourcingApprovalPath(options.campaignDirectory));
  // Raises for a missing or stale approval, provider calls being off, a campaign that is not
  // paused, an exceeded lead ceiling, or no per-run spend ceiling.
  const plan = assertBoundedCampaignSourcingSafety(options.config, envelope, approval);
  if (envelope.schemaVersion === 1 && !envelope.companyShortlist) {
    throw new BoundedSourcingCommandError(
      "sourcing_company_shortlist_missing",
      "The companies to search have not been researched and documented yet.",
    );
  }
  for (const stage of Object.values(envelope.stages)) {
    if (stage) assertCostCeilingMeetsProviderMinimum(stage.preferred.actorId, stage.preferred.costCeilingUsdPerCall);
  }
  if (plan.maxTotalCandidates < 1 || plan.maxTotalLeads < 1) {
    throw new BoundedSourcingCommandError(
      "sourcing_limits_invalid",
      "The approved lead limits for this campaign are not usable.",
    );
  }
  const { criteria, plan: segmentPlan } = await loadReviewedSourcing(options.campaignDirectory, envelope);
  return {
    envelope,
    approval,
    segmentPlan,
    criteria: envelope.schemaVersion === 1
      ? { ...criteria, company_domain: envelope.companyShortlist!.companies.map((company) => company.companyDomain) }
      : criteria,
  };
}

function required(environment: Record<string, string | undefined>, key: string): string {
  const value = environment[key];
  if (!value?.trim()) {
    throw new BoundedSourcingCommandError(
      `${key.toLowerCase()}_missing`,
      "The campaign's technical setup is not complete enough to run a lead search yet.",
    );
  }
  return value;
}

/**
 * A batch's durable name.
 *
 * Deterministic in the campaign, the envelope and the batch number, so a duplicate firing
 * lands on the same batch and continues it. It deliberately contains no timestamp: a clock
 * in here is what would turn a restart into a second paid batch.
 */
export function boundedBatchKey(input: {
  environment: string; campaignSlug: string; envelopeSha256: string; batchNumber: number;
}): string {
  if (!Number.isSafeInteger(input.batchNumber) || input.batchNumber < 1) {
    throw new BoundedSourcingCommandError("sourcing_batch_number_invalid");
  }
  return [
    "sourcing", input.environment, input.campaignSlug,
    input.envelopeSha256.slice(0, 12), `batch-${input.batchNumber}`,
  ].join(":");
}

/** Version 2 has one reviewed segment until the durable distinct-query queue ships. */
export function assertDistinctFilterBatch(envelope: SourcingEnvelope, batchNumber: number): void {
  if (envelope.schemaVersion === 2 && batchNumber !== 1) {
    throw new BoundedSourcingCommandError(
      "sourcing_query_space_exhausted",
      "This approved filter search has already run. Another distinct search needs its own review.",
    );
  }
}

/**
 * What one complete batch may need from the envelope: every approved stage's call, at its
 * approved ceiling.
 *
 * A sliced search opens a fresh slice only when this much is left. Opening one with less
 * would search it, then stop part-way through checking the people it found, and the slice
 * would count as searched while its people were never finished.
 */
export function fullBatchRequirement(envelope: SourcingEnvelope): { microUsd: number; dispatches: number } {
  let microUsd = 0;
  let dispatches = 0;
  for (const stage of Object.values(envelope.stages)) {
    if (!stage) continue;
    microUsd += Math.round(stage.preferred.costCeilingUsdPerCall * 1_000_000);
    dispatches += 1;
  }
  return { microUsd, dispatches };
}

/**
 * How many batch slots one background firing will look at before it opens a new one.
 *
 * Bounded so a firing costs a predictable number of reads. It is a ceiling on looking, not
 * on sourcing: the approved envelope still decides whether the chosen batch may do anything.
 */
export const BACKGROUND_BATCH_PROBE_LIMIT = 50;

/** What the cursor needs to know about a batch: its stored status, or that it has none. */
export type BoundedBatchLookup = (batchKey: string) => Promise<{ status: BatchStatus } | null>;

/**
 * Which batch a background firing should work on.
 *
 * Unfinished work comes first. A batch left `in_progress` is holding a provider run that has
 * already been paid for, and the only way to collect it is to re-enter that same batch, so
 * the cursor stops at the first one it finds.
 *
 * A batch that already reached a terminal outcome is stepped over instead. Its inputs are
 * deterministic, so re-entering it would replay the same stored results to the same stop
 * forever, and the campaign would never reach the work it has not done yet. Stepping over it
 * is not a retry: the earlier batch keeps its own outcome and nothing reopens it.
 *
 * The first slot that was never opened is a fresh batch. Nothing here decides whether that
 * batch may contact anyone; the approved envelope does, and it is read again before every call.
 */
export async function resolveBackgroundBatchNumber(options: {
  environment: string;
  campaignSlug: string;
  envelopeSha256: string;
  lookup: BoundedBatchLookup;
  probeLimit?: number;
}): Promise<number> {
  const requested = options.probeLimit ?? BACKGROUND_BATCH_PROBE_LIMIT;
  const limit = Math.max(1, Math.min(Math.floor(requested), BACKGROUND_BATCH_PROBE_LIMIT));
  for (let batchNumber = 1; batchNumber <= limit; batchNumber += 1) {
    const batch = await options.lookup(boundedBatchKey({
      environment: options.environment,
      campaignSlug: options.campaignSlug,
      envelopeSha256: options.envelopeSha256,
      batchNumber,
    }));
    if (batch === null || batch.status === "in_progress") return batchNumber;
  }
  // Every slot looked at is finished, so the next one is work this campaign has not done.
  return limit + 1;
}

export type BoundedSourcingCommandResult = {
  launch: BoundedSourcingLaunch;
  result: BoundedSourcingResult;
};

/**
 * Run one bounded sourcing batch for a campaign.
 *
 * Credentials are read only after every gate above has passed, so a campaign that is not
 * ready never has its token touched.
 */
export async function executeBoundedSourcing(options: {
  campaign: string;
  environment: Record<string, string | undefined>;
  repositoryRoot?: string;
  /**
   * Which batch to work on. A number names one outright, the way the interactive bridge
   * does. `"next"` resolves it from durable state instead, so a repeated background firing
   * resumes unfinished work before it opens anything new.
   */
  batchNumber?: number | "next";
  /** Candidates this batch would like; the approved allowance narrows it. */
  batchTarget?: number;
  pollSliceMs?: number;
  sourceCheckpointOnly?: boolean;
  verificationCheckpointOnly?: boolean;
}): Promise<BoundedSourcingCommandResult> {
  const root = options.repositoryRoot ?? process.cwd();
  const campaignDirectory = resolve(root, "scripts", "campaigns", options.campaign);
  let config: CampaignConfig;
  try {
    config = await loadCampaignConfig(options.campaign);
  } catch {
    // The underlying error names a file. A client is told what is missing in the world.
    throw new BoundedSourcingCommandError(
      "campaign_not_set_up",
      "This campaign's technical setup has not been completed, so no lead search can run yet.",
    );
  }
  if (options.environment.PIPELINE_ENVIRONMENT !== config.environment) {
    throw new BoundedSourcingCommandError(
      "pipeline_environment_mismatch",
      "This campaign is set up for a different environment than the one running.",
    );
  }
  const { envelope, approval, criteria, segmentPlan } = await assertReadyToSource({ campaignDirectory, config });

  const convexUrl = required(options.environment, "CONVEX_URL");
  const serviceToken = required(options.environment, "PIPELINE_SERVICE_TOKEN");

  // The campaign's environment and the database it is pointed at must describe the same
  // thing. Crossed, the run would work and write a real client's leads into a test database,
  // or a test's into theirs, and nothing downstream would notice.
  const agreement = environmentMatchesDeployment(
    config.environment, options.environment.CONVEX_DEPLOY_KEY,
  );
  if (!agreement.ok) {
    throw new BoundedSourcingCommandError(
      agreement.reason,
      "This campaign and the database it is connected to do not match, so nothing was run.",
    );
  }

  const apifyToken = required(options.environment, "APIFY_API_TOKEN");
  const apify = new ApifyBatchClient({ apiToken: apifyToken });

  const state = new ConvexPipelineClient(convexUrl, serviceToken);
  const { plan, started, lockToken } = await startBoundedSourcingRun({
    config, envelope, storedApproval: approval, state,
  });
  if (!started.started) {
    throw new BoundedSourcingCommandError(
      "sourcing_run_overlapping",
      "Another lead search for this campaign is already running. It will carry on from where it is.",
    );
  }
  // Every later call proves it owns the run with the lock it was started under.
  const owned = { runId: started.runId, environment: config.environment, lockToken };

  const allowance = await state.sourcingAllowance({
    campaignSlug: config.campaign_slug, environment: config.environment,
  });
  if (!allowance.approved) {
    throw new BoundedSourcingCommandError(
      "sourcing_allowance_unavailable",
      "The approved lead-search limits could not be read, so nothing will be searched for.",
    );
  }

  const processors = new BoundedSourcingLocalProcessors(root, config, envelope);
  const sourcingClient = new ConvexBoundedSourcingClient(convexUrl, serviceToken, owned);
  // An operator naming batch N of a sliced search means the Nth top-level slice.
  const chooseNumberedSegment = async (batchNumber: number): Promise<SegmentCursorResult> => {
    const slice = segmentPlan === null ? undefined : topLevelSegments(criteria, segmentPlan)[batchNumber - 1];
    if (!slice) return { kind: "exhausted", searched: 0 };
    const key = segmentBatchKey({ environment: config.environment, campaignSlug: config.campaign_slug, segment: slice });
    return { kind: "segment", segment: slice, batchKey: key, resume: await sourcingClient.getBatch(key) !== null, searched: 0 };
  };
  try {
    let batchKey: string;
    let batchCriteria = criteria;
    let segment: BoundedSourcingLaunch["segment"];
    if (segmentPlan !== null) {
      // A sliced search: each batch is one slice of the approved filter, named by what it
      // searches, so no slice is ever bought twice — not by a repeated firing, and not by a
      // later envelope with a raised budget.
      if (options.sourceCheckpointOnly || options.verificationCheckpointOnly) {
        throw new BoundedSourcingCommandError("sourcing_checkpoint_mode_conflict");
      }
      const chosen = typeof options.batchNumber === "number"
        ? await chooseNumberedSegment(options.batchNumber)
        : await resolveNextSegment({
          environment: config.environment,
          campaignSlug: config.campaign_slug,
          criteria,
          plan: segmentPlan,
          lookup: (key) => sourcingClient.getBatch(key),
        });
      if (chosen.kind === "exhausted") {
        throw new BoundedSourcingCommandError(
          "sourcing_query_space_exhausted",
          "Every approved search slice has been searched. A wider search needs its own review.",
        );
      }
      if (!chosen.resume) {
        const needed = fullBatchRequirement(envelope);
        if (allowance.remainingCandidates < 1 || allowance.remainingDispatches < needed.dispatches
          || allowance.remainingMicroUsd < needed.microUsd) {
          throw new BoundedSourcingCommandError(
            "sourcing_envelope_exhausted",
            "The approved lead-search budget is used up. More searching needs a new approval.",
          );
        }
      }
      batchKey = chosen.batchKey;
      batchCriteria = chosen.segment.criteria;
      const sliced = new Set([...segmentPlan.split, ...segmentPlan.refine].map((axis) => axis.field as string));
      segment = {
        filters: Object.fromEntries(Object.entries(chosen.segment.criteria)
          .filter(([field]) => sliced.has(field)) as Array<[string, string[]]>),
        searchedBefore: chosen.searched,
      };
    } else {
      // Resolved from the database rather than from a clock or a counter in this process, so a
      // firing that follows a killed container lands on the batch that still has work in it.
      const batchNumber = options.batchNumber === "next"
        ? await resolveBackgroundBatchNumber({
          environment: config.environment,
          campaignSlug: config.campaign_slug,
          envelopeSha256: plan.envelopeSha256,
          lookup: (key) => sourcingClient.getBatch(key),
          probeLimit: envelope.limits.maxProviderDispatches,
        })
        : options.batchNumber ?? 1;
      // Without a slice plan a filter-only search is one distinct query.
      // A new batch number must never pay for the same first page again.
      assertDistinctFilterBatch(envelope, batchNumber);
      batchKey = boundedBatchKey({
        environment: config.environment, campaignSlug: config.campaign_slug,
        envelopeSha256: plan.envelopeSha256, batchNumber,
      });
    }
    if (options.verificationCheckpointOnly) {
      if (options.sourceCheckpointOnly) throw new BoundedSourcingCommandError("sourcing_checkpoint_mode_conflict");
      const storedBatch = await sourcingClient.getBatch(batchKey);
      if (!storedBatch || storedBatch.status !== "in_progress" || storedBatch.stage !== "qualifying"
        || storedBatch.requestedCandidateCap > 100) {
        throw new BoundedSourcingCommandError(
          "verification_source_checkpoint_missing",
          "The existing source-only pilot is not ready to verify safely.",
        );
      }
      if (allowance.usedCandidates !== storedBatch.requestedCandidateCap
        || allowance.usedDispatches !== 1 || allowance.spentMicroUsd < 1) {
        throw new BoundedSourcingCommandError(
          "verification_prior_spend_mismatch",
          "The saved source spend does not match this verification pilot.",
        );
      }
      const employment = envelope.stages.employment_validation?.preferred;
      const verification = envelope.stages.email_verification?.preferred;
      const remaining = (employment?.costCeilingUsdPerCall ?? 0)
        + (verification?.costCeilingUsdPerCall ?? 0);
      if (!employment || !verification || allowance.remainingMicroUsd < Math.round(remaining * 1_000_000)
        || allowance.remainingDispatches < 2) {
        throw new BoundedSourcingCommandError(
          "verification_allowance_insufficient",
          "The remaining approved spend cannot cover both checks.",
        );
      }
    }
    const result = await runBoundedSourcing({
      environment: config.environment,
      campaignSlug: config.campaign_slug,
      envelope,
      criteria: batchCriteria,
      batchKey,
      batchTarget: options.batchTarget ?? Math.min(plan.maxTotalCandidates, allowance.remainingCandidates),
      budget: boundedCampaignRunBudget(plan),
      providerState: new ConvexProviderRunClient(convexUrl, serviceToken, owned),
      apify,
      processors,
      persistence: sourcingClient,
      batchState: sourcingClient,
      allowance: async () => await state.sourcingAllowance({
        campaignSlug: config.campaign_slug, environment: config.environment,
      }),
      ...(options.sourceCheckpointOnly === undefined ? {} : { sourceCheckpointOnly: options.sourceCheckpointOnly }),
      ...(options.verificationCheckpointOnly === undefined ? {} : {
        verificationCheckpointOnly: options.verificationCheckpointOnly,
      }),
      ...(options.pollSliceMs === undefined ? {} : { pollSliceMs: options.pollSliceMs }),
    });
    // A pipeline run is one execution slice. Finish its lock even when the durable batch
    // remains in progress; the next firing can then reattach to the recorded Actor run.
    await state.finish({ runId: started.runId, environment: config.environment, lockToken });
    return {
      launch: {
        campaignSlug: config.campaign_slug,
        batchKey: result.batchKey,
        maxCandidates: Math.min(plan.maxTotalCandidates, allowance.remainingCandidates),
        approvedTotalUsd: envelope.limits.maxTotalUsd,
        usedUsd: allowance.spentMicroUsd / 1_000_000,
        remainingUsd: allowance.remainingMicroUsd / 1_000_000,
        ...(segment === undefined ? {} : { segment }),
      },
      result,
    };
  } catch (error) {
    if (error instanceof BoundedSourcingCommandError
      && (error.code === "sourcing_query_space_exhausted" || error.code === "sourcing_envelope_exhausted")) {
      // Every approved query has run, or the approved budget cannot cover another one. The
      // next scheduled tick is a normal terminal state, not a failed run and never a second
      // paid first page.
      await state.finish({ runId: started.runId, environment: config.environment, lockToken });
      throw error;
    }
    try {
      await state.fail({
        runId: started.runId, environment: config.environment,
        lockToken,
        errorCode: error instanceof Error && "code" in error ? String((error as { code: string }).code).slice(0, 100) : "sourcing_failed",
      });
    } catch {
      // The original failure stays authoritative; the lock prevents unsafe continuation.
    }
    throw error;
  } finally {
    await processors.dispose();
  }
}

/** What the client is told when a batch starts. Money and counts, nothing internal. */
export function presentSourcingLaunch(launch: BoundedSourcingLaunch): string[] {
  return [
    "Lead sourcing has started.",
    `Maximum leads this run: ${launch.maxCandidates.toLocaleString("en-US")}`,
    `Maximum approved cost: $${launch.approvedTotalUsd.toFixed(2)}`,
    `Still available from that: $${launch.remainingUsd.toFixed(2)}`,
    "Nothing will be uploaded or emailed.",
  ];
}

export { presentSourcingProgress, BoundedCampaignSourcingError };
