import { internalMutation, internalQuery } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { provider } from "./model";
import { insertAuditEvent } from "./lib/audit";
import {
  assertNonNegativeInteger,
  assertSha256,
  normalizedText,
  REQUEST_ID_MAX_LENGTH,
  optionalText,
} from "./lib/validation";
import {
  verifySourcingApproval,
  verifySourcingEnvelopeDocument,
} from "./lib/sourcingEnvelope";

function validateRunCaps(recordCap: number, costCapMicroUsd: number, requestedCount: number, estimatedCostMicroUsd: number) {
  assertNonNegativeInteger(recordCap, "recordCap");
  assertNonNegativeInteger(costCapMicroUsd, "costCapMicroUsd");
  assertNonNegativeInteger(requestedCount, "requestedCount");
  assertNonNegativeInteger(estimatedCostMicroUsd, "estimatedCostMicroUsd");
  if (requestedCount > recordCap) throw new Error("requestedCount exceeds record cap");
  if (estimatedCostMicroUsd > costCapMicroUsd) throw new Error("estimated cost exceeds cost cap");
}

function samePreparedIdentity(
  existing: {
    provider: string; operation: string; requestSha256: string; actorId?: string; buildId?: string;
    recordCap: number; costCapMicroUsd: number; requestedCount: number; estimatedCostMicroUsd: number;
    candidateSourceKeys?: string[];
  },
  expected: {
    provider: string; operation: string; requestSha256: string; actorId?: string; buildId?: string;
    recordCap: number; costCapMicroUsd: number; requestedCount: number; estimatedCostMicroUsd: number;
    candidateSourceKeys?: string[];
  },
) {
  return existing.provider === expected.provider && existing.operation === expected.operation &&
    existing.requestSha256 === expected.requestSha256 && existing.actorId === expected.actorId &&
    existing.buildId === expected.buildId && existing.recordCap === expected.recordCap &&
    existing.costCapMicroUsd === expected.costCapMicroUsd && existing.requestedCount === expected.requestedCount &&
    existing.estimatedCostMicroUsd === expected.estimatedCostMicroUsd &&
    JSON.stringify(existing.candidateSourceKeys ?? null) === JSON.stringify(expected.candidateSourceKeys ?? null);
}

/**
 * Money already committed to, or spent by, one pipeline run.
 *
 * Committed covers requests that have not resolved; they are counted at the full
 * approved ceiling because their real cost is not yet known. Spent counts a
 * resolved request at its reported cost, falling back to the approved ceiling
 * whenever that cost is missing, so an unreadable outcome never frees budget.
 *
 * Only rows linked to this pipeline run are counted. Rows written before the
 * linkage existed carry no pipelineRunId and are excluded by the index.
 */
export async function runBudgetUsage(ctx: QueryCtx | MutationCtx, pipelineRunId: Id<"pipelineRuns">) {
  const rows = await ctx.db.query("providerRuns")
    .withIndex("by_pipeline_run", (q) => q.eq("pipelineRunId", pipelineRunId))
    .collect();
  let committedMicroUsd = 0;
  let spentMicroUsd = 0;
  for (const row of rows) {
    if (row.status === "prepared" || row.status === "attempted") {
      committedMicroUsd += row.costCapMicroUsd;
      continue;
    }
    const actual = row.actualCostMicroUsd;
    const known = typeof actual === "number" && Number.isSafeInteger(actual) && actual >= 0;
    spentMicroUsd += known ? (actual as number) : row.costCapMicroUsd;
  }
  return { committedMicroUsd, spentMicroUsd, totalMicroUsd: committedMicroUsd + spentMicroUsd, requests: rows.length };
}

/**
 * Money and dispatches already committed to, or consumed by, one approved campaign
 * sourcing envelope — across every pipeline run that has ever used it.
 *
 * This is the durable half of the envelope. A new pipeline run, a restarted process
 * and a fresh Railway container all arrive here and read the same running total, so
 * none of them can hand the campaign a second full budget. The per-run budget is kept
 * alongside as defence in depth, never as the boundary.
 *
 * Unresolved requests count at their full approved ceiling, and a resolved request
 * whose real cost is missing or unreadable also counts at its ceiling. An uncertain
 * outcome therefore never releases envelope budget for a later call.
 */
/** The rolling window a weekly sourcing limit counts over. */
export const SOURCING_WEEK_MS = 7 * 24 * 60 * 60 * 1_000;

