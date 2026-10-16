import { internalMutation, internalQuery } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { environment } from "./model";

const RESET_LIMIT = 1_000;

function normalizedSlug(value: string): string {
  const slug = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("invalid campaign slug");
  return slug;
}

async function campaignFor(
  ctx: QueryCtx | MutationCtx,
  args: { campaignSlug: string; environment: "development" | "staging" | "production" },
) {
  const campaign = await ctx.db.query("campaigns")
    .withIndex("by_environment_slug", (q) =>
      q.eq("environment", args.environment).eq("slug", normalizedSlug(args.campaignSlug)))
    .unique();
  if (!campaign) throw new Error("campaign not found");
  return campaign;
}

async function rowsForReset(ctx: QueryCtx | MutationCtx, campaignId: Id<"campaigns">) {
  const [pipelineRuns, sourcingBatches, providerRuns, candidates, leads, provenance, verifications,
    leadEvents, messages, replies, funnelEvents, leadOutcomes, dailyMetrics] = await Promise.all([
    ctx.db.query("pipelineRuns").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("sourcingBatches").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("providerRuns").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("leadCandidates").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("leads").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("leadProvenance").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("verifications").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("leadEvents").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("messages").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("replies").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("funnelEvents").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("leadOutcomes").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
    ctx.db.query("dailyMetrics").filter((q) => q.eq(q.field("campaignId"), campaignId)).take(RESET_LIMIT + 1),
  ]);
  for (const [label, rows] of Object.entries({
    pipelineRuns, sourcingBatches, providerRuns, candidates, leads, provenance, verifications,
    leadEvents, messages, replies, funnelEvents, leadOutcomes, dailyMetrics,
  })) {
    if (rows.length > RESET_LIMIT) throw new Error(`${label} reset bound exceeded`);
  }
  return {
    pipelineRuns,
    sourcingBatches,
    providerRuns,
    candidates,
    leads,
    provenance,
    verifications,
    leadEvents,
    messages,
    replies,
    funnelEvents,
    leadOutcomes,
    dailyMetrics,
  };
}

function assertNoDownstreamUse(rows: Awaited<ReturnType<typeof rowsForReset>>): void {
  if (rows.messages.length || rows.replies.length || rows.funnelEvents.length
    || rows.leadOutcomes.length || rows.dailyMetrics.length) {
    throw new Error("sourcing reset refused because downstream campaign activity exists");
  }
  if (rows.leads.some((lead) => lead.instantlyUploadState !== undefined
    || lead.instantlyLeadId !== undefined || lead.instantlyUploadRequestId !== undefined)) {
    throw new Error("sourcing reset refused because a lead reached the upload workflow");
  }
}

function resetSummary(rows: Awaited<ReturnType<typeof rowsForReset>>) {
  const sourcingProviderRuns = rows.providerRuns.filter((row) => row.provider === "apify");
  const sourcingPipelineRuns = rows.pipelineRuns.filter((row) => row.runKey.includes(":sourcing:"));
  return {
    sourcingBatches: rows.sourcingBatches.length,
    providerRuns: sourcingProviderRuns.length,
    pipelineRuns: sourcingPipelineRuns.length,
    candidates: rows.candidates.length,
    leads: rows.leads.length,
    provenance: rows.provenance.length,
    verifications: rows.verifications.length,
    leadEvents: rows.leadEvents.length,
  };
}

export const preview = internalQuery({
  args: { campaignSlug: v.string(), environment },
  handler: async (ctx, args) => {
    const campaign = await campaignFor(ctx, args);
    const rows = await rowsForReset(ctx, campaign._id);
    assertNoDownstreamUse(rows);
    return { campaignId: campaign._id, ...resetSummary(rows) };
  },
});

export const reset = internalMutation({
  args: {
    campaignSlug: v.string(), environment,
    confirmation: v.string(),
  },
  handler: async (ctx, args) => {
    const slug = normalizedSlug(args.campaignSlug);
    if (args.confirmation !== `RESET SOURCING ${slug}`) throw new Error("sourcing reset confirmation mismatch");
    const campaign = await campaignFor(ctx, { campaignSlug: slug, environment: args.environment });
    const rows = await rowsForReset(ctx, campaign._id);
    assertNoDownstreamUse(rows);

    const sourcingProviderRuns = rows.providerRuns.filter((row) => row.provider === "apify");
    const sourcingPipelineRuns = rows.pipelineRuns.filter((row) => row.runKey.includes(":sourcing:"));
    const sourcingPipelineIds = new Set(sourcingPipelineRuns.map((row) => row._id));
    if (rows.providerRuns.some((row) => row.provider !== "apify"
      && row.pipelineRunId !== undefined && sourcingPipelineIds.has(row.pipelineRunId))) {
      throw new Error("sourcing reset refused because a sourcing run owns non-Apify work");
    }

    for (const row of rows.verifications) await ctx.db.delete(row._id);
    for (const row of rows.provenance) await ctx.db.delete(row._id);
    for (const row of rows.leadEvents) await ctx.db.delete(row._id);
    for (const row of rows.leads) await ctx.db.delete(row._id);
    for (const row of rows.candidates) await ctx.db.delete(row._id);
    for (const row of rows.sourcingBatches) await ctx.db.delete(row._id);
    for (const row of sourcingProviderRuns) await ctx.db.delete(row._id);
    for (const row of sourcingPipelineRuns) await ctx.db.delete(row._id);

    const stats = await ctx.db.query("campaignStats")
      .withIndex("by_campaign", (q) => q.eq("campaignId", campaign._id)).unique();
    if (stats) {
      await ctx.db.patch(stats._id, {
        candidateCount: 0,
        leadCount: 0,
        deployableLeadCount: 0,
        updatedAt: Date.now(),
      });
    }
    return { reset: true as const, campaignId: campaign._id, ...resetSummary(rows) };
  },
});
