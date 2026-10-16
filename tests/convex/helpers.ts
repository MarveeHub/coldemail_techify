import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import schema from "../../convex/schema";
import { internal } from "../../convex/_generated/api";

const modules = import.meta.glob("../../convex/**/*.*s");

export function internalRef(name: string): any {
  return makeFunctionReference(name) as any;
}

export function testDb() {
  return convexTest({ schema, modules, transactionLimits: true });
}

export async function seedCampaign(t: ReturnType<typeof testDb>, slug = "test-campaign") {
  return await t.mutation(internal.campaigns.upsert, { slug, environment: "staging", status: "pending" });
}

/**
 * A running pipeline run that owns provider requests. The default budget is
 * deliberately generous so that fixtures exercise provider-run behaviour rather
 * than the run budget; budget tests pass an explicit ceiling.
 */
export async function seedPipelineRun(
  t: ReturnType<typeof testDb>,
  campaignId: any,
  budgetMicroUsd = 1_000_000_000,
  runKey = `run-${Math.random().toString(36).slice(2)}`,
): Promise<any> {
  const now = Date.now();
  return await t.run(async (ctx: any) => await ctx.db.insert("pipelineRuns", {
    campaignId, environment: "staging", runKey, status: "running",
    currentStage: "initializing", lockToken: `lock-${runKey}`, lockExpiresAt: now + 3_600_000,
    startedAt: now, updatedAt: now, budgetMicroUsd,
  }));
}

export async function seedCandidate(
  t: ReturnType<typeof testDb>,
  campaignId: any,
  suffix = "one",
  firstNameTrusted?: boolean,
) {
  await t.mutation(internal.leads.importCandidates, {
    campaignId,
    candidates: [{
      sourceKey: `source-${suffix}`,
      sourceId: `source-id-${suffix}`,
      apifyRunId: "apify-run",
      apifyDatasetId: "apify-dataset",
      email: `${suffix}@example.com`,
      firstName: "Alex",
      firstNameTrusted,
      companyName: "Example Defense",
      companyEmployeeCountRaw: "20-50 employees",
      companyEmployeeCountMin: 20,
      companyEmployeeCountMax: 50,
      companyRevenueRaw: "USD 8M",
      companyRevenueUsdMin: 8_000_000,
      companyRevenueUsdMax: 8_000_000,
      cuiStatus: "unknown",
      defenseExposureEvidence: "DoD award record",
      defenseExposureSourceUrl: "https://example.com/award",
      sourceArtifactRef: `private-test://${suffix}.json`,
    }],
  });
  return await t.run(async (ctx) =>
    await ctx.db.query("leadCandidates").withIndex("by_campaign_source_key", (q) =>
      q.eq("campaignId", campaignId).eq("sourceKey", `source-${suffix}`)).unique());
}

export async function completeRun(
  t: ReturnType<typeof testDb>,
  campaignId: any,
  provider: "apify" | "instantly" | "convex",
  requestId: string,
  externalRunId = requestId,
  operation = "test",
) {
  return await t.run(async (ctx) => await ctx.db.insert("providerRuns", {
    campaignId, environment: "staging", provider, operation, requestId,
    requestSha256: "a".repeat(64), externalRunId, status: "complete",
    recordCap: 10, costCapMicroUsd: 1_000_000, requestedCount: 1,
    estimatedCostMicroUsd: 10_000, actualCount: 1, actualCostMicroUsd: 10_000,
    capBreached: false, preparedAt: 1_800_000_000_000, attemptedAt: 1_800_000_000_000,
    completedAt: 1_800_000_000_001,
  }));
}

export async function validateEmployment(
  t: ReturnType<typeof testDb>,
  campaignId: any,
  candidateId: any,
  validatedAt = 1_800_000_000_000,
  firstNameTrusted?: boolean,
) {
  await t.mutation(internal.leads.applyValidationBatch, {
    campaignId,
    rows: [{
      candidateId,
      employmentStatus: "confirmed",
      ...(firstNameTrusted === undefined ? {} : { firstNameTrusted }),
      employmentValidatedAt: validatedAt,
      currentCompanyRequalificationRequired: false,
      currentJobTitle: "President",
      currentCompanyName: "Example Defense",
      currentCompanyDomain: "example.com",
      currentCompanyLinkedinUrl: "https://www.linkedin.com/company/example-defense",
      employmentEvidenceKey: "harvest:profile:example",
      approvedCompanyDomains: [{ domain: "example.com", evidenceKey: "harvest:company:example", validatedAt }],
      routingState: "email_verification_pending",
    }],
  });
}

export async function completeVerificationRun(
  t: ReturnType<typeof testDb>,
  campaignId: any,
  requestId = "email-verification-run",
  pipelineRunId?: any,
) {
  const owningRun = pipelineRunId ?? await seedPipelineRun(t, campaignId);
  const prepared = await t.mutation(internal.providerRuns.prepare, {
    campaignId, pipelineRunId: owningRun, provider: "apify", operation: "email_verification", requestId,
    requestSha256: "a".repeat(64), actorId: "example/email-verifier", buildId: "build-1",
    recordCap: 1, costCapMicroUsd: 100_000, requestedCount: 1, estimatedCostMicroUsd: 100_000,
  });
  await t.mutation(internal.providerRuns.markAttempted, { campaignId, runId: prepared.runId });
  await t.mutation(internal.providerRuns.complete, {
    campaignId, runId: prepared.runId, actualCount: 1, actualCostMicroUsd: 100_000,
    externalRunId: requestId, datasetId: `dataset-${requestId}`,
  });
  return { runId: prepared.runId };
}

export async function qualifyAndVerify(
  t: ReturnType<typeof testDb>,
  campaignId: any,
  candidateId: any,
  jobId = "email-verification-job",
) {
  await t.mutation(internal.leads.applyQualification, {
    campaignId,
    updates: [{ candidateId, status: "qualified_cui_unknown", reason: "Defense exposure confirmed; CUI unknown" }],
  });
  await validateEmployment(t, campaignId, candidateId);
  const { runId: providerRunId } = await completeVerificationRun(t, campaignId, jobId);
  await t.mutation(internal.verifications.ingestBatch, {
    campaignId, providerRunId,
    rows: [{ candidateId, email: "one@example.com", classification: "safe", providerStatusRaw: "valid", verifiedAt: 1_800_000_000_000 }],
  });
  return await t.run(async (ctx) =>
    await ctx.db.query("leads").withIndex("by_campaign_normalized_email", (q) =>
      q.eq("campaignId", campaignId).eq("normalizedEmail", "one@example.com")).unique());
}