export async function campaignEnvelopeUsage(
  ctx: QueryCtx | MutationCtx,
  campaignId: Id<"campaigns">,
  envelopeSha256: string,
  /** Requests created at or after this time also count toward `windowMicroUsd`. */
  windowStartMs?: number,
) {
  const rows = await ctx.db.query("providerRuns")
    .withIndex("by_campaign_sourcing_envelope", (q) =>
      q.eq("campaignId", campaignId).eq("sourcingEnvelopeSha256", envelopeSha256))
    .collect();
  let committedMicroUsd = 0;
  let spentMicroUsd = 0;
  let candidateCount = 0;
  let requestedCount = 0;
  let windowMicroUsd = 0;
  for (const row of rows) {
    // Counted exactly as the total is, but only for requests made inside the window.
    const inWindow = windowStartMs !== undefined && row._creationTime >= windowStartMs;
    // The candidate allowance is about newly sourced people. Employment, enrichment,
    // and verification revisit that same set and must not consume it again.
    const unresolved = row.status === "prepared" || row.status === "attempted";
    const actualCount = row.actualCount;
    const countKnown = typeof actualCount === "number"
      && Number.isSafeInteger(actualCount) && actualCount >= 0;
    // Candidates are counted the same way money is: what a call actually consumed once that is
    // known, and the full request while it is not. A call that returned nothing looked at
    // nothing, so it consumes nothing — counting its request forever would let one provider
    // refusal permanently shrink what the client may source. A call that returned more than it
    // asked for is counted at the larger real figure, because the count is the truth either way.
    if (row.operation === "source_leads") {
      requestedCount += row.requestedCount;
      if (unresolved || !countKnown) candidateCount += row.requestedCount;
      else candidateCount += actualCount as number;
    }

    if (unresolved) {
      committedMicroUsd += row.costCapMicroUsd;
      if (inWindow) windowMicroUsd += row.costCapMicroUsd;
      continue;
    }
    const actual = row.actualCostMicroUsd;
    const known = typeof actual === "number" && Number.isSafeInteger(actual) && actual >= 0;
    const cost = known ? (actual as number) : row.costCapMicroUsd;
    spentMicroUsd += cost;
    if (inWindow) windowMicroUsd += cost;
  }
  return {
    /** Spent or committed by requests made inside the window; 0 without one. */
    windowMicroUsd,
    committedMicroUsd,
    spentMicroUsd,
    totalMicroUsd: committedMicroUsd + spentMicroUsd,
    dispatches: rows.length,
    /** Candidates this envelope has actually consumed. The figure the candidate gate uses. */
    candidateCount,
    /** The raw sum of what was asked for, kept for diagnosis only. */
    requestedCount,
  };
}

/**
 * Record the client's approved sourcing envelope on the campaign, after verifying it.
 *
 * Nothing about the envelope is accepted on the caller's word. The document is validated
 * against the reviewed Actor registry and the same structural rules the pipeline applies,
 * its fingerprint is recomputed here, the approval record must reference that exact
 * fingerprint and restate its bounds, and every ceiling stored is read out of the
 * verified document. There are no ceiling arguments to forge.
 *
 * Re-recording the same verified envelope is idempotent, so a duplicate scheduled firing
 * changes nothing. A different envelope is a new client decision: it replaces the stored
 * one and is audited, and because usage is counted per fingerprint it begins its own
 * running total rather than silently extending the previous one.
 */
