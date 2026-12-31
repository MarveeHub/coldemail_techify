import { mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { candidateInput as sourcedCandidate, linkedinProfileKey } from "./leads";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { v } from "convex/values";
import {
  employmentValidationStatus,
  environment,
  infrastructureOrderStatus,
  infrastructureSource,
  instantlyUploadReviewReason,
  qualificationStatus,
  routingState,
  sourcingBatchStage,
  sourcingBatchStatus,
  verificationStatus,
} from "./model";
import {
  assertNonNegativeInteger,
  assertReasonCode,
  assertTimestamp,
  normalizedDomain,
  normalizedEmail,
  normalizedText,
  optionalText,
} from "./lib/validation";
import { adjustCampaignStats, ensureCampaignStats } from "./lib/stats";
import { insertAuditEvent } from "./lib/audit";
import { readCampaignReadiness } from "./lib/readiness";
import {
  recordInfrastructureOrderRow,
  upsertDomainRow,
  upsertMailboxRow,
} from "./lib/infrastructure";
import { evaluateUploadEligibility } from "./lib/leadUpload";
import {
  completeProviderRun,
  failProviderRun,
  markProviderRunAttempted,
  markProviderRunNeedsReview,
  campaignEnvelopeUsage,
  SOURCING_WEEK_MS,
  prepareProviderRun,
  providerRunByRequest,
  recordCampaignSourcingEnvelope,
  recordProviderExternalRun,
  reconcileCompletedApifyCost as reconcileProviderCost,
} from "./providerRuns";

const MIN_LOCK_MS = 60_000;
const MAX_LOCK_MS = 4 * 60 * 60 * 1000;

function requireServiceToken(value: string): void {
  const runtime = globalThis as typeof globalThis & {
    process?: { env?: Record<string, string | undefined> };
  };
  const expected = runtime.process?.env?.PIPELINE_SERVICE_TOKEN;
  if (!expected || value.length !== expected.length || value !== expected) {
    throw new Error("pipeline authentication failed");
  }
}

function normalizedSlug(value: string): string {
  const slug = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("invalid campaign slug");
  return slug;
}

function assertLockDuration(value: number): void {
  if (!Number.isSafeInteger(value) || value < MIN_LOCK_MS || value > MAX_LOCK_MS) {
    throw new Error("lock duration must be between 60000 and 14400000 milliseconds");
  }
}

function assertInstantlyCampaignId(value: string): string {
  const id = value.trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    throw new Error("invalid Instantly campaign ID");
  }
  return id;
}

function assertSha256(value: string): string {
  const sha256 = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("invalid desired state SHA-256");
  return sha256;
}

function assertInstantlyStatus(value: number): void {
  if (![-99, -2, -1, 0, 1, 2, 3, 4].includes(value)) throw new Error("invalid Instantly campaign status");
}

type PipelineCtx = MutationCtx | QueryCtx;

async function requireOwnedRun(ctx: PipelineCtx, args: { runId: Id<"pipelineRuns">; environment: "development" | "staging" | "production"; lockToken: string }) {
  const run = await ctx.db.get(args.runId);
  if (!run || run.environment !== args.environment) throw new Error("pipeline run environment mismatch");
  if (run.lockToken !== args.lockToken) throw new Error("pipeline lock ownership mismatch");
  if (run.status !== "running") throw new Error("pipeline run is not active");
  if (run.lockExpiresAt <= Date.now()) throw new Error("pipeline lock expired");
  return run;
}

function providerRunSnapshot(run: Doc<"providerRuns">) {
  return {
    providerRunId: run._id,
    provider: run.provider,
    operation: run.operation,
    requestId: run.requestId,
    requestSha256: run.requestSha256,
    actorId: run.actorId ?? null,
    buildId: run.buildId ?? null,
    status: run.status,
    externalRunId: run.externalRunId ?? null,
    datasetId: run.datasetId ?? null,
    recordCap: run.recordCap,
    costCapMicroUsd: run.costCapMicroUsd,
    requestedCount: run.requestedCount,
    estimatedCostMicroUsd: run.estimatedCostMicroUsd,
    candidateSourceKeys: run.candidateSourceKeys ?? null,
    actualCount: run.actualCount ?? null,
    actualCostMicroUsd: run.actualCostMicroUsd ?? null,
    providerStatusRaw: run.providerStatusRaw ?? null,
    capBreached: run.capBreached,
    errorCode: run.errorCode ?? null,
    providerDiagnosticJson: run.providerDiagnosticJson ?? null,
  };
}

function assertUuid(value: string, label: string): string {
  const id = value.trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    throw new Error(`invalid ${label}`);
  }
  return id;
}

function requirePreparedInstantlyCampaign(
  campaign: Doc<"campaigns"> | null,
  environmentValue: "development" | "staging" | "production",
): asserts campaign is Doc<"campaigns"> & {
  instantlyCampaignId: string;
  instantlyDesiredStateSha256: string;
  instantlyReconciledAt: number;
} {
  if (!campaign || campaign.environment !== environmentValue) throw new Error("campaign environment mismatch");
  if (campaign.instantlyCampaignStatus !== 2 || campaign.instantlyCampaignId === undefined ||
    campaign.instantlyDesiredStateSha256 === undefined || campaign.instantlyReconciledAt === undefined) {
    throw new Error("Instantly campaign is not reconciled and paused");
  }
  assertInstantlyCampaignId(campaign.instantlyCampaignId);
  assertSha256(campaign.instantlyDesiredStateSha256);
  if (!Number.isSafeInteger(campaign.instantlyReconciledAt) || campaign.instantlyReconciledAt <= 0) {
    throw new Error("Instantly campaign reconciliation timestamp is invalid");
  }
}

function uploadRequestId(
  campaign: Doc<"campaigns"> & { instantlyCampaignId: string },
  lead: Doc<"leads">,
): string {
  return [
    "instantly-lead-upload-v1",
    campaign.environment,
    campaign._id,
    campaign.instantlyCampaignId,
    lead._id,
    lead.normalizedEmail,
  ].join(":");
}

function hasOrphanedUploadMetadata(lead: Doc<"leads">): boolean {
  return lead.instantlyUploadState === undefined && [
    lead.instantlyUploadRequestId,
    lead.instantlyUploadRequestSha256,
    lead.instantlyUploadCampaignId,
    lead.instantlyLeadId,
    lead.instantlyUploadPreparedAt,
    lead.instantlyUploadAttemptedAt,
    lead.instantlyUploadedAt,
    lead.instantlyUploadErrorCode,
  ].some((value) => value !== undefined);
}

function requireUploadIdentity(
  lead: Doc<"leads">,
  campaign: Doc<"campaigns"> & { instantlyCampaignId: string },
  requestId: string,
  requestSha256: string,
): void {
  if (lead.instantlyUploadRequestId !== requestId || requestId !== uploadRequestId(campaign, lead)) {
    throw new Error("Instantly lead upload request identity mismatch");
  }
  if (lead.instantlyUploadRequestSha256 !== requestSha256) {
    throw new Error("Instantly lead upload payload identity mismatch");
  }
  if (lead.instantlyUploadCampaignId !== campaign.instantlyCampaignId) {
    throw new Error("Instantly lead upload campaign identity mismatch");
  }
}

async function auditUploadTransition(
  ctx: MutationCtx,
  lead: Doc<"leads">,
  previousState: string,
  resultingState: string,
  reasonCode?: string,
): Promise<void> {
  await insertAuditEvent(ctx, {
    campaignId: lead.campaignId,
    leadId: lead._id,
    eventType: "instantly_lead_upload_state_changed",
    source: "instantly",
    previousState,
    resultingState,
    reasonCode,
  });
}

