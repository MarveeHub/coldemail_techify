import { mkdir, readFile } from "node:fs/promises";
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
import {
  dedupeCandidates,
  runBoundedSourcing,
  type BatchStatus,
  type BoundedSourcingResult,
  type BoundedSourcingRunOptions,
  type QualificationOutcome,
} from "./bounded-sourcing-run";
import type { CsvRow } from "./csv";
import {
  assertImportLabel,
  draftImportMapping,
  fieldFillRates,
  fieldWords,
  importBatchKey,
  importCostEstimate,
  type ImportCost,
  loadImportApproval,
  loadImportMapping,
  paidBatchSize,
  readImportFile,
  writeJsonAtomic,
  type ImportApproval,
  type ImportFile,
  type ImportMapping,
} from "./lead-import";
import { reasonWording } from "./bounded-sourcing-processors";
import { loadUnsureLeadRules, UNSURE_RULES_FILE, type UnsureLeadRules } from "./unsure-lead-rules";
import { environmentMatchesDeployment, loadCampaignConfig, type CampaignConfig } from "./config";
import {
  ConvexBoundedSourcingClient,
  ConvexPipelineClient,
  ConvexProviderRunClient,
  type HeldCandidate,
} from "./convex-client";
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
  /** The weekly limit and what the last 7 days spent, when the search has one. */
  weeklyLimitUsd?: number;
  weeklyUsedUsd?: number;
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
  /**
   * Leads that are not searched for: unsure leads the client has decided on (`held`), or the
   * next batch of a file from another lead source (`import`).
   */
  leads?: { kind: "held" } | { kind: "import"; file: string; label: string };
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
    let providedLeads: BoundedSourcingRunOptions["providedLeads"];
    if (options.leads) {
      if (options.sourceCheckpointOnly || options.verificationCheckpointOnly) {
        throw new BoundedSourcingCommandError("sourcing_checkpoint_mode_conflict");
      }
      const chosen = options.leads.kind === "held"
        ? await chooseHeldBatch({
          config, envelope, envelopeSha256: plan.envelopeSha256, state, sourcingClient, processors, apify,
        })
        : await chooseImportBatch({
          config, envelope, campaignDirectory, root, file: options.leads.file, label: options.leads.label,
          sourcingClient, processors,
        });
      batchKey = chosen.batchKey;
      providedLeads = chosen.providedLeads;
    } else if (segmentPlan !== null) {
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
          // Only the weekly limit is short: the search waits for older spending to age out.
          if (allowance.limitedBy === "weekly" && allowance.remainingCandidates >= 1
            && allowance.remainingDispatches >= needed.dispatches) {
            throw new BoundedSourcingCommandError(
              "sourcing_weekly_budget_reached",
              "This week's lead-search budget is used. The search carries on by itself as older spending drops out of the last 7 days.",
            );
          }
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
      ...(providedLeads === undefined ? {} : { providedLeads }),
    });
    // A pipeline run is one execution slice. Finish its lock even when the durable batch
    // remains in progress; the next firing can then reattach to the recorded Actor run.
    await state.finish({ runId: started.runId, environment: config.environment, lockToken });
    // Read again after the batch: the figure read at the start leaves out what this run spent.
    const after = await state.sourcingAllowance({
      campaignSlug: config.campaign_slug, environment: config.environment,
    });
    return {
      launch: {
        campaignSlug: config.campaign_slug,
        batchKey: result.batchKey,
        maxCandidates: Math.min(plan.maxTotalCandidates, allowance.remainingCandidates),
        approvedTotalUsd: envelope.limits.maxTotalUsd,
        usedUsd: (after.approved ? after : allowance).spentMicroUsd / 1_000_000,
        remainingUsd: (allowance.totalRemainingMicroUsd ?? allowance.remainingMicroUsd) / 1_000_000,
        ...(envelope.limits.maxUsdPer7Days === undefined ? {} : {
          weeklyLimitUsd: envelope.limits.maxUsdPer7Days,
          weeklyUsedUsd: ((after.approved ? after : allowance).weeklyUsedMicroUsd ?? 0) / 1_000_000,
        }),
        ...(segment === undefined ? {} : { segment }),
      },
      result,
    };
  } catch (error) {
    if (error instanceof BoundedSourcingCommandError
      && (error.code === "sourcing_query_space_exhausted" || error.code === "sourcing_envelope_exhausted"
        || error.code === "sourcing_weekly_budget_reached"
        || error.code === "held_nothing_to_release" || error.code === "import_complete")) {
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

type BatchChoice = { batchKey: string; providedLeads: NonNullable<BoundedSourcingRunOptions["providedLeads"]> };

/**
 * The normalized source rows of held leads.
 *
 * A lead held before rows were saved has only the fields the database keeps, which leave out
 * facts such as the company's country and industry. Its search results are read again from
 * Apify, free, so the fit check sees what the search returned. If they are gone, the stored
 * fields are used, and `partial` counts those leads so the client can be told.
 */
async function heldRows(
  held: HeldCandidate[], processors: BoundedSourcingLocalProcessors, apify: ApifyBatchClient | null,
): Promise<{ rows: CsvRow[]; partial: number }> {
  const rows = new Map(held.map((candidate) => {
    const row = JSON.parse(candidate.sourceRowJson) as Record<string, unknown>;
    return [candidate.sourceKey, Object.fromEntries(Object.entries(row)
      .map(([key, value]) => [key, value === null || value === undefined ? "" : String(value)])) as CsvRow];
  }));
  const searches = new Map<string, HeldCandidate[]>();
  const reread = new Set<string>();
  for (const candidate of held) {
    if (candidate.rowSaved || !candidate.sourceKey.startsWith("apify:")) continue;
    searches.set(candidate.apifyDatasetId, [...searches.get(candidate.apifyDatasetId) ?? [], candidate]);
  }
  for (const [datasetId, group] of apify ? searches : []) {
    try {
      const items = await apify!.readCompletedDataset(datasetId, 1000);
      const found = await processors.searchRows({
        items, actorId: group[0].sourceKey.split(":")[1], runId: group[0].apifyRunId, datasetId,
      });
      const wanted = new Set(group.map((candidate) => candidate.sourceKey));
      for (const row of found) {
        if (!wanted.has(row.source_key)) continue;
        rows.set(row.source_key, row);
        reread.add(row.source_key);
      }
    } catch {
      // The results have expired, or came from a search the current mapping cannot read.
    }
  }
  return {
    rows: held.map((candidate) => rows.get(candidate.sourceKey) as CsvRow),
    partial: held.filter((candidate) => !candidate.rowSaved && !reread.has(candidate.sourceKey)).length,
  };
}

/**
 * Which saved leads a batch works on: fit leads an earlier batch had no room to check, and
 * unsure leads the client has now decided on.
 *
 * An unfinished release batch comes first, with the exact leads it was opened with, so a paid
 * check already started is collected rather than repeated. Otherwise the saved leads are checked
 * again, free and locally, under the client's saved decisions, and those that can now go ahead
 * (or be left out) form the next batch. Leads still undecided stay held.
 */
async function chooseHeldBatch(input: {
  config: CampaignConfig; envelope: SourcingEnvelope; envelopeSha256: string;
  state: ConvexPipelineClient; sourcingClient: ConvexBoundedSourcingClient;
  processors: BoundedSourcingLocalProcessors; apify: ApifyBatchClient;
}): Promise<BatchChoice> {
  const scope = { campaignSlug: input.config.campaign_slug, environment: input.config.environment };
  const leadsFrom = async (held: HeldCandidate[]): Promise<BatchChoice["providedLeads"]> => ({
    kind: "held",
    candidates: input.processors.adoptRows((await heldRows(held, input.processors, input.apify)).rows),
    externalRunId: "held", datasetId: "held",
    candidateIds: new Map(held.map((candidate) => [candidate.sourceKey, candidate.candidateId])),
  });
  for (let release = 1; release <= 10_000; release += 1) {
    const batchKey = ["held", input.config.environment, input.config.campaign_slug,
      input.envelopeSha256.slice(0, 12), `release-${release}`].join(":");
    const batch = await input.sourcingClient.getBatch(batchKey);
    if (batch?.status === "in_progress") {
      const { candidates } = await input.state.listHeldCandidates({ ...scope, sourceKeys: batch.providedSourceKeys ?? [] });
      return { batchKey, providedLeads: await leadsFrom(candidates) };
    }
    if (batch !== null) continue;
    const { candidates: held, openBatch } = await input.state.listHeldCandidates({
      ...scope, envelopeSha256: input.envelopeSha256,
    });
    // A batch still open may have some of these leads in a paid check right now. It finishes
    // first, so no lead is checked twice.
    if (openBatch) {
      throw new BoundedSourcingCommandError("held_nothing_to_release", "Another batch is still running. It finishes first.");
    }
    const outcomes = await input.processors.qualify(
      input.processors.adoptRows((await heldRows(held, input.processors, input.apify)).rows),
    );
    const ready = new Set(outcomes.filter((outcome) => outcome.status !== "insufficient_evidence")
      .map((outcome) => outcome.sourceKey));
    const chosen = held.filter((candidate) => ready.has(candidate.sourceKey)).slice(0, paidBatchSize(input.envelope));
    if (chosen.length === 0) {
      throw new BoundedSourcingCommandError(
        "held_nothing_to_release",
        "No saved leads are ready to check. Unsure leads wait for your decision on their group.",
      );
    }
    return { batchKey, providedLeads: await leadsFrom(chosen) };
  }
  throw new BoundedSourcingCommandError("held_nothing_to_release", "No saved leads are ready to check.");
}

export function importMappingPath(campaignDirectory: string, label: string): string {
  return resolve(campaignDirectory, "leads", "import-mappings", `${label}.json`);
}

export function importApprovalPath(campaignDirectory: string, fileSha256: string): string {
  return resolve(campaignDirectory, "leads", "imports", fileSha256.slice(0, 16), "approval.json");
}

/**
 * The next batch of a file from another lead source.
 *
 * The file is normalized the same way every time, so its batches hold the same leads on
 * every run: an unfinished one resumes, and a finished one is never checked again.
 */
async function chooseImportBatch(input: {
  config: CampaignConfig; envelope: SourcingEnvelope; campaignDirectory: string; root: string;
  file: string; label: string;
  sourcingClient: ConvexBoundedSourcingClient; processors: BoundedSourcingLocalProcessors;
}): Promise<BatchChoice> {
  const label = assertImportLabel(input.label);
  const file = await readImportFile(resolve(input.root, input.file));
  const approval = await loadImportApproval(importApprovalPath(input.campaignDirectory, file.sha256));
  if (!approval || approval.file_sha256 !== file.sha256 || approval.label !== label) {
    throw new BoundedSourcingCommandError(
      "import_not_approved",
      "Checking this file has not been approved yet. Show the most it can cost and ask first.",
    );
  }
  const mappingPath = importMappingPath(input.campaignDirectory, label);
  await loadImportMapping(mappingPath, label);
  const candidates = await input.processors.normalizeImport({
    items: file.rows, label, mappingPath, fileSha256: file.sha256,
  });
  const size = paidBatchSize(input.envelope);
  for (let part = 1; (part - 1) * size < candidates.length; part += 1) {
    const batchKey = importBatchKey({
      environment: input.config.environment, campaignSlug: input.config.campaign_slug,
      fileSha256: file.sha256, part,
    });
    const batch = await input.sourcingClient.getBatch(batchKey);
    if (batch === null || batch.status === "in_progress") {
      return {
        batchKey,
        providedLeads: {
          kind: "import",
          candidates: candidates.slice((part - 1) * size, part * size),
          externalRunId: `import:${file.sha256.slice(0, 16)}`,
          datasetId: `import:${label}`,
        },
      };
    }
  }
  throw new BoundedSourcingCommandError("import_complete", "Every lead in this file has been checked.");
}

/** The campaign directory's own files, for commands that read them without a run. */
async function campaignContext(campaign: string, root: string): Promise<{
  config: CampaignConfig; envelope: SourcingEnvelope; campaignDirectory: string;
}> {
  let config: CampaignConfig;
  try {
    config = await loadCampaignConfig(campaign);
  } catch {
    throw new BoundedSourcingCommandError(
      "campaign_not_set_up",
      "This campaign's technical setup has not been completed yet.",
    );
  }
  const campaignDirectory = resolve(root, "scripts", "campaigns", campaign);
  const envelope = await loadSourcingEnvelope(sourcingEnvelopePath(campaignDirectory));
  return { config, envelope, campaignDirectory };
}

/** What is left of the approved budget, or null when the campaign database cannot be read. */
async function remainingBudgetUsd(
  config: CampaignConfig, environment: Record<string, string | undefined> | undefined,
): Promise<number | null> {
  const url = environment?.CONVEX_URL?.trim();
  const token = environment?.PIPELINE_SERVICE_TOKEN?.trim();
  if (!url || !token) return null;
  try {
    const allowance = await new ConvexPipelineClient(url, token).sourcingAllowance({
      campaignSlug: config.campaign_slug, environment: config.environment,
    });
    return allowance.approved ? allowance.remainingMicroUsd / 1_000_000 : null;
  } catch {
    return null;
  }
}

export type UnsureGroup = { code: string; wording: string; count: number; examples: string[] };

/**
 * Unsure leads grouped by the reasons still waiting for the client. A reason with a saved
 * decision is not asked again, even for a lead that is still held for another reason.
 */
export function groupUnsure(
  outcomes: QualificationOutcome[], rows: Map<string, CsvRow>, rules: UnsureLeadRules,
): UnsureGroup[] {
  const groups = new Map<string, UnsureGroup>();
  for (const outcome of outcomes) {
    if (outcome.status !== "insufficient_evidence") continue;
    const codes = outcome.codes?.length ? outcome.codes : ["no_qualification_result"];
    // A lead unsure for two reasons is counted under each, since each is decided on its own.
    for (const code of codes.filter((entry) => !rules.rules[entry])) {
      const group = groups.get(code) ?? { code, wording: reasonWording(code), count: 0, examples: [] };
      group.count += 1;
      const row = rows.get(outcome.sourceKey);
      if (row && group.examples.length < 3) {
        const company = row.company_name || row.company_domain || "unnamed company";
        // The company's own facts: the person's location says nothing about where it is based.
        const revenue = Number(row.company_revenue_raw);
        const detail = [row.company_employee_count_raw && `${row.company_employee_count_raw} staff`,
          row.company_revenue_raw && (Number.isFinite(revenue) && revenue > 0
            ? `$${revenue >= 1e6 ? `${(revenue / 1e6).toFixed(1)}M` : `${Math.round(revenue / 1e3)}K`} revenue`
            : `revenue ${row.company_revenue_raw}`),
          row.company_country && `based in ${row.company_country}`].filter(Boolean).join(", ");
        group.examples.push(detail ? `${company} (${detail})` : company);
      }
      groups.set(code, group);
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

/**
 * The held leads as the client should see them: grouped by reason, checked again under the
 * decisions saved so far. Free: it reads the campaign and runs the local fit check only.
 */
export async function reviewHeldLeads(options: {
  campaign: string; environment: Record<string, string | undefined>; repositoryRoot?: string;
}): Promise<{
  held: number; partial: number; groups: UnsureGroup[]; readyToInclude: number; readyToDrop: number;
  waiting: number; rules: UnsureLeadRules;
}> {
  const root = options.repositoryRoot ?? process.cwd();
  const { config, envelope, campaignDirectory } = await campaignContext(options.campaign, root);
  const state = new ConvexPipelineClient(required(options.environment, "CONVEX_URL"), required(options.environment, "PIPELINE_SERVICE_TOKEN"));
  const processors = new BoundedSourcingLocalProcessors(root, config, envelope);
  try {
    const saved = (await state.listHeldCandidates({ campaignSlug: config.campaign_slug, environment: config.environment })).candidates;
    const held = saved.filter((candidate) => !candidate.waiting);
    const apifyToken = options.environment.APIFY_API_TOKEN?.trim();
    const { rows, partial } = await heldRows(held, processors, apifyToken ? new ApifyBatchClient({ apiToken: apifyToken }) : null);
    const outcomes = await processors.qualify(processors.adoptRows(rows));
    const rules = await loadUnsureLeadRules(resolve(campaignDirectory, "leads", UNSURE_RULES_FILE));
    return {
      held: held.length,
      partial,
      groups: groupUnsure(outcomes, new Map(rows.map((row) => [row.source_key, row])), rules),
      readyToInclude: outcomes.filter((outcome) => outcome.likelyFit).length,
      readyToDrop: outcomes.filter((outcome) => outcome.status === "disqualified").length,
      waiting: saved.length - held.length,
      rules,
    };
  } finally {
    await processors.dispose();
  }
}

export type ImportProfile = {
  rows: number;
  brokenRows: number;
  matched: Array<{ field: string; filled: number }>;
  unmatched: string[];
  mappingCreated: boolean;
  noIdentity: number;
  duplicates: number;
  noUsableEmailOrLinkedin: number;
  fit: number;
  notFit: number;
  unsure: UnsureGroup[];
  unsureCount: number;
  withoutLinkedin: number;
  cost: ImportCost;
  /** What is left of the approved lead-search budget, when the campaign database can be read. */
  remainingUsd: number | null;
  fileSha256: string;
  approval: ImportApproval | null;
};

/**
 * Read a file from another lead source and run every free check on it, locally.
 *
 * Saves a draft column matching for the source the first time, and reuses the saved one
 * after that. Nothing is written to the campaign and nothing is paid for.
 */
export async function profileLeadImport(options: {
  campaign: string; file: string; label: string; repositoryRoot?: string;
  environment?: Record<string, string | undefined>;
}): Promise<ImportProfile> {
  const root = options.repositoryRoot ?? process.cwd();
  const label = assertImportLabel(options.label);
  const { config, envelope, campaignDirectory } = await campaignContext(options.campaign, root);
  const file: ImportFile = await readImportFile(resolve(root, options.file));
  const mappingPath = importMappingPath(campaignDirectory, label);
  let mapping: ImportMapping;
  let mappingCreated = false;
  try {
    mapping = await loadImportMapping(mappingPath, label);
  } catch {
    mapping = draftImportMapping(label, file);
    await mkdir(resolve(campaignDirectory, "leads", "import-mappings"), { recursive: true });
    await writeJsonAtomic(mappingPath, mapping);
    mappingCreated = true;
  }
  const mappedKeys = new Set(Object.values(mapping.fields).flatMap((paths) => typeof paths === "string" ? [paths] : paths));
  const processors = new BoundedSourcingLocalProcessors(root, config, envelope);
  try {
    const candidates = mapping.fields.source_id
      ? await processors.normalizeImport({ items: file.rows, label, mappingPath, fileSha256: file.sha256 })
      : [];
    // People are told apart by the identity columns; a row with none of them cannot be used.
    const identity = mapping.fields.source_id === undefined ? []
      : typeof mapping.fields.source_id === "string" ? [mapping.fields.source_id] : mapping.fields.source_id;
    const noIdentity = file.rows.filter((row) => identity.every((key) => !(row[key] ?? "").trim())).length;
    const { unique, duplicates } = dedupeCandidates(candidates);
    const reachable = unique.filter((candidate) => candidate.workEmail || candidate.linkedinUrl.trim());
    const outcomes = await processors.qualify(reachable);
    const rows = new Map(reachable.map((candidate) => [candidate.sourceKey, candidate.fields as CsvRow]));
    const fitKeys = new Set(outcomes.filter((outcome) => outcome.status === "qualified" || outcome.status === "qualified_cui_unknown")
      .map((outcome) => outcome.sourceKey));
    return {
      rows: file.rows.length,
      brokenRows: file.brokenRows,
      matched: fieldFillRates(file, mapping).map((entry) => ({ field: fieldWords(entry.field), filled: entry.filled })),
      unmatched: file.columns.filter((column) => !mappedKeys.has(column.key)).map((column) => column.header),
      mappingCreated,
      noIdentity,
      // The normalizer keeps one row per person, so repeats it removed count here too.
      duplicates: file.rows.length - noIdentity - candidates.length + duplicates.length,
      noUsableEmailOrLinkedin: unique.length - reachable.length,
      fit: fitKeys.size,
      notFit: outcomes.filter((outcome) => outcome.status === "disqualified" || outcome.status === "do_not_contact").length,
      unsure: groupUnsure(outcomes, rows,
        await loadUnsureLeadRules(resolve(campaignDirectory, "leads", UNSURE_RULES_FILE))),
      unsureCount: outcomes.filter((outcome) => outcome.status === "insufficient_evidence").length,
      withoutLinkedin: reachable.filter((candidate) => fitKeys.has(candidate.sourceKey) && !candidate.linkedinUrl.trim()).length,
      cost: importCostEstimate(envelope, fitKeys.size),
      remainingUsd: await remainingBudgetUsd(config, options.environment),
      fileSha256: file.sha256,
      approval: await loadImportApproval(importApprovalPath(campaignDirectory, file.sha256)),
    };
  } finally {
    await processors.dispose();
  }
}

/** Record the client's yes to checking one file, at the most it can cost. */
export async function approveLeadImport(options: {
  campaign: string; file: string; label: string; approvalStatement: string; repositoryRoot?: string;
}): Promise<ImportApproval> {
  const root = options.repositoryRoot ?? process.cwd();
  const label = assertImportLabel(options.label);
  const statement = options.approvalStatement.trim();
  if (!statement) {
    throw new BoundedSourcingCommandError("import_approval_statement_missing", "Record the client's own words approving the cost. Nothing was saved.");
  }
  const { campaignDirectory } = await campaignContext(options.campaign, root);
  await loadImportMapping(importMappingPath(campaignDirectory, label), label);
  const profile = await profileLeadImport({ campaign: options.campaign, file: options.file, label, repositoryRoot: root });
  if (profile.cost.people === 0) {
    throw new BoundedSourcingCommandError("import_nothing_to_check", "No lead in this file passed the free checks, so there is nothing to pay for.");
  }
  const approval: ImportApproval = {
    schema_version: 1, file_sha256: profile.fileSha256, label, rows: profile.rows,
    people: profile.cost.people, estimate_usd: profile.cost.estimateUsd,
    approval_statement: statement, approved_at: new Date().toISOString(),
  };
  const path = importApprovalPath(campaignDirectory, profile.fileSha256);
  await mkdir(resolve(path, ".."), { recursive: true });
  await writeJsonAtomic(path, approval);
  const saved = await loadImportApproval(path);
  if (!saved || saved.file_sha256 !== profile.fileSha256) {
    throw new BoundedSourcingCommandError("import_approval_unconfirmed", "The approval could not be confirmed after saving. Nothing may be treated as approved.");
  }
  return saved;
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