export async function recordCampaignSourcingEnvelope(
  ctx: MutationCtx,
  args: {
    campaignId: Id<"campaigns">;
    envelopeDocument: unknown;
    approvalRecord: unknown;
  },
) {
  const campaign = await ctx.db.get(args.campaignId);
  if (!campaign) throw new Error("campaign not found");
  const verified = verifySourcingEnvelopeDocument(args.envelopeDocument);
  const approval = verifySourcingApproval(args.approvalRecord, verified);
  if (verified.campaignSlug !== campaign.slug) {
    throw new Error("sourcing envelope belongs to a different campaign");
  }
  if (verified.environment !== campaign.environment) {
    throw new Error("sourcing envelope belongs to a different environment");
  }
  const allowedActors = verified.providers
    .map((entry) => ({ actorId: entry.actorId, buildId: entry.buildId }))
    .sort((left, right) => (left.actorId + left.buildId < right.actorId + right.buildId ? -1 : 1));

  if (campaign.sourcingEnvelopeSha256 === verified.fingerprint) {
    // Already recorded. The stored bounds were derived from this same document, so there
    // is nothing to reconcile and nothing to change.
    return { recorded: false as const, envelopeSha256: verified.fingerprint };
  }
  const now = Date.now();
  await ctx.db.patch(args.campaignId, {
    sourcingEnvelopeSha256: verified.fingerprint,
    sourcingMaxTotalCostMicroUsd: verified.maxTotalCostMicroUsd,
    sourcingMaxTotalCandidates: verified.maxTotalCandidates,
    sourcingMaxTotalLeads: verified.maxTotalLeads,
    sourcingMaxProviderDispatches: verified.maxProviderDispatches,
    // Written even when absent, so replacing a weekly-limited envelope clears the old limit.
    sourcingMaxCostPer7DaysMicroUsd: verified.maxCostPer7DaysMicroUsd,
    sourcingAllowedActors: allowedActors,
    sourcingApprovalStatement: approval.approvalStatement,
    sourcingApprovedAt: approval.approvedAt,
    sourcingEnvelopeRecordedAt: now,
    updatedAt: now,
  });
  await insertAuditEvent(ctx, {
    campaignId: args.campaignId,
    eventType: "sourcing_envelope_recorded",
    source: "convex",
    previousState: campaign.sourcingEnvelopeSha256 === undefined ? "none" : "replaced",
    resultingState: "approved",
  });
  return { recorded: true as const, envelopeSha256: verified.fingerprint };
}

/**
 * The campaign-wide gate, applied to every provider request of a campaign that has an
 * approved envelope.
 *
 * Every ceiling is claimed before the provider run row exists, which is before the
 * caller may contact the provider at all.
 */
async function assertWithinCampaignEnvelope(
  ctx: MutationCtx,
  campaign: { _id: Id<"campaigns">; sourcingEnvelopeSha256?: string; sourcingMaxTotalCostMicroUsd?: number;
    sourcingMaxTotalCandidates?: number; sourcingMaxProviderDispatches?: number;
    sourcingMaxCostPer7DaysMicroUsd?: number;
    sourcingAllowedActors?: Array<{ actorId: string; buildId: string }> },
  request: {
    operation: string; costCapMicroUsd: number; requestedCount: number;
    actorId?: string; buildId?: string;
  },
): Promise<string | undefined> {
  const envelopeSha256 = campaign.sourcingEnvelopeSha256;
  if (envelopeSha256 === undefined) return undefined;
  // Ceilings must be present and usable whenever a fingerprint is. A stored envelope
  // that cannot be read as a boundary is refused rather than treated as unlimited.
  const costCeiling = campaign.sourcingMaxTotalCostMicroUsd;
  const candidateCeiling = campaign.sourcingMaxTotalCandidates;
  const dispatchCeiling = campaign.sourcingMaxProviderDispatches;
  if (!Number.isSafeInteger(costCeiling) || (costCeiling as number) < 1
    || !Number.isSafeInteger(candidateCeiling) || (candidateCeiling as number) < 1
    || !Number.isSafeInteger(dispatchCeiling) || (dispatchCeiling as number) < 1) {
    throw new Error("the approved sourcing envelope could not be read");
  }
  // Only an Actor the client approved, at the build they approved it at, may run under
  // this envelope. A missing identity is refused rather than waved through, and a
  // matching Actor at a newer build is refused too: that is a different approval.
  const allowed = campaign.sourcingAllowedActors ?? [];
  if (allowed.length < 1) throw new Error("the approved sourcing envelope could not be read");
  if (!request.actorId || !request.buildId) {
    throw new Error("provider request does not identify an approved actor and build");
  }
  if (!allowed.some((entry) => entry.actorId === request.actorId && entry.buildId === request.buildId)) {
    throw new Error("provider request names an actor or build the approved envelope does not permit");
  }
  const weeklyCeiling = campaign.sourcingMaxCostPer7DaysMicroUsd;
  if (weeklyCeiling !== undefined && (!Number.isSafeInteger(weeklyCeiling) || weeklyCeiling < 1)) {
    throw new Error("the approved sourcing envelope could not be read");
  }
  const usage = await campaignEnvelopeUsage(ctx, campaign._id, envelopeSha256, Date.now() - SOURCING_WEEK_MS);
  if (usage.totalMicroUsd + request.costCapMicroUsd > (costCeiling as number)) {
    throw new Error("provider request exceeds the approved campaign sourcing budget");
  }
  if (weeklyCeiling !== undefined && usage.windowMicroUsd + request.costCapMicroUsd > weeklyCeiling) {
    throw new Error("provider request exceeds the approved weekly sourcing budget");
  }
  if (usage.dispatches + 1 > (dispatchCeiling as number)) {
    throw new Error("provider request exceeds the approved campaign sourcing call limit");
  }
  // The candidate ceiling limits how many new people the campaign may source. Later
  // provider stages inspect those same people; counting them again here would make a
  // full source batch unable to validate or verify any of its own results.
  if (request.operation === "source_leads"
    && usage.candidateCount + request.requestedCount > (candidateCeiling as number)) {
    throw new Error("provider request exceeds the approved campaign candidate limit");
  }
  return envelopeSha256;
}