export const start = mutation({
  args: {
    serviceToken: v.string(), campaignSlug: v.string(), environment,
    runKey: v.string(), lockToken: v.string(), lockDurationMs: v.number(),
    budgetMicroUsd: v.number(),
    // The envelope a sourcing run declares it is working under. Only the fingerprint is
    // accepted, and it must already match one this campaign recorded through
    // `syncSourcingEnvelope`, which verified it. No ceiling crosses this boundary.
    // A run that buys no leads, such as preparing the paused campaign, omits it.
    sourcingEnvelopeSha256: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    assertLockDuration(args.lockDurationMs);
    if (!Number.isSafeInteger(args.budgetMicroUsd) || args.budgetMicroUsd < 0) {
      throw new Error("run budget is invalid");
    }
    const slug = normalizedSlug(args.campaignSlug);
    const runKey = normalizedText(args.runKey, "runKey", 200);
    const lockToken = normalizedText(args.lockToken, "lockToken", 200);
    const now = Date.now();

    let campaign = await ctx.db.query("campaigns")
      .withIndex("by_environment_slug", (q) => q.eq("environment", args.environment).eq("slug", slug))
      .unique();
    if (!campaign) {
      const campaignId = await ctx.db.insert("campaigns", {
        slug, environment: args.environment, sequencer: "instantly", status: "in_progress",
        verificationFreshnessDays: 30, createdAt: now, updatedAt: now,
      });
      campaign = await ctx.db.get(campaignId);
    }
    if (!campaign) throw new Error("campaign creation failed");
    await ensureCampaignStats(ctx, campaign._id);

    if (args.sourcingEnvelopeSha256 !== undefined) {
      // The run names the envelope it believes it is bounded by. It must be the one the
      // campaign already has verified and recorded; a run cannot introduce an envelope.
      const declared = assertSha256(args.sourcingEnvelopeSha256);
      if (campaign.sourcingEnvelopeSha256 !== declared) {
        throw new Error("the approved sourcing envelope for this campaign has not been recorded");
      }
      const ceiling = campaign.sourcingMaxTotalCostMicroUsd;
      if (!Number.isSafeInteger(ceiling) || (ceiling as number) < 1) {
        throw new Error("the approved sourcing envelope could not be read");
      }
      // A run may never be given a per-run budget wider than the campaign envelope, so the
      // narrower control cannot be widened by the run that uses it.
      if (args.budgetMicroUsd > (ceiling as number)) {
        throw new Error("run budget exceeds the approved campaign sourcing budget");
      }
    }

    const duplicate = await ctx.db.query("pipelineRuns")
      .withIndex("by_environment_run_key", (q) => q.eq("environment", args.environment).eq("runKey", runKey))
      .unique();
    if (duplicate) {
      if (duplicate.campaignId !== campaign._id) throw new Error("pipeline run key collision");
      // The stored budget is fixed for the life of the run. A later call may
      // reattach to it but may never restate it, in either direction.
      if ((duplicate.budgetMicroUsd ?? 0) !== args.budgetMicroUsd) {
        throw new Error("pipeline run budget is immutable");
      }
      if (duplicate.sourcingEnvelopeSha256 !== args.sourcingEnvelopeSha256) {
        throw new Error("pipeline run source approval is immutable");
      }
      const ownedRunningRun = duplicate.status === "running" && duplicate.lockToken === lockToken;
      return {
        started: ownedRunningRun,
        reason: ownedRunningRun ? "existing_owned_run" :
          duplicate.status === "running" ? "overlapping_run" : "run_already_finished",
        runId: duplicate._id,
        campaignId: campaign._id,
        status: duplicate.status,
        lockExpiresAt: duplicate.lockExpiresAt,
      };
    }

    const active = await ctx.db.query("pipelineRuns")
      .withIndex("by_campaign_environment_status", (q) =>
        q.eq("campaignId", campaign._id).eq("environment", args.environment).eq("status", "running"))
      .take(2);
    if (active.length > 1) throw new Error("multiple active pipeline runs require review");
    if (active.length === 1 && active[0].lockExpiresAt > now) {
      return {
        started: false,
        reason: "overlapping_run",
        runId: active[0]._id,
        campaignId: campaign._id,
        status: active[0].status,
        lockExpiresAt: active[0].lockExpiresAt,
      };
    }
    if (active.length === 1) {
      await ctx.db.patch(active[0]._id, {
        status: "failed", currentStage: "failed", errorCode: "lock_expired",
        updatedAt: now, completedAt: now,
      });
    }

    const runId = await ctx.db.insert("pipelineRuns", {
      campaignId: campaign._id, environment: args.environment, runKey, status: "running",
      currentStage: "initializing", lockToken, lockExpiresAt: now + args.lockDurationMs,
      startedAt: now, updatedAt: now, budgetMicroUsd: args.budgetMicroUsd,
      sourcingEnvelopeSha256: args.sourcingEnvelopeSha256,
    });
    await ctx.db.patch(campaign._id, { status: "in_progress", updatedAt: now });
    return {
      started: true,
      reason: "started",
      runId,
      campaignId: campaign._id,
      status: "running" as const,
      lockExpiresAt: now + args.lockDurationMs,
    };
  },
});

export const finish = mutation({
  args: { serviceToken: v.string(), runId: v.id("pipelineRuns"), environment, lockToken: v.string() },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await ctx.db.get(args.runId);
    if (!run || run.environment !== args.environment) throw new Error("pipeline run environment mismatch");
    if (run.lockToken !== args.lockToken) throw new Error("pipeline lock ownership mismatch");
    if (run.status === "complete") return { status: "complete" as const, runId: run._id };
    if (run.status !== "running") throw new Error("pipeline run is not active");
    const now = Date.now();
    await ctx.db.patch(run._id, {
      status: "complete", currentStage: "complete", lockExpiresAt: now,
      updatedAt: now, completedAt: now, errorCode: undefined,
    });
    return { status: "complete" as const, runId: run._id };
  },
});

export const fail = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), errorCode: v.string(),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await ctx.db.get(args.runId);
    if (!run || run.environment !== args.environment) throw new Error("pipeline run environment mismatch");
    if (run.lockToken !== args.lockToken) throw new Error("pipeline lock ownership mismatch");
    if (run.status === "failed") return { status: "failed" as const, runId: run._id };
    if (run.status !== "running") throw new Error("pipeline run is not active");
    const now = Date.now();
    await ctx.db.patch(run._id, {
      status: "failed", currentStage: "failed", lockExpiresAt: now,
      updatedAt: now, completedAt: now, errorCode: assertReasonCode(args.errorCode),
    });
    return { status: "failed" as const, runId: run._id };
  },
});

export const status = query({
  args: { serviceToken: v.string(), campaignSlug: v.string(), environment },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const slug = normalizedSlug(args.campaignSlug);
    const campaign = await ctx.db.query("campaigns")
      .withIndex("by_environment_slug", (q) => q.eq("environment", args.environment).eq("slug", slug))
      .unique();
    if (!campaign) return { campaignFound: false, activeRun: null, latestRun: null };
    const active = await ctx.db.query("pipelineRuns")
      .withIndex("by_campaign_environment_status", (q) =>
        q.eq("campaignId", campaign._id).eq("environment", args.environment).eq("status", "running"))
      .first();
    const latest = await ctx.db.query("pipelineRuns")
      .withIndex("by_campaign_environment_started_at", (q) =>
        q.eq("campaignId", campaign._id).eq("environment", args.environment))
      .order("desc")
      .first();
    const sanitize = (run: typeof latest) => run ? {
      runId: run._id, status: run.status, currentStage: run.currentStage,
      startedAt: run.startedAt, updatedAt: run.updatedAt, completedAt: run.completedAt ?? null,
      errorCode: run.errorCode ?? null,
    } : null;
    return {
      campaignFound: true,
      campaign: {
        campaignId: campaign._id, slug: campaign.slug, environment: campaign.environment,
        instantlyCampaignId: campaign.instantlyCampaignId ?? null,
        instantlyCampaignName: campaign.instantlyCampaignName ?? null,
        instantlyCampaignStatus: campaign.instantlyCampaignStatus ?? null,
        instantlyDesiredStateSha256: campaign.instantlyDesiredStateSha256 ?? null,
        instantlyReconciledAt: campaign.instantlyReconciledAt ?? null,
      },
      activeRun: sanitize(active), latestRun: sanitize(latest),
    };
  },
});

export const prepareProviderRequest = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment, lockToken: v.string(),
    provider: v.literal("apify"), operation: v.string(), requestId: v.string(), requestSha256: v.string(),
    actorId: v.optional(v.string()), buildId: v.optional(v.string()), recordCap: v.number(),
    costCapMicroUsd: v.number(), requestedCount: v.number(), estimatedCostMicroUsd: v.number(),
    candidateSourceKeys: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const owned = await requireOwnedRun(ctx, args);
    const prepared = await prepareProviderRun(ctx, {
      campaignId: owned.campaignId,
      pipelineRunId: owned._id,
      provider: args.provider,
      operation: args.operation,
      requestId: args.requestId,
      requestSha256: args.requestSha256,
      actorId: args.actorId,
      buildId: args.buildId,
      recordCap: args.recordCap,
      costCapMicroUsd: args.costCapMicroUsd,
      requestedCount: args.requestedCount,
      estimatedCostMicroUsd: args.estimatedCostMicroUsd,
      candidateSourceKeys: args.candidateSourceKeys,
    });
    const stored = await ctx.db.get(prepared.runId);
    if (!stored) throw new Error("prepared provider run not found");
    return { ...providerRunSnapshot(stored), reused: prepared.reused };
  },
});

export const getProviderRequest = query({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), requestId: v.string(),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const owned = await requireOwnedRun(ctx, args);
    const stored = await providerRunByRequest(ctx, { campaignId: owned.campaignId, requestId: args.requestId });
    return stored ? providerRunSnapshot(stored) : null;
  },
});

export const markProviderRequestAttempted = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), providerRunId: v.id("providerRuns"),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const owned = await requireOwnedRun(ctx, args);
    await markProviderRunAttempted(ctx, { campaignId: owned.campaignId, runId: args.providerRunId });
    const stored = await ctx.db.get(args.providerRunId);
    if (!stored) throw new Error("attempted provider run not found");
    return providerRunSnapshot(stored);
  },
});