export type PrepareProviderRunArgs = {
  campaignId: Id<"campaigns">;
  pipelineRunId: Id<"pipelineRuns">;
  provider: "apify" | "inbox-insiders" | "instantly" | "convex";
  operation: string;
  requestId: string;
  requestSha256: string;
  actorId?: string;
  buildId?: string;
  recordCap: number;
  costCapMicroUsd: number;
  requestedCount: number;
  estimatedCostMicroUsd: number;
  candidateSourceKeys?: string[];
};

export async function prepareProviderRun(ctx: MutationCtx, args: PrepareProviderRunArgs) {
    const campaign = await ctx.db.get(args.campaignId);
    if (!campaign) throw new Error("campaign not found");
    const operation = normalizedText(args.operation, "operation", 100);
    const requestId = normalizedText(args.requestId, "requestId", REQUEST_ID_MAX_LENGTH);
    const requestSha256 = assertSha256(args.requestSha256);
    const actorId = optionalText(args.actorId, "actorId", 200);
    const buildId = optionalText(args.buildId, "buildId", 200);
    const candidateSourceKeys = args.candidateSourceKeys?.map((value) =>
      normalizedText(value, "candidateSourceKey", 500));
    if (candidateSourceKeys !== undefined) {
      if (operation === "source_leads") throw new Error("source request cannot carry candidate snapshot");
      if (candidateSourceKeys.length !== args.requestedCount) throw new Error("candidate snapshot count mismatch");
      if (new Set(candidateSourceKeys).size !== candidateSourceKeys.length) {
        throw new Error("candidate snapshot contains duplicates");
      }
    } else if (operation !== "source_leads" && requestId.startsWith("bounded-sourcing-v1:")) {
      throw new Error("downstream provider request requires candidate snapshot");
    }
    validateRunCaps(args.recordCap, args.costCapMicroUsd, args.requestedCount, args.estimatedCostMicroUsd);
    const identity = {
      provider: args.provider, operation, requestSha256, actorId, buildId,
      recordCap: args.recordCap, costCapMicroUsd: args.costCapMicroUsd,
      requestedCount: args.requestedCount, estimatedCostMicroUsd: args.estimatedCostMicroUsd,
      candidateSourceKeys,
    };
    const existing = await ctx.db.query("providerRuns")
      .withIndex("by_campaign_request", (q) => q.eq("campaignId", args.campaignId).eq("requestId", requestId))
      .unique();
    if (existing) {
      if (existing.environment !== campaign.environment || !samePreparedIdentity(existing, identity)) {
        throw new Error("requestId collision");
      }
      return { runId: existing._id, status: existing.status, reused: true };
    }
    // A replayed request returns above without reaching this gate, so idempotent
    // reuse can never be refused for budget and never double-counts.
    const pipelineRun = await ctx.db.get(args.pipelineRunId);
    if (!pipelineRun || pipelineRun.campaignId !== args.campaignId || pipelineRun.environment !== campaign.environment) {
      throw new Error("provider run does not belong to the pipeline run");
    }
    const budgetMicroUsd = typeof pipelineRun.budgetMicroUsd === "number"
      && Number.isSafeInteger(pipelineRun.budgetMicroUsd)
      && pipelineRun.budgetMicroUsd >= 0
      ? pipelineRun.budgetMicroUsd
      : 0;
    const usage = await runBudgetUsage(ctx, args.pipelineRunId);
    if (usage.totalMicroUsd + args.costCapMicroUsd > budgetMicroUsd) {
      throw new Error("provider request exceeds the run budget");
    }
    // The campaign-wide envelope is the outer boundary and the per-run budget above is
    // defence in depth inside it. Both are claimed before the row exists, so neither
    // can be exceeded by a call that has already been made.
    const sourcingEnvelopeSha256 = await assertWithinCampaignEnvelope(ctx, campaign, {
      operation,
      costCapMicroUsd: args.costCapMicroUsd,
      requestedCount: args.requestedCount,
      actorId,
      buildId,
    });
    const now = Date.now();
    const runId = await ctx.db.insert("providerRuns", {
      campaignId: args.campaignId, environment: campaign.environment, provider: args.provider,
      pipelineRunId: args.pipelineRunId,
      operation, requestId, requestSha256, actorId, buildId, status: "prepared",
      recordCap: args.recordCap, costCapMicroUsd: args.costCapMicroUsd,
      requestedCount: args.requestedCount, estimatedCostMicroUsd: args.estimatedCostMicroUsd,
      capBreached: false, preparedAt: now,
      ...(candidateSourceKeys === undefined ? {} : { candidateSourceKeys }),
      ...(sourcingEnvelopeSha256 === undefined ? {} : { sourcingEnvelopeSha256 }),
    });
    return { runId, status: "prepared" as const, reused: false };
}

export const prepare = internalMutation({
  args: {
    campaignId: v.id("campaigns"), pipelineRunId: v.id("pipelineRuns"),
    provider, operation: v.string(), requestId: v.string(),
    requestSha256: v.string(), actorId: v.optional(v.string()), buildId: v.optional(v.string()),
    recordCap: v.number(), costCapMicroUsd: v.number(), requestedCount: v.number(),
    estimatedCostMicroUsd: v.number(),
    candidateSourceKeys: v.optional(v.array(v.string())),
  },
  handler: prepareProviderRun,
});

export const recordSourcingEnvelope = internalMutation({
  args: { campaignId: v.id("campaigns"), envelopeDocument: v.any(), approvalRecord: v.any() },
  handler: recordCampaignSourcingEnvelope,
});

export const sourcingEnvelopeUsage = internalQuery({
  args: { campaignId: v.id("campaigns"), envelopeSha256: v.string() },
  handler: async (ctx, args) => await campaignEnvelopeUsage(ctx, args.campaignId, assertSha256(args.envelopeSha256)),
});

export async function markProviderRunAttempted(
  ctx: MutationCtx,
  args: { campaignId: Id<"campaigns">; runId: Id<"providerRuns"> },
) {
    const run = await ctx.db.get(args.runId);
    if (!run || run.campaignId !== args.campaignId) throw new Error("provider run does not belong to campaign");
    const campaign = await ctx.db.get(args.campaignId);
    if (!campaign || run.environment !== campaign.environment) throw new Error("provider run environment mismatch");
    if (run.status !== "prepared") throw new Error("provider run is not prepared");
    const attemptedAt = Date.now();
    await ctx.db.patch(run._id, { status: "attempted", attemptedAt });
    await insertAuditEvent(ctx, {
      campaignId: args.campaignId, providerRunId: run._id, eventType: "provider_run_started",
      source: run.provider, previousState: "prepared", resultingState: "attempted",
    });
    return { runId: run._id, status: "attempted" as const };
}

export const markAttempted = internalMutation({
  args: { campaignId: v.id("campaigns"), runId: v.id("providerRuns") },
  handler: markProviderRunAttempted,
});

export async function recordProviderExternalRun(
  ctx: MutationCtx,
  args: {
    campaignId: Id<"campaigns">;
    runId: Id<"providerRuns">;
    externalRunId: string;
    datasetId?: string;
    providerStatusRaw?: string;
  },
) {
  const run = await ctx.db.get(args.runId);
  if (!run || run.campaignId !== args.campaignId) throw new Error("provider run does not belong to campaign");
  if (run.status !== "attempted") throw new Error("provider run is not attempted");
  const externalRunId = normalizedText(args.externalRunId, "externalRunId", 200);
  const collision = await ctx.db.query("providerRuns")
    .withIndex("by_campaign_provider_external_run", (q) =>
      q.eq("campaignId", args.campaignId).eq("provider", run.provider).eq("externalRunId", externalRunId))
    .unique();
  if (collision && collision._id !== run._id) throw new Error("externalRunId collision");
  if (run.externalRunId !== undefined && run.externalRunId !== externalRunId) {
    throw new Error("provider external run identity conflict");
  }
  const datasetId = optionalText(args.datasetId, "datasetId", 200);
  if (run.datasetId !== undefined && datasetId !== undefined && run.datasetId !== datasetId) {
    throw new Error("provider dataset identity conflict");
  }
  await ctx.db.patch(run._id, {
    externalRunId,
    datasetId: datasetId ?? run.datasetId,
    providerStatusRaw: optionalText(args.providerStatusRaw, "providerStatusRaw", 200),
  });
  return { runId: run._id, status: "attempted" as const, externalRunId, datasetId: datasetId ?? run.datasetId };
}