export const recordProviderRequestExternalRun = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), providerRunId: v.id("providerRuns"), externalRunId: v.string(),
    datasetId: v.optional(v.string()), providerStatusRaw: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const owned = await requireOwnedRun(ctx, args);
    await recordProviderExternalRun(ctx, {
      campaignId: owned.campaignId,
      runId: args.providerRunId,
      externalRunId: args.externalRunId,
      datasetId: args.datasetId,
      providerStatusRaw: args.providerStatusRaw,
    });
    const stored = await ctx.db.get(args.providerRunId);
    if (!stored) throw new Error("provider run not found after external identity update");
    return providerRunSnapshot(stored);
  },
});

export const completeProviderRequest = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), providerRunId: v.id("providerRuns"),
    externalRunId: v.optional(v.string()), datasetId: v.optional(v.string()),
    actualCount: v.number(), actualCostMicroUsd: v.number(), providerStatusRaw: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const owned = await requireOwnedRun(ctx, args);
    await completeProviderRun(ctx, {
      campaignId: owned.campaignId,
      runId: args.providerRunId,
      externalRunId: args.externalRunId,
      datasetId: args.datasetId,
      actualCount: args.actualCount,
      actualCostMicroUsd: args.actualCostMicroUsd,
      providerStatusRaw: args.providerStatusRaw,
    });
    const stored = await ctx.db.get(args.providerRunId);
    if (!stored) throw new Error("completed provider run not found");
    return providerRunSnapshot(stored);
  },
});

export const failProviderRequest = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), providerRunId: v.id("providerRuns"), errorCode: v.string(),
    actualCount: v.number(), actualCostMicroUsd: v.number(), providerStatusRaw: v.optional(v.string()),
    providerDiagnosticJson: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const owned = await requireOwnedRun(ctx, args);
    await failProviderRun(ctx, {
      campaignId: owned.campaignId,
      runId: args.providerRunId,
      errorCode: args.errorCode,
      actualCount: args.actualCount,
      actualCostMicroUsd: args.actualCostMicroUsd,
      providerStatusRaw: args.providerStatusRaw,
      providerDiagnosticJson: args.providerDiagnosticJson,
    });
    const stored = await ctx.db.get(args.providerRunId);
    if (!stored) throw new Error("failed provider run not found");
    return providerRunSnapshot(stored);
  },
});

export const markProviderRequestNeedsReview = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), providerRunId: v.id("providerRuns"), reasonCode: v.string(),
    providerStatusRaw: v.optional(v.string()),
    // Whatever the provider did state. An outcome uncertain in one respect may be known in
    // another, and the known half must not be thrown away.
    actualCount: v.optional(v.number()), actualCostMicroUsd: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const owned = await requireOwnedRun(ctx, args);
    await markProviderRunNeedsReview(ctx, {
      campaignId: owned.campaignId,
      runId: args.providerRunId,
      reasonCode: args.reasonCode,
      ...(args.actualCount === undefined ? {} : { actualCount: args.actualCount }),
      ...(args.actualCostMicroUsd === undefined ? {} : { actualCostMicroUsd: args.actualCostMicroUsd }),
      providerStatusRaw: args.providerStatusRaw,
    });
    const stored = await ctx.db.get(args.providerRunId);
    if (!stored) throw new Error("review-required provider run not found");
    return providerRunSnapshot(stored);
  },
});

export const recordInstantlyCampaign = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), campaignId: v.string(), campaignName: v.string(),
    remoteStatus: v.number(), desiredStateSha256: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const campaign = await ctx.db.get(run.campaignId);
    if (!campaign || campaign.environment !== args.environment) throw new Error("campaign environment mismatch");
    const campaignName = normalizedText(args.campaignName, "campaignName", 200);
    if (campaign.instantlyCampaignName !== undefined && campaign.instantlyCampaignName !== campaignName) {
      throw new Error("Instantly campaign name is immutable");
    }
    const instantlyCampaignId = assertInstantlyCampaignId(args.campaignId);
    if (campaign.instantlyCampaignId !== undefined && campaign.instantlyCampaignId !== instantlyCampaignId) {
      throw new Error("Instantly campaign identity is immutable");
    }
    assertInstantlyStatus(args.remoteStatus);
    const desiredStateSha256 = args.desiredStateSha256 === undefined ? undefined : assertSha256(args.desiredStateSha256);
    if (desiredStateSha256 !== undefined && args.remoteStatus !== 2) throw new Error("only a paused campaign can be recorded as prepared");
    const now = Date.now();
    await ctx.db.patch(campaign._id, {
      instantlyCampaignId,
      instantlyCampaignName: campaignName,
      instantlyCampaignStatus: args.remoteStatus,
      instantlyDesiredStateSha256: desiredStateSha256,
      instantlyReconciledAt: desiredStateSha256 === undefined ? undefined : now,
      updatedAt: now,
    });
    return { campaignId: campaign._id, instantlyCampaignId, remoteStatus: args.remoteStatus, prepared: desiredStateSha256 !== undefined };
  },
});

/** A separate, client-reviewed upload cap, bound to this source approval and paused campaign. */
export const syncBackgroundUploadApproval = mutation({
  args: {
    serviceToken: v.string(), campaignSlug: v.string(), environment,
    approvalRecord: v.any(),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const campaign = await ctx.db.query("campaigns")
      .withIndex("by_environment_slug", (q) => q.eq("environment", args.environment)
        .eq("slug", normalizedSlug(args.campaignSlug)))
      .unique();
    requirePreparedInstantlyCampaign(campaign, args.environment);
    const row = args.approvalRecord;
    if (!row || typeof row !== "object" || Array.isArray(row)
      || Object.keys(row).sort().join(",") !== [
        "approval_statement", "approved_at", "campaign_slug", "environment", "instantly_campaign_id",
        "max_uploads", "schema_version", "source_envelope_sha256",
      ].sort().join(",")
      || row.schema_version !== 1 || row.campaign_slug !== campaign.slug
      || row.environment !== campaign.environment
      || row.source_envelope_sha256 !== campaign.sourcingEnvelopeSha256
      || row.instantly_campaign_id !== campaign.instantlyCampaignId
      || !Number.isSafeInteger(row.max_uploads) || row.max_uploads < 1
      || typeof campaign.sourcingMaxTotalLeads !== "number"
      || !Number.isSafeInteger(campaign.sourcingMaxTotalLeads)
      || row.max_uploads > campaign.sourcingMaxTotalLeads
      || typeof row.approval_statement !== "string" || !row.approval_statement.trim()
      || typeof row.approved_at !== "string" || !Number.isFinite(Date.parse(row.approved_at))) {
      throw new Error("background upload approval missing, malformed, or stale");
    }
    // The cap belongs to one approval, and an approval is bound to one source envelope. A newly
    // approved envelope is a new client decision, so its uploads count from zero; attempts
    // left unfinished under the old one resume without reserving again.
    const sameApproval = campaign.backgroundUploadSourceEnvelopeSha256 === row.source_envelope_sha256;
    const reserved = sameApproval ? campaign.backgroundUploadReserved ?? 0 : 0;
    if (reserved > row.max_uploads) throw new Error("approved upload cap is below reserved attempts");
    if (reserved > 0 && campaign.backgroundUploadInstantlyCampaignId !== row.instantly_campaign_id) {
      throw new Error("background upload target cannot change after attempts");
    }
    await ctx.db.patch(campaign._id, {
      backgroundUploadMax: row.max_uploads,
      backgroundUploadReserved: reserved,
      backgroundUploadSourceEnvelopeSha256: row.source_envelope_sha256,
      backgroundUploadInstantlyCampaignId: row.instantly_campaign_id,
      updatedAt: Date.now(),
    });
    return { remaining: row.max_uploads - reserved, instantlyCampaignId: campaign.instantlyCampaignId };
  },
});