export const recordExternalRun = internalMutation({
  args: {
    campaignId: v.id("campaigns"), runId: v.id("providerRuns"), externalRunId: v.string(),
    datasetId: v.optional(v.string()), providerStatusRaw: v.optional(v.string()),
  },
  handler: recordProviderExternalRun,
});

export type CompleteProviderRunArgs = {
  campaignId: Id<"campaigns">;
  runId: Id<"providerRuns">;
  externalRunId?: string;
  datasetId?: string;
  actualCount: number;
  actualCostMicroUsd: number;
  providerStatusRaw?: string;
};

export async function completeProviderRun(ctx: MutationCtx, args: CompleteProviderRunArgs) {
    const run = await ctx.db.get(args.runId);
    if (!run || run.campaignId !== args.campaignId) throw new Error("provider run does not belong to campaign");
    if (run.status === "complete") return { runId: run._id, status: run.status };
    const recoveringMissingUsage = run.status === "needs_review"
      && run.errorCode === "apify_usage_ambiguous"
      && run.providerStatusRaw === "SUCCEEDED";
    const recoveringMisclassifiedErrorDataset = run.status === "failed"
      && run.errorCode === "apify_provider_error_dataset"
      && run.providerStatusRaw === "SUCCEEDED"
      && run.externalRunId !== undefined
      && run.datasetId !== undefined
      && run.actualCostMicroUsd !== undefined;
    if (run.status !== "attempted" && !recoveringMissingUsage && !recoveringMisclassifiedErrorDataset) {
      throw new Error("provider run is not attempted");
    }
    assertNonNegativeInteger(args.actualCount, "actualCount");
    assertNonNegativeInteger(args.actualCostMicroUsd, "actualCostMicroUsd");
    const incomingExternalRunId = optionalText(args.externalRunId, "externalRunId", 200);
    if (run.externalRunId !== undefined && incomingExternalRunId !== undefined && run.externalRunId !== incomingExternalRunId) {
      throw new Error("provider external run identity conflict");
    }
    const externalRunId = incomingExternalRunId ?? run.externalRunId;
    if (externalRunId !== undefined) {
      const collision = await ctx.db.query("providerRuns")
        .withIndex("by_campaign_provider_external_run", (q) =>
          q.eq("campaignId", args.campaignId).eq("provider", run.provider).eq("externalRunId", externalRunId))
        .unique();
      if (collision && collision._id !== run._id) throw new Error("externalRunId collision");
    }
    const incomingDatasetId = optionalText(args.datasetId, "datasetId", 200);
    if (run.datasetId !== undefined && incomingDatasetId !== undefined && run.datasetId !== incomingDatasetId) {
      throw new Error("provider dataset identity conflict");
    }
    const datasetId = incomingDatasetId ?? run.datasetId;
    const capBreached = args.actualCount > run.recordCap || args.actualCostMicroUsd > run.costCapMicroUsd;
    const status = capBreached ? "needs_review" as const : "complete" as const;
    const now = Date.now();
    await ctx.db.patch(run._id, {
      externalRunId, datasetId,
      actualCount: args.actualCount, actualCostMicroUsd: args.actualCostMicroUsd,
      providerStatusRaw: optionalText(args.providerStatusRaw, "providerStatusRaw", 200),
      capBreached, status, errorCode: capBreached ? "cap_breached" : undefined, completedAt: now,
    });
    await insertAuditEvent(ctx, {
      campaignId: args.campaignId, providerRunId: run._id,
      eventType: capBreached ? "provider_run_failed" : "provider_run_completed", source: run.provider,
      reasonCode: capBreached ? "cap_breached" : undefined,
      previousState: run.status, resultingState: status,
    });
    return { runId: run._id, status };
}

export async function reconcileCompletedApifyCost(ctx: MutationCtx, args: {
  campaignId: Id<"campaigns">; environment: "development" | "staging" | "production";
  externalRunId: string; datasetId: string;
  expectedPreviousCostMicroUsd: number; settledCostMicroUsd: number;
}) {
  const externalRunId = normalizedText(args.externalRunId, "externalRunId", 200);
  const datasetId = normalizedText(args.datasetId, "datasetId", 200);
  const run = await ctx.db.query("providerRuns")
    .withIndex("by_campaign_provider_external_run", (q) =>
      q.eq("campaignId", args.campaignId).eq("provider", "apify").eq("externalRunId", externalRunId))
    .unique();
  if (!run || run.environment !== args.environment || run.datasetId !== datasetId
    || run.status !== "complete" || run.providerStatusRaw !== "SUCCEEDED") {
    throw new Error("completed Apify receipt mismatch");
  }
  assertNonNegativeInteger(args.expectedPreviousCostMicroUsd, "expectedPreviousCostMicroUsd");
  assertNonNegativeInteger(args.settledCostMicroUsd, "settledCostMicroUsd");
  if (args.settledCostMicroUsd === run.actualCostMicroUsd) {
    return { providerRunId: run._id, previousCostMicroUsd: run.actualCostMicroUsd,
      settledCostMicroUsd: run.actualCostMicroUsd, reused: true };
  }
  if (run.actualCostMicroUsd !== args.expectedPreviousCostMicroUsd
    || args.settledCostMicroUsd < run.actualCostMicroUsd
    || args.settledCostMicroUsd > run.costCapMicroUsd) {
    throw new Error("Apify cost correction conflicts with saved receipt or call cap");
  }
  await ctx.db.patch(run._id, { actualCostMicroUsd: args.settledCostMicroUsd });
  await insertAuditEvent(ctx, {
    campaignId: args.campaignId, providerRunId: run._id,
    eventType: "provider_run_cost_reconciled", source: "apify",
    previousState: String(run.actualCostMicroUsd),
    resultingState: String(args.settledCostMicroUsd),
  });
  return { providerRunId: run._id, previousCostMicroUsd: run.actualCostMicroUsd,
    settledCostMicroUsd: args.settledCostMicroUsd, reused: false };
}

export const complete = internalMutation({
  args: {
    campaignId: v.id("campaigns"), runId: v.id("providerRuns"),
    externalRunId: v.optional(v.string()), datasetId: v.optional(v.string()),
    actualCount: v.number(), actualCostMicroUsd: v.number(),
    providerStatusRaw: v.optional(v.string()),
  },
  handler: completeProviderRun,
});

export type FailProviderRunArgs = {
  campaignId: Id<"campaigns">;
  runId: Id<"providerRuns">;
  errorCode: string;
  actualCount: number;
  actualCostMicroUsd: number;
  providerStatusRaw?: string;
  providerDiagnosticJson?: string;
};

export async function failProviderRun(ctx: MutationCtx, args: FailProviderRunArgs) {
    const run = await ctx.db.get(args.runId);
    if (!run || run.campaignId !== args.campaignId) throw new Error("provider run does not belong to campaign");
    if (run.status === "failed") return { runId: run._id, status: run.status };
    if (run.status !== "prepared" && run.status !== "attempted") throw new Error("provider run cannot fail from its current state");
    assertNonNegativeInteger(args.actualCount, "actualCount");
    assertNonNegativeInteger(args.actualCostMicroUsd, "actualCostMicroUsd");
    if (run.status === "prepared" && (args.actualCount !== 0 || args.actualCostMicroUsd !== 0)) {
      throw new Error("pre-attempt failure cannot report provider usage");
    }
    const errorCode = normalizedText(args.errorCode, "errorCode", 100);
    const capBreached = args.actualCount > run.recordCap || args.actualCostMicroUsd > run.costCapMicroUsd;
    const status = capBreached ? "needs_review" as const : "failed" as const;
    await ctx.db.patch(run._id, {
      status, capBreached, actualCount: args.actualCount, actualCostMicroUsd: args.actualCostMicroUsd,
      providerStatusRaw: optionalText(args.providerStatusRaw, "providerStatusRaw", 200),
      providerDiagnosticJson: optionalText(args.providerDiagnosticJson, "providerDiagnosticJson", 1000),
      errorCode: capBreached ? "cap_breached" : errorCode, completedAt: Date.now(),
    });
    await insertAuditEvent(ctx, {
      campaignId: args.campaignId, providerRunId: run._id, eventType: "provider_run_failed",
      source: run.provider, reasonCode: capBreached ? "cap_breached" : errorCode,
      previousState: run.status, resultingState: status,
    });
    return { runId: run._id, status };
}