export const listEligibleLeadUploads = query({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), limit: v.number(),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    if (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 100) {
      throw new Error("lead upload limit must be between 1 and 100");
    }
    const run = await requireOwnedRun(ctx, args);
    const campaign = await ctx.db.get(run.campaignId);
    requirePreparedInstantlyCampaign(campaign, args.environment);
    if (run.sourcingEnvelopeSha256 !== undefined &&
      (campaign.backgroundUploadSourceEnvelopeSha256 !== run.sourcingEnvelopeSha256
        || campaign.backgroundUploadInstantlyCampaignId !== campaign.instantlyCampaignId
        || !Number.isSafeInteger(campaign.backgroundUploadMax))) {
      throw new Error("background upload approval is missing or stale");
    }
    const now = Date.now();
    const unfinished = [];
    for (const state of ["attempted", "prepared"] as const) {
      const rows = await ctx.db.query("leads")
        .withIndex("by_campaign_upload_state_deployable_expires_at", (q) =>
          q.eq("campaignId", campaign._id).eq("instantlyUploadState", state))
        .take(args.limit);
      unfinished.push(...rows);
      if (unfinished.length >= args.limit) break;
    }
    const candidates = await ctx.db.query("leads")
      .withIndex("by_campaign_upload_state_deployable_expires_at", (q) =>
        q.eq("campaignId", campaign._id)
          .eq("instantlyUploadState", undefined)
          .eq("dataDeployable", true)
          .gt("verificationExpiresAt", now))
      .take(100);
    const eligible = [];
    for (const candidate of [...unfinished, ...candidates]) {
      if (eligible.length === args.limit) break;
      const result = await evaluateUploadEligibility(ctx, campaign, candidate, now);
      const unfinishedAttempt = candidate.instantlyUploadState === "attempted"
        || candidate.instantlyUploadState === "prepared";
      if ((!result.eligible && !unfinishedAttempt) || hasOrphanedUploadMetadata(candidate)) continue;
      if (!unfinishedAttempt && run.sourcingEnvelopeSha256 !== undefined
        && eligible.filter((row) => row.uploadState === "not_prepared").length
          >= (campaign.backgroundUploadMax ?? 0) - (campaign.backgroundUploadReserved ?? 0)) continue;
      eligible.push({
        leadId: candidate._id,
        uploadState: candidate.instantlyUploadState ?? "not_prepared",
        normalizedEmail: candidate.normalizedEmail,
        firstName: candidate.firstName ?? null,
        firstNameTrusted: candidate.firstNameTrusted === true,
        lastName: candidate.lastName ?? null,
        currentCompanyName: candidate.currentCompanyName ?? null,
        currentJobTitle: candidate.currentJobTitle ?? candidate.jobTitle ?? null,
        qualificationStatus: candidate.qualificationStatus,
        personalizationLine: candidate.personalizationLine ?? null,
        personalizationBasis: candidate.personalizationBasis ?? null,
        personalizationProvenanceKey: candidate.personalizationProvenanceKey ?? null,
        personalizationSourceUrl: candidate.personalizationSourceUrl ?? null,
        personalizationSourcedAt: candidate.personalizationSourcedAt ?? null,
        instantlyCampaignId: campaign.instantlyCampaignId,
      });
      if (eligible.length === args.limit) break;
    }
    return { campaignId: campaign._id, instantlyCampaignId: campaign.instantlyCampaignId, leads: eligible };
  },
});

export const getLeadUploadCandidate = query({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), leadId: v.id("leads"),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const campaign = await ctx.db.get(run.campaignId);
    requirePreparedInstantlyCampaign(campaign, args.environment);
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.campaignId !== campaign._id) throw new Error("lead does not belong to pipeline campaign");
    const eligibility = await evaluateUploadEligibility(ctx, campaign, lead, Date.now());
    return {
      campaignId: campaign._id,
      campaignSlug: campaign.slug,
      instantlyCampaignName: campaign.instantlyCampaignName ?? campaign.slug,
      instantlyCampaignId: campaign.instantlyCampaignId,
      lead: {
        leadId: lead._id,
        normalizedEmail: lead.normalizedEmail,
        firstName: lead.firstName ?? null,
        firstNameTrusted: lead.firstNameTrusted === true,
        lastName: lead.lastName ?? null,
        currentCompanyName: lead.currentCompanyName ?? null,
        currentJobTitle: lead.currentJobTitle ?? lead.jobTitle ?? null,
        qualificationStatus: lead.qualificationStatus,
        personalizationLine: lead.personalizationLine ?? null,
        personalizationBasis: lead.personalizationBasis ?? null,
        personalizationProvenanceKey: lead.personalizationProvenanceKey ?? null,
        personalizationSourceUrl: lead.personalizationSourceUrl ?? null,
        personalizationSourcedAt: lead.personalizationSourcedAt ?? null,
      },
      eligibility: eligibility.eligible
        ? { eligible: true as const, reason: null }
        : { eligible: false as const, reason: eligibility.reason },
      upload: {
        state: lead.instantlyUploadState ?? "not_prepared" as const,
        requestId: lead.instantlyUploadRequestId ?? null,
        requestSha256: lead.instantlyUploadRequestSha256 ?? null,
        campaignId: lead.instantlyUploadCampaignId ?? null,
        instantlyLeadId: lead.instantlyLeadId ?? null,
        preparedAt: lead.instantlyUploadPreparedAt ?? null,
        attemptedAt: lead.instantlyUploadAttemptedAt ?? null,
        uploadedAt: lead.instantlyUploadedAt ?? null,
        errorCode: lead.instantlyUploadErrorCode ?? null,
      },
    };
  },
});

export const prepareLeadUpload = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), leadId: v.id("leads"), requestSha256: v.string(),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const campaign = await ctx.db.get(run.campaignId);
    requirePreparedInstantlyCampaign(campaign, args.environment);
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.campaignId !== campaign._id) throw new Error("lead does not belong to pipeline campaign");
    const requestSha256 = assertSha256(args.requestSha256);
    const requestId = uploadRequestId(campaign, lead);
    if (lead.instantlyUploadState === "uploaded") {
      requireUploadIdentity(lead, campaign, requestId, requestSha256);
      if (!lead.instantlyLeadId || !lead.instantlyUploadedAt) throw new Error("uploaded lead receipt is incomplete");
      return {
        status: "uploaded" as const, reused: true, requestId,
        instantlyLeadId: lead.instantlyLeadId, instantlyUploadedAt: lead.instantlyUploadedAt,
      };
    }
    if (lead.instantlyUploadState === "prepared") {
      requireUploadIdentity(lead, campaign, requestId, requestSha256);
      return { status: "prepared" as const, reused: true, requestId };
    }
    if (lead.instantlyUploadState === "attempted" || lead.instantlyUploadState === "needs_review") {
      throw new Error("Instantly lead upload cannot be prepared from its current state");
    }
    if (hasOrphanedUploadMetadata(lead)) throw new Error("Instantly lead upload metadata is inconsistent");
    if (run.sourcingEnvelopeSha256 !== undefined) {
      if (campaign.backgroundUploadSourceEnvelopeSha256 !== run.sourcingEnvelopeSha256
        || campaign.backgroundUploadInstantlyCampaignId !== campaign.instantlyCampaignId
        || !Number.isSafeInteger(campaign.backgroundUploadMax)) {
        throw new Error("background upload approval is missing or stale");
      }
      const reserved = campaign.backgroundUploadReserved ?? 0;
      if (reserved >= campaign.backgroundUploadMax!) throw new Error("background upload cap reached");
      await ctx.db.patch(campaign._id, { backgroundUploadReserved: reserved + 1, updatedAt: Date.now() });
    }
    const eligibility = await evaluateUploadEligibility(ctx, campaign, lead, Date.now());
    if (!eligibility.eligible) throw new Error(`lead upload blocked:${eligibility.reason}`);
    const preparedAt = Date.now();
    await ctx.db.patch(lead._id, {
      instantlyUploadState: "prepared",
      instantlyUploadRequestId: requestId,
      instantlyUploadRequestSha256: requestSha256,
      instantlyUploadCampaignId: campaign.instantlyCampaignId,
      instantlyUploadPreparedAt: preparedAt,
      instantlyUploadAttemptedAt: undefined,
      instantlyUploadedAt: undefined,
      instantlyLeadId: undefined,
      instantlyUploadErrorCode: undefined,
      updatedAt: preparedAt,
    });
    await auditUploadTransition(ctx, lead, "not_prepared", "prepared");
    return { status: "prepared" as const, reused: false, requestId };
  },
});

export const markLeadUploadAttempted = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), leadId: v.id("leads"), requestId: v.string(), requestSha256: v.string(),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const campaign = await ctx.db.get(run.campaignId);
    requirePreparedInstantlyCampaign(campaign, args.environment);
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.campaignId !== campaign._id) throw new Error("lead does not belong to pipeline campaign");
    const requestId = normalizedText(args.requestId, "requestId", 1000);
    const requestSha256 = assertSha256(args.requestSha256);
    requireUploadIdentity(lead, campaign, requestId, requestSha256);
    if (lead.instantlyUploadState !== "prepared") {
      throw new Error("only a prepared Instantly lead upload can be attempted");
    }
    const eligibility = await evaluateUploadEligibility(ctx, campaign, lead, Date.now());
    if (!eligibility.eligible) {
      const reviewedAt = Date.now();
      await ctx.db.patch(lead._id, {
        instantlyUploadState: "needs_review",
        instantlyUploadErrorCode: "eligibility_changed_before_attempt",
        updatedAt: reviewedAt,
      });
      await auditUploadTransition(ctx, lead, "prepared", "needs_review", "eligibility_changed_before_attempt");
      return { attempted: false, status: "needs_review" as const, reason: "eligibility_changed_before_attempt" as const };
    }
    const attemptedAt = Date.now();
    await ctx.db.patch(lead._id, {
      instantlyUploadState: "attempted",
      instantlyUploadAttemptedAt: attemptedAt,
      instantlyUploadErrorCode: undefined,
      updatedAt: attemptedAt,
    });
    await auditUploadTransition(ctx, lead, "prepared", "attempted");
    return { attempted: true, status: "attempted" as const, attemptedAt };
  },
});

async function storeLeadUploadReceipt(
  ctx: MutationCtx,
  args: {
    lead: Doc<"leads">;
    campaign: Doc<"campaigns"> & { instantlyCampaignId: string };
    requestId: string;
    requestSha256: string;
    instantlyLeadId: string;
    remoteCampaignId: string;
    remoteEmail: string;
    allowedStates: Array<"prepared" | "attempted" | "needs_review">;
  },
) {
  const { lead, campaign } = args;
  requireUploadIdentity(lead, campaign, args.requestId, args.requestSha256);
  const instantlyLeadId = assertUuid(args.instantlyLeadId, "Instantly lead ID");
  const remoteCampaignId = assertInstantlyCampaignId(args.remoteCampaignId);
  const remoteEmail = normalizedEmail(args.remoteEmail);
  if (remoteCampaignId !== campaign.instantlyCampaignId || remoteEmail !== lead.normalizedEmail) {
    throw new Error("Instantly lead receipt identity mismatch");
  }
  if (lead.instantlyUploadState === "uploaded") {
    if (lead.instantlyLeadId !== instantlyLeadId || lead.instantlyUploadCampaignId !== remoteCampaignId) {
      throw new Error("Instantly lead receipt conflicts with completed upload");
    }
    return { status: "uploaded" as const, reused: true, instantlyLeadId, instantlyUploadedAt: lead.instantlyUploadedAt! };
  }
  if (!lead.instantlyUploadState || !args.allowedStates.includes(lead.instantlyUploadState as "prepared" | "attempted" | "needs_review")) {
    throw new Error("Instantly lead receipt cannot be stored from the current state");
  }
  const collision = await ctx.db.query("leads")
    .withIndex("by_campaign_instantly_lead_id", (q) =>
      q.eq("campaignId", campaign._id).eq("instantlyLeadId", instantlyLeadId))
    .unique();
  if (collision && collision._id !== lead._id) throw new Error("Instantly lead ID collision");
  const previousState = lead.instantlyUploadState;
  const instantlyUploadedAt = Date.now();
  await ctx.db.patch(lead._id, {
    instantlyUploadState: "uploaded",
    instantlyLeadId,
    instantlyUploadedAt,
    instantlyUploadErrorCode: undefined,
    updatedAt: instantlyUploadedAt,
  });
  await auditUploadTransition(ctx, lead, previousState, "uploaded");
  return { status: "uploaded" as const, reused: false, instantlyLeadId, instantlyUploadedAt };
}

export const completeLeadUpload = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), leadId: v.id("leads"), requestId: v.string(), requestSha256: v.string(),
    instantlyLeadId: v.string(), remoteCampaignId: v.string(), remoteEmail: v.string(),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const campaign = await ctx.db.get(run.campaignId);
    requirePreparedInstantlyCampaign(campaign, args.environment);
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.campaignId !== campaign._id) throw new Error("lead does not belong to pipeline campaign");
    return await storeLeadUploadReceipt(ctx, {
      lead, campaign,
      requestId: normalizedText(args.requestId, "requestId", 1000),
      requestSha256: assertSha256(args.requestSha256),
      instantlyLeadId: args.instantlyLeadId,
      remoteCampaignId: args.remoteCampaignId,
      remoteEmail: args.remoteEmail,
      allowedStates: ["attempted"],
    });
  },
});

export const markLeadUploadNeedsReview = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), leadId: v.id("leads"), requestId: v.string(), requestSha256: v.string(),
    reasonCode: instantlyUploadReviewReason,
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const campaign = await ctx.db.get(run.campaignId);
    requirePreparedInstantlyCampaign(campaign, args.environment);
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.campaignId !== campaign._id) throw new Error("lead does not belong to pipeline campaign");
    const requestId = normalizedText(args.requestId, "requestId", 1000);
    const requestSha256 = assertSha256(args.requestSha256);
    requireUploadIdentity(lead, campaign, requestId, requestSha256);
    if (lead.instantlyUploadState === "needs_review") {
      if (lead.instantlyUploadErrorCode !== args.reasonCode) throw new Error("Instantly lead review reason conflict");
      return { status: "needs_review" as const, reused: true };
    }
    if (lead.instantlyUploadState !== "prepared" && lead.instantlyUploadState !== "attempted") {
      throw new Error("Instantly lead upload cannot require review from its current state");
    }
    const previousState = lead.instantlyUploadState;
    await ctx.db.patch(lead._id, {
      instantlyUploadState: "needs_review",
      instantlyUploadErrorCode: args.reasonCode,
      updatedAt: Date.now(),
    });
    await auditUploadTransition(ctx, lead, previousState, "needs_review", args.reasonCode);
    return { status: "needs_review" as const, reused: false };
  },
});

export const recoverLeadUpload = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment,
    lockToken: v.string(), leadId: v.id("leads"), requestId: v.string(), requestSha256: v.string(),
    instantlyLeadId: v.string(), remoteCampaignId: v.string(), remoteEmail: v.string(),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const campaign = await ctx.db.get(run.campaignId);
    requirePreparedInstantlyCampaign(campaign, args.environment);
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.campaignId !== campaign._id) throw new Error("lead does not belong to pipeline campaign");
    return await storeLeadUploadReceipt(ctx, {
      lead, campaign,
      requestId: normalizedText(args.requestId, "requestId", 1000),
      requestSha256: assertSha256(args.requestSha256),
      instantlyLeadId: args.instantlyLeadId,
      remoteCampaignId: args.remoteCampaignId,
      remoteEmail: args.remoteEmail,
      allowedStates: ["prepared", "attempted", "needs_review"],
    });
  },
});

/**
 * Synchronize the client's approved sourcing envelope into Convex.
 *
 * This is the only way an envelope enters the server, and it enters as evidence rather
 * than as a claim: the document and the approval record are both passed through, the
 * server re-validates the document, recomputes its fingerprint, checks the approval
 * against it, and derives every ceiling from what it verified. Idempotent, so a repeated
 * firing or a retry changes nothing.
 */
export const syncSourcingEnvelope = mutation({
  args: {
    serviceToken: v.string(), campaignSlug: v.string(), environment,
    envelopeDocument: v.any(), approvalRecord: v.any(),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const slug = normalizedSlug(args.campaignSlug);
    const now = Date.now();
    let campaign = await ctx.db.query("campaigns")
      .withIndex("by_environment_slug", (q) => q.eq("environment", args.environment).eq("slug", slug))
      .unique();
    if (!campaign) {
      const campaignId = await ctx.db.insert("campaigns", {
        slug, environment: args.environment, sequencer: "instantly", status: "pending",
        verificationFreshnessDays: 30, createdAt: now, updatedAt: now,
      });
      campaign = await ctx.db.get(campaignId);
    }
    if (!campaign) throw new Error("campaign creation failed");
    await ensureCampaignStats(ctx, campaign._id);
    const result = await recordCampaignSourcingEnvelope(ctx, {
      campaignId: campaign._id,
      envelopeDocument: args.envelopeDocument,
      approvalRecord: args.approvalRecord,
    });
    return { campaignId: campaign._id, ...result };
  },
});

/**
 * Record what the infrastructure providers currently report for a campaign.
 *
 * This is the production path that populates the state a launch review reads. Before it
 * existed, the domain and mailbox tables were written only by tests, so two readiness gates
 * were permanently false and no real campaign could ever be judged ready.
 *
 * It writes observations, not judgements. The Inbox Insiders order status (for an order), the
 * Instantly DNS reading (for the client's own domains) and the Instantly mailbox health are
 * stored exactly as the providers reported them, each stamped with its source and the moment it
 * was seen. Deciding what any of it means for launch happens in the readiness gates, from these
 * rows, and nowhere else.
 *
 * Every mailbox and domain reading in one call shares an `observedAt`, which is what lets a later
 * read tell what Instantly still reports from what has since disappeared.
 *
 * Recording state authorizes nothing. It cannot activate a campaign, upload a lead or send a
 * message, and a campaign whose every gate turns true from this call is still paused.
 */