export const fail = internalMutation({
  args: {
    campaignId: v.id("campaigns"), runId: v.id("providerRuns"), errorCode: v.string(),
    actualCount: v.number(), actualCostMicroUsd: v.number(), providerStatusRaw: v.optional(v.string()),
    providerDiagnosticJson: v.optional(v.string()),
  },
  handler: failProviderRun,
});

export async function markProviderRunNeedsReview(
  ctx: MutationCtx,
  args: {
    campaignId: Id<"campaigns">;
    runId: Id<"providerRuns">;
    reasonCode: string;
    providerStatusRaw?: string;
    /**
     * Whatever the provider did state. An outcome can be uncertain in one respect and known in
     * another: a run that reported its cost but not its output count is only ambiguous about the
     * count. Storing the half that is known stops the campaign being charged its full ceiling
     * for a call whose real cost was never in doubt.
     */
    actualCount?: number;
    actualCostMicroUsd?: number;
  },
) {
    const run = await ctx.db.get(args.runId);
    if (!run || run.campaignId !== args.campaignId) throw new Error("provider run does not belong to campaign");
    const reasonCode = normalizedText(args.reasonCode, "reasonCode", 100);
    if (args.actualCount !== undefined) assertNonNegativeInteger(args.actualCount, "actualCount");
    if (args.actualCostMicroUsd !== undefined) {
      assertNonNegativeInteger(args.actualCostMicroUsd, "actualCostMicroUsd");
    }
    if (run.status === "needs_review") {
      if (run.errorCode === reasonCode) return { runId: run._id, status: run.status };
      if (run.errorCode !== "apify_usage_ambiguous" || reasonCode !== "apify_dataset_count_mismatch") {
        throw new Error("provider run review reason is not recoverable");
      }
      await ctx.db.patch(run._id, {
        errorCode: reasonCode,
        providerStatusRaw: optionalText(args.providerStatusRaw, "providerStatusRaw", 200),
        ...(args.actualCount === undefined ? {} : { actualCount: args.actualCount }),
        ...(args.actualCostMicroUsd === undefined ? {} : { actualCostMicroUsd: args.actualCostMicroUsd }),
      });
      await insertAuditEvent(ctx, {
        campaignId: args.campaignId, providerRunId: run._id, eventType: "provider_run_failed",
        source: run.provider, reasonCode, previousState: "needs_review", resultingState: "needs_review",
      });
      return { runId: run._id, status: "needs_review" as const };
    }
    if (run.status !== "attempted") throw new Error("only an attempted provider run can require review");
    await ctx.db.patch(run._id, {
      status: "needs_review", errorCode: reasonCode,
      providerStatusRaw: optionalText(args.providerStatusRaw, "providerStatusRaw", 200),
      ...(args.actualCount === undefined ? {} : { actualCount: args.actualCount }),
      ...(args.actualCostMicroUsd === undefined ? {} : { actualCostMicroUsd: args.actualCostMicroUsd }),
    });
    await insertAuditEvent(ctx, {
      campaignId: args.campaignId, providerRunId: run._id, eventType: "provider_run_failed",
      source: run.provider, reasonCode, previousState: "attempted", resultingState: "needs_review",
    });
    return { runId: run._id, status: "needs_review" as const };
}

export const markNeedsReview = internalMutation({
  args: {
    campaignId: v.id("campaigns"), runId: v.id("providerRuns"), reasonCode: v.string(),
    providerStatusRaw: v.optional(v.string()),
    actualCount: v.optional(v.number()), actualCostMicroUsd: v.optional(v.number()),
  },
  handler: markProviderRunNeedsReview,
});

export async function providerRunByRequest(
  ctx: QueryCtx,
  args: { campaignId: Id<"campaigns">; requestId: string },
) {
    const requestId = normalizedText(args.requestId, "requestId", REQUEST_ID_MAX_LENGTH);
    return await ctx.db.query("providerRuns")
      .withIndex("by_campaign_request", (q) => q.eq("campaignId", args.campaignId).eq("requestId", requestId))
      .unique();
}

export const byRequest = internalQuery({
  args: { campaignId: v.id("campaigns"), requestId: v.string() },
  handler: providerRunByRequest,
});