export const recordInfrastructureState = mutation({
  args: {
    serviceToken: v.string(), campaignSlug: v.string(), environment,
    observedAt: v.number(),
    // Absent means an Inbox Insiders order, the only source before the client's own inboxes.
    source: v.optional(infrastructureSource),
    order: v.optional(v.object({
      orderId: v.string(), runId: v.string(), status: infrastructureOrderStatus,
      currentStep: v.optional(v.string()), errorMessage: v.optional(v.string()),
    })),
    domains: v.array(v.object({
      domain: v.string(), providerStatusRaw: v.optional(v.string()),
      authentication: v.optional(v.object({
        mx: v.boolean(), spf: v.boolean(), dkim: v.boolean(), dmarc: v.boolean(),
        indeterminate: v.array(v.string()),
      })),
    })),
    mailboxes: v.array(v.object({
      email: v.string(), displayName: v.optional(v.string()),
      providerStatusRaw: v.optional(v.string()),
      connectionHealthy: v.boolean(), setupPending: v.boolean(),
      warmupEnabled: v.boolean(),
      warmupScore: v.optional(v.number()), warmupStartedAt: v.optional(v.number()),
    })),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const slug = normalizedSlug(args.campaignSlug);
    assertTimestamp(args.observedAt, "observedAt");
    // Bounded above but not below. "The sending tool lists no mailboxes for this campaign" is
    // a real and important observation — it is what a broken connection looks like — and it has
    // to be recordable, or the gates keep reporting whatever was true the last time it worked.
    if (args.domains.length > 500) throw new Error("domains batch must contain at most 500 records");
    if (args.mailboxes.length > 500) throw new Error("mailboxes batch must contain at most 500 records");
    const campaign = await ctx.db.query("campaigns")
      .withIndex("by_environment_slug", (q) => q.eq("environment", args.environment).eq("slug", slug))
      .unique();
    if (!campaign) throw new Error("campaign not found");
    const source = args.source ?? "inbox-insiders";
    const order = args.order;
    if (source === "inbox-insiders" && order === undefined) {
      throw new Error("an Inbox Insiders observation needs its order");
    }
    if (source === "existing-mailboxes" && order !== undefined) {
      throw new Error("the client's own inboxes have no Inbox Insiders order");
    }
    if (source === "inbox-insiders" && args.domains.some((row) => row.authentication !== undefined)) {
      throw new Error("domain DNS readings are recorded only for the client's own inboxes");
    }

    await ctx.db.patch(campaign._id, {
      infrastructureSource: source, infrastructureObservedAt: args.observedAt, updatedAt: Date.now(),
    });
    if (order !== undefined) {
      await recordInfrastructureOrderRow(ctx, {
        campaignId: campaign._id,
        observedAt: args.observedAt,
        orderId: order.orderId,
        runId: order.runId,
        status: order.status,
        currentStep: order.currentStep,
        errorMessage: order.errorMessage,
      });
    }

    const domainIds = new Map<string, Id<"domains">>();
    for (const row of args.domains) {
      const id = await upsertDomainRow(ctx, {
        campaignId: campaign._id, domain: row.domain,
        orderId: order?.orderId, providerStatusRaw: row.providerStatusRaw,
        ...(row.authentication === undefined ? {} : {
          authentication: row.authentication, authenticationObservedAt: args.observedAt,
        }),
      });
      domainIds.set(normalizedDomain(row.domain), id);
    }

    for (const row of args.mailboxes) {
      const email = normalizedEmail(row.email);
      await upsertMailboxRow(ctx, {
        campaignId: campaign._id,
        domainId: domainIds.get(email.slice(email.lastIndexOf("@") + 1)),
        email, displayName: row.displayName, providerStatusRaw: row.providerStatusRaw,
        warmupEnabled: row.warmupEnabled, warmupScore: row.warmupScore,
        warmupStartedAt: row.warmupStartedAt,
        connectionHealthy: row.connectionHealthy, setupPending: row.setupPending,
        source: "instantly_v2_api", observedAt: args.observedAt,
      });
    }

    const readiness = await readCampaignReadiness(ctx, campaign._id, Date.now());
    return {
      campaignId: campaign._id,
      gates: readiness.gates,
      infrastructureSource: readiness.infrastructureSource,
      infrastructureOrder: readiness.infrastructureOrder,
      domainAuthentication: readiness.domainAuthentication,
      domainCount: readiness.domainCount,
      mailboxCount: readiness.mailboxCount,
    };
  },
});

/**
 * What the approved envelope has left. Read before every provider call so a batch can
 * size itself to the remaining allowance, and stop cleanly when there is no room, rather
 * than discovering the ceiling by being refused at it.
 */
export const sourcingAllowance = query({
  args: { serviceToken: v.string(), campaignSlug: v.string(), environment },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const slug = normalizedSlug(args.campaignSlug);
    const campaign = await ctx.db.query("campaigns")
      .withIndex("by_environment_slug", (q) => q.eq("environment", args.environment).eq("slug", slug))
      .unique();
    if (!campaign) return { approved: false as const, reason: "campaign_not_found" };
    const envelopeSha256 = campaign.sourcingEnvelopeSha256;
    if (envelopeSha256 === undefined) return { approved: false as const, reason: "envelope_not_approved" };
    const costCeiling = campaign.sourcingMaxTotalCostMicroUsd;
    const candidateCeiling = campaign.sourcingMaxTotalCandidates;
    const dispatchCeiling = campaign.sourcingMaxProviderDispatches;
    if (!Number.isSafeInteger(costCeiling) || !Number.isSafeInteger(candidateCeiling)
      || !Number.isSafeInteger(dispatchCeiling)) {
      return { approved: false as const, reason: "envelope_unreadable" };
    }
    const weeklyCeiling = campaign.sourcingMaxCostPer7DaysMicroUsd;
    if (weeklyCeiling !== undefined && !Number.isSafeInteger(weeklyCeiling)) {
      return { approved: false as const, reason: "envelope_unreadable" };
    }
    const usage = await campaignEnvelopeUsage(ctx, campaign._id, envelopeSha256, Date.now() - SOURCING_WEEK_MS);
    const totalRemaining = Math.max(0, (costCeiling as number) - usage.totalMicroUsd);
    const weeklyRemaining = weeklyCeiling === undefined ? null : Math.max(0, weeklyCeiling - usage.windowMicroUsd);
    const limitedBy = weeklyRemaining !== null && weeklyRemaining < totalRemaining ? "weekly" as const : "total" as const;
    return {
      approved: true as const,
      campaignId: campaign._id,
      envelopeSha256,
      maxTotalLeads: campaign.sourcingMaxTotalLeads ?? null,
      // Never negative: a breach would be a bug, and reporting a negative allowance would
      // invite a caller to treat it as arithmetic rather than as a stop.
      remainingCandidates: Math.max(0, (candidateCeiling as number) - usage.candidateCount),
      // The narrower of the total and the weekly limit: what the next call may spend.
      remainingMicroUsd: weeklyRemaining === null ? totalRemaining : Math.min(totalRemaining, weeklyRemaining),
      totalRemainingMicroUsd: totalRemaining,
      weeklyLimitMicroUsd: weeklyCeiling ?? null,
      weeklyUsedMicroUsd: usage.windowMicroUsd,
      limitedBy,
      remainingDispatches: Math.max(0, (dispatchCeiling as number) - usage.dispatches),
      spentMicroUsd: usage.spentMicroUsd,
      committedMicroUsd: usage.committedMicroUsd,
      usedCandidates: usage.candidateCount,
      usedDispatches: usage.dispatches,
    };
  },
});

/** Correct a completed Apify receipt after its pay-per-event dollar total settles.
 * The caller first checks the same immutable run with Apify. This mutation can only
 * increase the recorded amount for that exact receipt, within its approved call cap.
 */
export const reconcileCompletedApifyCost = mutation({
  args: {
    serviceToken: v.string(), campaignSlug: v.string(), environment,
    externalRunId: v.string(), datasetId: v.string(),
    expectedPreviousCostMicroUsd: v.number(), settledCostMicroUsd: v.number(),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const slug = normalizedSlug(args.campaignSlug);
    const campaign = await ctx.db.query("campaigns")
      .withIndex("by_environment_slug", (q) => q.eq("environment", args.environment).eq("slug", slug))
      .unique();
    if (!campaign) throw new Error("campaign not found");
    return await reconcileProviderCost(ctx, {
      campaignId: campaign._id, environment: args.environment,
      externalRunId: args.externalRunId, datasetId: args.datasetId,
      expectedPreviousCostMicroUsd: args.expectedPreviousCostMicroUsd,
      settledCostMicroUsd: args.settledCostMicroUsd,
    });
  },
});

function assertBatchKey(value: string): string {
  const key = normalizedText(value, "batchKey", 200);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(key)) throw new Error("invalid sourcing batch key");
  return key;
}

/**
 * Open a bounded sourcing batch, or reattach to the one this key already named.
 *
 * The key is deterministic, so a duplicate scheduled firing lands on the existing row and
 * continues it. `requestedCandidateCap` is fixed when the batch opens and is never raised
 * on reattachment: a batch cannot grow its own allowance by being resumed.
 */
export const openSourcingBatch = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment, lockToken: v.string(),
    batchKey: v.string(), requestedCandidateCap: v.number(),
    providedSourceKeys: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    if ((args.providedSourceKeys?.length ?? 0) > 1000) throw new Error("too many provided leads for one batch");
    const providedSourceKeys = args.providedSourceKeys?.map((key) => normalizedText(key, "sourceKey", 500));
    const campaign = await ctx.db.get(run.campaignId);
    if (!campaign || campaign.environment !== args.environment) throw new Error("campaign environment mismatch");
    const envelopeSha256 = campaign.sourcingEnvelopeSha256;
    if (envelopeSha256 === undefined) throw new Error("this campaign has no approved sourcing envelope");
    const batchKey = assertBatchKey(args.batchKey);
    if (!Number.isSafeInteger(args.requestedCandidateCap) || args.requestedCandidateCap < 1) {
      throw new Error("sourcing batch candidate cap is invalid");
    }
    const existing = await ctx.db.query("sourcingBatches")
      .withIndex("by_campaign_batch_key", (q) => q.eq("campaignId", campaign._id).eq("batchKey", batchKey))
      .unique();
    if (existing) {
      if (existing.sourcingEnvelopeSha256 !== envelopeSha256) {
        throw new Error("this sourcing batch belongs to a different approved envelope");
      }
      return { batchId: existing._id, reattached: true as const, stage: existing.stage,
        status: existing.status, requestedCandidateCap: existing.requestedCandidateCap,
        providedSourceKeys: existing.providedSourceKeys ?? null };
    }
    const now = Date.now();
    const batchId = await ctx.db.insert("sourcingBatches", {
      campaignId: campaign._id, environment: args.environment,
      sourcingEnvelopeSha256: envelopeSha256, batchKey,
      stage: "sourcing", status: "in_progress",
      requestedCandidateCap: args.requestedCandidateCap,
      ...(providedSourceKeys === undefined ? {} : { providedSourceKeys }),
      createdAt: now, updatedAt: now,
    });
    await insertAuditEvent(ctx, {
      campaignId: campaign._id, eventType: "sourcing_batch_state_changed", source: "convex",
      previousState: "none", resultingState: "sourcing",
    });
    return { batchId, reattached: false as const, stage: "sourcing" as const,
      status: "in_progress" as const, requestedCandidateCap: args.requestedCandidateCap,
      providedSourceKeys: providedSourceKeys ?? null };
  },
});

const SOURCING_BATCH_STAGE_ORDER = [
  "sourcing", "normalizing", "qualifying", "employment_validation",
  "email_enrichment", "email_verification", "persisting", "complete",
] as const;

/**
 * Record how far a batch has got. A batch only moves forward, so a reattaching process
 * cannot be talked into redoing a stage that is already paid for and done.
 */
export const advanceSourcingBatch = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment, lockToken: v.string(),
    batchId: v.id("sourcingBatches"), stage: sourcingBatchStage, status: sourcingBatchStatus,
    counters: v.optional(v.object({
      sourcedCount: v.optional(v.number()), normalizedCount: v.optional(v.number()),
      duplicateCount: v.optional(v.number()), qualifiedCount: v.optional(v.number()),
      employmentConfirmedCount: v.optional(v.number()), enrichedCount: v.optional(v.number()),
      verifiedCount: v.optional(v.number()), rejectedCount: v.optional(v.number()),
      safeCompanyCount: v.optional(v.number()),
      persistedCount: v.optional(v.number()),
      heldCount: v.optional(v.number()), jobNotCheckedCount: v.optional(v.number()),
      waitingCount: v.optional(v.number()),
    })),
    stoppedReason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const batch = await ctx.db.get(args.batchId);
    if (!batch || batch.campaignId !== run.campaignId) throw new Error("sourcing batch does not belong to this run");
    if (batch.status === "complete") return { batchId: batch._id, stage: batch.stage, status: batch.status };
    const from = SOURCING_BATCH_STAGE_ORDER.indexOf(batch.stage);
    const to = SOURCING_BATCH_STAGE_ORDER.indexOf(args.stage);
    if (to < from) throw new Error("a sourcing batch cannot move back to an earlier stage");
    for (const [label, value] of Object.entries(args.counters ?? {})) {
      if (value !== undefined) assertNonNegativeInteger(value, label);
    }
    const now = Date.now();
    await ctx.db.patch(batch._id, {
      stage: args.stage, status: args.status,
      ...(args.counters ?? {}),
      stoppedReason: optionalText(args.stoppedReason, "stoppedReason", 200),
      updatedAt: now,
      ...(args.status === "complete" || args.status === "stopped" ? { completedAt: now } : {}),
    });
    await insertAuditEvent(ctx, {
      campaignId: batch.campaignId, eventType: "sourcing_batch_state_changed", source: "convex",
      previousState: batch.stage, resultingState: args.stage,
      reasonCode: optionalText(args.stoppedReason, "stoppedReason", 100),
    });
    return { batchId: batch._id, stage: args.stage, status: args.status };
  },
});

export const getSourcingBatch = query({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment, lockToken: v.string(),
    batchKey: v.string(),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const batch = await ctx.db.query("sourcingBatches")
      .withIndex("by_campaign_batch_key", (q) =>
        q.eq("campaignId", run.campaignId).eq("batchKey", assertBatchKey(args.batchKey)))
      .unique();
    return batch === null ? null : {
      batchId: batch._id, stage: batch.stage, status: batch.status,
      requestedCandidateCap: batch.requestedCandidateCap,
      sourcedCount: batch.sourcedCount ?? 0, normalizedCount: batch.normalizedCount ?? 0,
      duplicateCount: batch.duplicateCount ?? 0, qualifiedCount: batch.qualifiedCount ?? 0,
      employmentConfirmedCount: batch.employmentConfirmedCount ?? 0,
      enrichedCount: batch.enrichedCount ?? 0, verifiedCount: batch.verifiedCount ?? 0,
      safeCompanyCount: batch.safeCompanyCount ?? 0,
      rejectedCount: batch.rejectedCount ?? 0, persistedCount: batch.persistedCount ?? 0,
      heldCount: batch.heldCount ?? 0, jobNotCheckedCount: batch.jobNotCheckedCount ?? 0,
      waitingCount: batch.waitingCount ?? 0,
      providedSourceKeys: batch.providedSourceKeys ?? null,
      stoppedReason: batch.stoppedReason ?? null,
    };
  },
});

/**
 * The bounded persistence surface for campaign-scale sourcing.
 *
 * Each of these is one named operation with its own argument shape, not a general write
 * path: the service token buys exactly the ability to record sourcing progress, and
 * nothing that could activate a campaign, upload a lead, or send anything. Every call
 * delegates to the internal mutation that already owns the invariants for that step, so
 * the batch path cannot hold weaker rules than the single-lead path does.
 *
 * All of them require an owned, running pipeline run and a campaign with an approved
 * envelope, so sourcing progress cannot be written for a campaign that never approved a
 * search.
 */
async function requireSourcingCampaign(ctx: MutationCtx, run: Doc<"pipelineRuns">) {
  const campaign = await ctx.db.get(run.campaignId);
  if (!campaign) throw new Error("campaign not found");
  if (campaign.sourcingEnvelopeSha256 === undefined) {
    throw new Error("this campaign has no approved sourcing envelope");
  }
  return campaign;
}

export const importSourcedCandidates = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment, lockToken: v.string(),
    candidates: v.array(sourcedCandidate),
  },
  // Annotated because `ctx.runMutation` into this deployment's own internal API would
  // otherwise make the handler's type refer to itself.
  handler: async (ctx, args): Promise<{ inserted: number; updated: number }> => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const campaign = await requireSourcingCampaign(ctx, run);
    return await ctx.runMutation(internal.leads.importCandidates, {
      campaignId: campaign._id, candidates: args.candidates,
    });
  },
});

export const applySourcingQualification = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment, lockToken: v.string(),
    updates: v.array(v.object({
      candidateId: v.id("leadCandidates"), status: qualificationStatus,
      reason: v.optional(v.string()), normalizedCompanyName: v.optional(v.string()),
      codes: v.optional(v.array(v.string())),
      // Only policy provenance, and only for a do-not-contact verdict the reviewed
      // qualification produced. Sourcing can never assert a manual or legal suppression.
      suppression: v.optional(v.object({ sourceKey: v.string(), createdAt: v.number() })),
    })),
  },
  handler: async (ctx, args): Promise<{ updated: number }> => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const campaign = await requireSourcingCampaign(ctx, run);
    for (const update of args.updates) {
      if (update.status === "do_not_contact" && update.suppression === undefined) {
        throw new Error("a do-not-contact sourcing verdict requires its provenance");
      }
      if (update.status !== "do_not_contact" && update.suppression !== undefined) {
        throw new Error("sourcing suppression provenance requires a do-not-contact verdict");
      }
    }
    return await ctx.runMutation(internal.leads.applyQualification, {
      campaignId: campaign._id,
      updates: args.updates.map((update) => ({
        candidateId: update.candidateId, status: update.status,
        ...(update.reason === undefined ? {} : { reason: update.reason }),
        ...(update.normalizedCompanyName === undefined ? {} : { normalizedCompanyName: update.normalizedCompanyName }),
        ...(update.codes === undefined ? {} : { codes: update.codes }),
        ...(update.suppression === undefined ? {} : {
          suppression: {
            reason: "policy" as const,
            sourceKey: update.suppression.sourceKey,
            createdAt: update.suppression.createdAt,
          },
        }),
      })),
    });
  },
});

export const applySourcingEmployment = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment, lockToken: v.string(),
    rows: v.array(v.object({
      candidateId: v.id("leadCandidates"), employmentStatus: employmentValidationStatus,
      employmentValidatedAt: v.number(), currentCompanyRequalificationRequired: v.boolean(),
      firstNameTrusted: v.optional(v.boolean()),
      currentJobTitle: v.optional(v.string()), currentCompanyName: v.optional(v.string()),
      currentCompanyDomain: v.optional(v.string()), currentCompanyLinkedinUrl: v.optional(v.string()),
      employmentEvidenceKey: v.optional(v.string()),
      approvedCompanyDomains: v.array(v.object({
        domain: v.string(), evidenceKey: v.string(), validatedAt: v.number(),
      })),
      routingState, reasonCode: v.optional(v.string()),
    })),
  },
  handler: async (ctx, args): Promise<{ updated: number }> => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const campaign = await requireSourcingCampaign(ctx, run);
    return await ctx.runMutation(internal.leads.applyValidationBatch, {
      campaignId: campaign._id, rows: args.rows,
    });
  },
});

export const ingestSourcingVerifications = mutation({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment, lockToken: v.string(),
    providerRunId: v.id("providerRuns"),
    rows: v.array(v.object({
      candidateId: v.id("leadCandidates"), email: v.string(), classification: verificationStatus,
      providerStatusRaw: v.string(), verifiedAt: v.number(),
      firstName: v.optional(v.string()), firstNameTrusted: v.optional(v.boolean()),
      evidenceJson: v.optional(v.string()),
    })),
  },
  handler: async (ctx, args): Promise<{ ingested: number; leadsInserted: number }> => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    const campaign = await requireSourcingCampaign(ctx, run);
    const providerRun = await ctx.db.get(args.providerRunId);
    if (!providerRun || providerRun.campaignId !== campaign._id) {
      throw new Error("verification provider run does not belong to this campaign");
    }
    return await ctx.runMutation(internal.verifications.ingestBatch, {
      campaignId: campaign._id, providerRunId: args.providerRunId, rows: args.rows,
    });
  },
});

/**
 * The stored identifiers and source receipts for candidates this batch just imported.
 *
 * Read back rather than assumed: a later stage keys on these, so a candidate that did not
 * actually store is absent here instead of being carried forward as if it had.
 */
/**
 * People already in the campaign under another source key: the same LinkedIn profile or the
 * same work email reached through an earlier search or another imported file.
 */
export const findSourcedPeople = query({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment, lockToken: v.string(),
    linkedinUrls: v.array(v.string()), emails: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    if (args.linkedinUrls.length > 500 || args.emails.length > 500) throw new Error("too many people requested");
    const found: Array<{ sourceKey: string; linkedinUrl?: string; email?: string }> = [];
    for (const raw of args.linkedinUrls) {
      const key = linkedinProfileKey(raw);
      if (!key) continue;
      const match = await ctx.db.query("leadCandidates")
        .withIndex("by_campaign_linkedin", (q) => q.eq("campaignId", run.campaignId).eq("normalizedLinkedin", key))
        .first();
      if (match) found.push({ sourceKey: match.sourceKey, linkedinUrl: raw });
    }
    for (const raw of args.emails) {
      const email = raw.trim().toLowerCase();
      if (!email) continue;
      const match = await ctx.db.query("leadCandidates")
        .withIndex("by_campaign_normalized_email", (q) => q.eq("campaignId", run.campaignId).eq("normalizedEmail", email))
        .first();
      if (match) found.push({ sourceKey: match.sourceKey, email: raw });
    }
    return found;
  },
});

/**
 * Unsure leads held for the client's decision, with what is needed to group them and to
 * release them later without a new search. Read-only, so it needs no run lock.
 */
export const listHeldCandidates = query({
  args: {
    serviceToken: v.string(), campaignSlug: v.string(), environment,
    /** Named leads in any state, for a released batch resuming; otherwise every saved lead to release. */
    sourceKeys: v.optional(v.array(v.string())),
    /** Reports whether a batch under this approval is still open. */
    envelopeSha256: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const slug = normalizedSlug(args.campaignSlug);
    const campaign = await ctx.db.query("campaigns")
      .withIndex("by_environment_slug", (q) => q.eq("environment", args.environment).eq("slug", slug))
      .unique();
    if (!campaign) return { candidates: [], openBatch: false };
    let candidates: Doc<"leadCandidates">[];
    if (args.sourceKeys !== undefined) {
      if (args.sourceKeys.length > 1000) throw new Error("too many source keys requested");
      candidates = [];
      for (const raw of args.sourceKeys) {
        const sourceKey = normalizedText(raw, "sourceKey", 500);
        const candidate = await ctx.db.query("leadCandidates")
          .withIndex("by_campaign_source_key", (q) => q.eq("campaignId", campaign._id).eq("sourceKey", sourceKey))
          .unique();
        if (candidate) candidates.push(candidate);
      }
    } else {
      candidates = await ctx.db.query("leadCandidates")
        .withIndex("by_campaign_qualification", (q) =>
          q.eq("campaignId", campaign._id).eq("qualificationStatus", "insufficient_evidence"))
        .take(2000);
      // Fit leads a batch had no room to check: saved, never sent to the job check.
      for (const status of ["qualified", "qualified_cui_unknown"] as const) {
        const fit = await ctx.db.query("leadCandidates")
          .withIndex("by_campaign_qualification", (q) => q.eq("campaignId", campaign._id).eq("qualificationStatus", status))
          .take(2000);
        candidates.push(...fit.filter((candidate) => candidate.employmentValidationStatus === "pending" && !candidate.suppressed));
      }
    }
    const openBatch = args.envelopeSha256 === undefined ? false : (await ctx.db.query("sourcingBatches")
      .withIndex("by_campaign_envelope_status", (q) => q.eq("campaignId", campaign._id)
        .eq("sourcingEnvelopeSha256", args.envelopeSha256 as string).eq("status", "in_progress"))
      .first()) !== null;
    return { openBatch, candidates: candidates.map((candidate) => ({
      candidateId: candidate._id,
      sourceKey: candidate.sourceKey,
      codes: candidate.qualificationCodes ?? [],
      reason: candidate.qualificationReason ?? "",
      // Leads saved before rows were kept are rebuilt from their stored fields. Those fields
      // leave out some facts, so the caller reads such a lead's search results again first.
      sourceRowJson: candidate.sourceRowJson ?? JSON.stringify(storedCandidateRow(candidate)),
      rowSaved: candidate.sourceRowJson !== undefined,
      apifyRunId: candidate.apifyRunId, apifyDatasetId: candidate.apifyDatasetId,
      waiting: candidate.qualificationStatus !== "insufficient_evidence",
    })) };
  },
});

/** A normalized source row rebuilt from a candidate's stored fields. */
function storedCandidateRow(candidate: Doc<"leadCandidates">): Record<string, string> {
  const text = (value: string | number | undefined) => value === undefined ? "" : String(value);
  return {
    source: candidate.source, source_key: candidate.sourceKey, source_id: candidate.sourceId,
    email: text(candidate.normalizedEmail ?? candidate.email),
    first_name: text(candidate.firstName), last_name: text(candidate.lastName),
    job_title: text(candidate.jobTitle), linkedin_url: text(candidate.linkedinUrl),
    company_name: text(candidate.companyName), company_domain: text(candidate.companyDomain),
    city: text(candidate.city), region: text(candidate.region), country: text(candidate.country),
    company_employee_count_raw: text(candidate.companyEmployeeCountRaw),
    company_employee_count_min: text(candidate.companyEmployeeCountMin),
    company_employee_count_max: text(candidate.companyEmployeeCountMax),
    company_revenue_raw: text(candidate.companyRevenueRaw),
    company_revenue_usd_min: text(candidate.companyRevenueUsdMin),
    company_revenue_usd_max: text(candidate.companyRevenueUsdMax),
    naics_code: text(candidate.naicsCode), sam_uei: text(candidate.samUei),
    defense_exposure_evidence: text(candidate.defenseExposureEvidence),
    defense_exposure_source_url: text(candidate.defenseExposureSourceUrl),
    cui_status: text(candidate.cuiStatus ?? "unknown"), cui_evidence: text(candidate.cuiEvidence),
    cui_source_url: text(candidate.cuiSourceUrl), intent_signals: text(candidate.intentSignals),
    evidence_observed_at: text(candidate.evidenceObservedAt),
  };
}

export const listSourcedCandidateIds = query({
  args: {
    serviceToken: v.string(), runId: v.id("pipelineRuns"), environment, lockToken: v.string(),
    sourceKeys: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    requireServiceToken(args.serviceToken);
    const run = await requireOwnedRun(ctx, args);
    if (args.sourceKeys.length > 500) throw new Error("too many source keys requested");
    const rows: Array<{
      sourceKey: string; candidateId: Id<"leadCandidates">;
      apifyRunId: string; apifyDatasetId: string;
    }> = [];
    for (const raw of args.sourceKeys) {
      const sourceKey = normalizedText(raw, "sourceKey", 500);
      const candidate = await ctx.db.query("leadCandidates")
        .withIndex("by_campaign_source_key", (q) =>
          q.eq("campaignId", run.campaignId).eq("sourceKey", sourceKey))
        .unique();
      if (candidate) rows.push({
        sourceKey,
        candidateId: candidate._id,
        apifyRunId: candidate.apifyRunId,
        apifyDatasetId: candidate.apifyDatasetId,
      });
    }
    return rows;
  },
});
