import { beforeEach, describe, expect, it } from "vitest";
import { makeFunctionReference } from "convex/server";
import type { Id } from "../../convex/_generated/dataModel";
import { testDb } from "./helpers";

const start = makeFunctionReference<"mutation">("pipeline:start");
const finish = makeFunctionReference<"mutation">("pipeline:finish");
const syncBackgroundUploadApproval = makeFunctionReference<"mutation">("pipeline:syncBackgroundUploadApproval");
const listEligible = makeFunctionReference<"query">("pipeline:listEligibleLeadUploads");
const getCandidate = makeFunctionReference<"query">("pipeline:getLeadUploadCandidate");
const prepare = makeFunctionReference<"mutation">("pipeline:prepareLeadUpload");
const markAttempted = makeFunctionReference<"mutation">("pipeline:markLeadUploadAttempted");
const complete = makeFunctionReference<"mutation">("pipeline:completeLeadUpload");
const markNeedsReview = makeFunctionReference<"mutation">("pipeline:markLeadUploadNeedsReview");
const recover = makeFunctionReference<"mutation">("pipeline:recoverLeadUpload");

const serviceToken = "synthetic-pipeline-service-token";
const instantlyCampaignId = "019e2da1-4cac-7c45-9b07-5fe66e4e2d28";
const instantlyLeadId = "019e2da1-4cac-7c45-9b07-5fe66e4e2d29";
const sha = "a".repeat(64);

async function setup(options: { firstNameTrusted?: boolean; personalization?: boolean } = {}) {
  const t = testDb();
  const runArgs = {
    serviceToken,
    campaignSlug: "synthetic-upload",
    environment: "development" as const,
    runKey: `development:synthetic-upload:${crypto.randomUUID()}`,
    lockToken: `lock-${crypto.randomUUID()}`,
    lockDurationMs: 60_000,
    budgetMicroUsd: 1_000_000_000,
  };
  const run = await t.mutation(start, runArgs);
  const now = Date.now();
  const seeded = await t.run(async (ctx) => {
    await ctx.db.patch(run.campaignId, {
      instantlyCampaignId,
      instantlyCampaignStatus: 2,
      instantlyDesiredStateSha256: "b".repeat(64),
      instantlyReconciledAt: now,
    });
    const verificationRunId = await ctx.db.insert("providerRuns", {
      campaignId: run.campaignId,
      environment: "development",
      provider: "apify",
      operation: "email_verification",
      requestId: `verification-${crypto.randomUUID()}`,
      requestSha256: "c".repeat(64),
      status: "complete",
      recordCap: 1,
      costCapMicroUsd: 1_000,
      requestedCount: 1,
      estimatedCostMicroUsd: 1_000,
      actualCount: 1,
      actualCostMicroUsd: 1_000,
      capBreached: false,
      preparedAt: now - 2,
      attemptedAt: now - 1,
      completedAt: now,
    });
    const candidateId = await ctx.db.insert("leadCandidates", {
      campaignId: run.campaignId,
      source: "apify",
      sourceKey: `candidate-${crypto.randomUUID()}`,
      sourceId: `source-${crypto.randomUUID()}`,
      apifyRunId: "apify-verification-run",
      apifyDatasetId: "apify-verification-dataset",
      email: "alex@example.com",
      normalizedEmail: "alex@example.com",
      firstName: "Alex",
      firstNameTrusted: options.firstNameTrusted,
      qualificationStatus: "qualified_cui_unknown",
      suppressed: false,
      suppressions: [],
      importedAt: now,
      sourceUpdatedAt: now,
    });
    const leadId = await ctx.db.insert("leads", {
      campaignId: run.campaignId,
      normalizedEmail: "alex@example.com",
      firstName: "Alex",
      firstNameTrusted: options.firstNameTrusted,
      qualificationStatus: "qualified_cui_unknown",
      verificationStatus: "safe",
      verifiedAt: now,
      verificationExpiresAt: now + 86_400_000,
      employmentValidationStatus: "confirmed",
      employmentValidatedAt: now,
      currentJobTitle: "President",
      currentCompanyName: "Example Defense",
      currentCompanyDomain: "example.com",
      employmentEvidenceKey: "harvest:person:alex",
      currentCompanyRequalificationRequired: false,
      approvedCompanyDomains: [{ domain: "example.com", evidenceKey: "harvest:company:example", validatedAt: now }],
      routingState: "deployable",
      dataDeployable: true,
      suppressed: false,
      suppressions: [],
      ...(options.personalization ? {
        personalizationLine: "The company site describes precision manufacturing for defense programs.",
        personalizationBasis: "prospect_specific" as const,
        personalizationProvenanceKey: "research:company-site",
        personalizationSourceUrl: "https://example.com/capabilities",
        personalizationSourcedAt: now,
      } : {}),
      createdAt: now,
      updatedAt: now,
    });
    const verificationId = await ctx.db.insert("verifications", {
      campaignId: run.campaignId,
      leadId,
      candidateId,
      providerRunId: verificationRunId,
      provider: "apify",
      email: "alex@example.com",
      providerStatusRaw: "valid",
      classification: "safe",
      verifiedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    return { leadId, candidateId, verificationId, verificationRunId };
  });
  const ownership = {
    serviceToken,
    runId: run.runId,
    environment: "development" as const,
    lockToken: runArgs.lockToken,
  };
  return { t, run, ownership, ...seeded };
}

async function preparedFixture() {
  const fixture = await setup();
  const result = await fixture.t.mutation(prepare, {
    ...fixture.ownership,
    leadId: fixture.leadId,
    requestSha256: sha,
  });
  return { ...fixture, requestId: result.requestId };
}

describe("verified Instantly lead upload state", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("requires a separate approval and reserves the background upload cap across runs", async () => {
    const fixture = await setup();
    await fixture.t.mutation(finish, fixture.ownership);
    const sourceSha = "d".repeat(64);
    await fixture.t.run(async (ctx) => {
      await ctx.db.patch(fixture.run.campaignId, {
        sourcingEnvelopeSha256: sourceSha, sourcingMaxTotalLeads: 2,
        sourcingMaxTotalCostMicroUsd: 1_000_000,
      });
    });
    const lockToken = `lock-${crypto.randomUUID()}`;
    const started = await fixture.t.mutation(start, {
      serviceToken, campaignSlug: "synthetic-upload", environment: "development",
      runKey: `development:synthetic-upload:background:${crypto.randomUUID()}`,
      lockToken, lockDurationMs: 60_000, budgetMicroUsd: 0,
      sourcingEnvelopeSha256: sourceSha,
    });
    const ownership = { serviceToken, runId: started.runId, environment: "development", lockToken };
    await expect(fixture.t.query(listEligible, { ...ownership, limit: 10 }))
      .rejects.toThrow("background upload approval is missing or stale");
    const approvalRecord = {
      schema_version: 1, campaign_slug: "synthetic-upload", environment: "development",
      source_envelope_sha256: sourceSha, instantly_campaign_id: instantlyCampaignId,
      max_uploads: 1, approval_statement: "Upload one safe lead", approved_at: new Date().toISOString(),
    };
    await fixture.t.mutation(syncBackgroundUploadApproval, {
      serviceToken, campaignSlug: "synthetic-upload", environment: "development", approvalRecord,
    });
    expect((await fixture.t.query(listEligible, { ...ownership, limit: 10 })).leads).toHaveLength(1);
    await fixture.t.mutation(prepare, { ...ownership, leadId: fixture.leadId, requestSha256: sha });
    const second = await fixture.t.mutation(prepare, { ...ownership, leadId: fixture.leadId, requestSha256: sha });
    expect(second).toMatchObject({ status: "prepared", reused: true });
    expect((await fixture.t.query(listEligible, { ...ownership, limit: 10 })).leads)
      .toEqual([expect.objectContaining({ leadId: fixture.leadId, uploadState: "prepared" })]);
    expect(await fixture.t.run(async (ctx) =>
      (await ctx.db.get(fixture.run.campaignId as Id<"campaigns">))?.backgroundUploadReserved))
      .toBe(1);
    await expect(fixture.t.mutation(syncBackgroundUploadApproval, {
      serviceToken, campaignSlug: "synthetic-upload", environment: "development",
      approvalRecord: { ...approvalRecord, instantly_campaign_id: "019e2da1-4cac-7c45-9b07-5fe66e4e2d30" },
    })).rejects.toThrow("approval missing, malformed, or stale");

    // A newly approved source envelope is a new approval: its upload cap counts from zero.
    const nextSha = "e".repeat(64);
    await fixture.t.run(async (ctx) => {
      await ctx.db.patch(fixture.run.campaignId, { sourcingEnvelopeSha256: nextSha });
    });
    const renewed = await fixture.t.mutation(syncBackgroundUploadApproval, {
      serviceToken, campaignSlug: "synthetic-upload", environment: "development",
      approvalRecord: { ...approvalRecord, source_envelope_sha256: nextSha },
    });
    expect(renewed.remaining).toBe(1);
  });

  it("lists only canonically eligible leads while name and personalization remain optional", async () => {
    const legacy = await setup();
    const legacyResult = await legacy.t.query(listEligible, { ...legacy.ownership, limit: 10 });
    expect(legacyResult.leads).toEqual([expect.objectContaining({
      leadId: legacy.leadId,
      normalizedEmail: "alex@example.com",
      firstName: "Alex",
      firstNameTrusted: false,
      personalizationLine: null,
      instantlyCampaignId,
    })]);
    expect(await legacy.t.query(getCandidate, { ...legacy.ownership, leadId: legacy.leadId }))
      .toMatchObject({
        campaignSlug: "synthetic-upload",
        instantlyCampaignId,
        lead: { leadId: legacy.leadId, normalizedEmail: "alex@example.com", firstNameTrusted: false },
        eligibility: { eligible: true, reason: null },
        upload: { state: "not_prepared", requestId: null, instantlyLeadId: null },
      });

    const trusted = await setup({ firstNameTrusted: true, personalization: true });
    const trustedResult = await trusted.t.query(listEligible, { ...trusted.ownership, limit: 10 });
    expect(trustedResult.leads[0]).toMatchObject({
      firstNameTrusted: true,
      personalizationBasis: "prospect_specific",
    });
  });

  it.each([
    ["qualification", { qualificationStatus: "disqualified", dataDeployable: false }],
    ["employment", { employmentValidationStatus: "unresolved", dataDeployable: false }],
    ["requalification", { currentCompanyRequalificationRequired: true, dataDeployable: false }],
    ["wrong-domain email", { normalizedEmail: "alex@gmail.com", dataDeployable: false }],
    ["unsafe verification", { verificationStatus: "risky", dataDeployable: false }],
    ["expired verification", { verificationExpiresAt: 1, dataDeployable: false }],
    ["routing review", { routingState: "manual_review", dataDeployable: false }],
  ])("blocks %s before preparation", async (_label, patch) => {
    const fixture = await setup();
    await fixture.t.run(async (ctx) => await ctx.db.patch(fixture.leadId, patch as any));
    const listed = await fixture.t.query(listEligible, { ...fixture.ownership, limit: 10 });
    expect(listed.leads).toEqual([]);
    await expect(fixture.t.mutation(prepare, {
      ...fixture.ownership, leadId: fixture.leadId, requestSha256: sha,
    })).rejects.toThrow("lead upload blocked");
  });

  it("blocks suppression and unsubscribe evidence", async () => {
    const fixture = await setup();
    await fixture.t.run(async (ctx) => await ctx.db.patch(fixture.leadId, {
      suppressed: true,
      suppressions: [{ reason: "unsubscribe", source: "reply", sourceKey: "reply-1", createdAt: Date.now() }],
      dataDeployable: false,
      routingState: "suppressed",
    }));
    expect((await fixture.t.query(listEligible, { ...fixture.ownership, limit: 10 })).leads).toEqual([]);
    await expect(fixture.t.mutation(prepare, {
      ...fixture.ownership, leadId: fixture.leadId, requestSha256: sha,
    })).rejects.toThrow("lead upload blocked");
  });

  it("requires matching canonical verification history and a completed independent run", async () => {
    for (const mutate of [
      async (fixture: Awaited<ReturnType<typeof setup>>) => fixture.t.run(async (ctx) =>
        await ctx.db.patch(fixture.verificationId, { email: "other@example.com" })),
      async (fixture: Awaited<ReturnType<typeof setup>>) => fixture.t.run(async (ctx) =>
        await ctx.db.patch(fixture.verificationRunId, { status: "needs_review" })),
      async (fixture: Awaited<ReturnType<typeof setup>>) => fixture.t.run(async (ctx) =>
        await ctx.db.patch(fixture.verificationRunId, { operation: "fallback_work_email_enrichment" })),
    ]) {
      const fixture = await setup();
      await mutate(fixture);
      expect((await fixture.t.query(listEligible, { ...fixture.ownership, limit: 10 })).leads).toEqual([]);
      await expect(fixture.t.mutation(prepare, {
        ...fixture.ownership, leadId: fixture.leadId, requestSha256: sha,
      })).rejects.toThrow("lead upload blocked");
    }
  });

  it("requires a reconciled paused Instantly campaign", async () => {
    const fixture = await setup();
    await fixture.t.run(async (ctx) => await ctx.db.patch(fixture.run.campaignId, { instantlyCampaignStatus: 1 }));
    await expect(fixture.t.query(listEligible, { ...fixture.ownership, limit: 10 }))
      .rejects.toThrow("not reconciled and paused");
  });

  it("prepares one deterministic identity, reuses it exactly, and rejects payload collisions", async () => {
    const fixture = await setup();
    const first = await fixture.t.mutation(prepare, {
      ...fixture.ownership, leadId: fixture.leadId, requestSha256: sha,
    });
    const replay = await fixture.t.mutation(prepare, {
      ...fixture.ownership, leadId: fixture.leadId, requestSha256: sha,
    });
    expect(first).toMatchObject({ status: "prepared", reused: false });
    expect(replay).toEqual({ ...first, reused: true });
    expect(first.requestId).toContain(`instantly-lead-upload-v1:development:${fixture.run.campaignId}:${instantlyCampaignId}:${fixture.leadId}:alex@example.com`);
    await expect(fixture.t.mutation(prepare, {
      ...fixture.ownership, leadId: fixture.leadId, requestSha256: "d".repeat(64),
    })).rejects.toThrow("payload identity mismatch");
  });

  it("rechecks eligibility before attempted and permanently routes changed eligibility to upload review", async () => {
    const fixture = await preparedFixture();
    await fixture.t.run(async (ctx) => await ctx.db.patch(fixture.leadId, {
      suppressed: true,
      suppressions: [{ reason: "unsubscribe", source: "reply", sourceKey: "reply-after-prepare", createdAt: Date.now() }],
      dataDeployable: false,
      routingState: "suppressed",
    }));
    const result = await fixture.t.mutation(markAttempted, {
      ...fixture.ownership, leadId: fixture.leadId, requestId: fixture.requestId, requestSha256: sha,
    });
    expect(result).toEqual({ attempted: false, status: "needs_review", reason: "eligibility_changed_before_attempt" });
    const lead = await fixture.t.run(async (ctx) => await ctx.db.get(fixture.leadId));
    expect(lead).toMatchObject({
      instantlyUploadState: "needs_review",
      instantlyUploadErrorCode: "eligibility_changed_before_attempt",
      suppressed: true,
      dataDeployable: false,
    });
    await expect(fixture.t.mutation(prepare, {
      ...fixture.ownership, leadId: fixture.leadId, requestSha256: sha,
    })).rejects.toThrow("cannot be prepared");
  });

  it("marks attempted exactly once and stores an exact immutable receipt", async () => {
    const fixture = await preparedFixture();
    const attempted = await fixture.t.mutation(markAttempted, {
      ...fixture.ownership, leadId: fixture.leadId, requestId: fixture.requestId, requestSha256: sha,
    });
    expect(attempted).toMatchObject({ attempted: true, status: "attempted" });
    await expect(fixture.t.mutation(markAttempted, {
      ...fixture.ownership, leadId: fixture.leadId, requestId: fixture.requestId, requestSha256: sha,
    })).rejects.toThrow("only a prepared");
    const receipt = {
      ...fixture.ownership,
      leadId: fixture.leadId,
      requestId: fixture.requestId,
      requestSha256: sha,
      instantlyLeadId,
      remoteCampaignId: instantlyCampaignId,
      remoteEmail: "alex@example.com",
    };
    const completed = await fixture.t.mutation(complete, receipt);
    expect(completed).toMatchObject({ status: "uploaded", reused: false, instantlyLeadId });
    expect(await fixture.t.mutation(complete, receipt)).toEqual({ ...completed, reused: true });
    expect(await fixture.t.mutation(prepare, {
      ...fixture.ownership, leadId: fixture.leadId, requestSha256: sha,
    })).toMatchObject({ status: "uploaded", reused: true, instantlyLeadId });
    await expect(fixture.t.mutation(complete, { ...receipt, remoteEmail: "other@example.com" }))
      .rejects.toThrow("receipt identity mismatch");
  });

  it("keeps post-prepare review non-retryable but permits exact read-only receipt recovery", async () => {
    for (const transition of ["prepared", "attempted", "needs_review"] as const) {
      const fixture = await preparedFixture();
      if (transition === "attempted" || transition === "needs_review") {
        await fixture.t.mutation(markAttempted, {
          ...fixture.ownership, leadId: fixture.leadId, requestId: fixture.requestId, requestSha256: sha,
        });
      }
      if (transition === "needs_review") {
        await fixture.t.mutation(markNeedsReview, {
          ...fixture.ownership,
          leadId: fixture.leadId,
          requestId: fixture.requestId,
          requestSha256: sha,
          reasonCode: "provider_outcome_ambiguous",
        });
        await expect(fixture.t.mutation(prepare, {
          ...fixture.ownership, leadId: fixture.leadId, requestSha256: sha,
        })).rejects.toThrow("cannot be prepared");
      }
      const result = await fixture.t.mutation(recover, {
        ...fixture.ownership,
        leadId: fixture.leadId,
        requestId: fixture.requestId,
        requestSha256: sha,
        instantlyLeadId,
        remoteCampaignId: instantlyCampaignId,
        remoteEmail: "alex@example.com",
      });
      expect(result).toMatchObject({ status: "uploaded", instantlyLeadId });
    }
  });

  it("rejects contradictory recovery, wrong environment, and wrong lock ownership", async () => {
    const fixture = await preparedFixture();
    await expect(fixture.t.mutation(recover, {
      ...fixture.ownership,
      leadId: fixture.leadId,
      requestId: fixture.requestId,
      requestSha256: sha,
      instantlyLeadId,
      remoteCampaignId: "019e2da1-4cac-7c45-9b07-5fe66e4e2d30",
      remoteEmail: "alex@example.com",
    })).rejects.toThrow("receipt identity mismatch");
    await expect(fixture.t.mutation(markNeedsReview, {
      ...fixture.ownership,
      lockToken: "wrong-owner",
      leadId: fixture.leadId,
      requestId: fixture.requestId,
      requestSha256: sha,
      reasonCode: "manual_review_required",
    })).rejects.toThrow("lock ownership mismatch");
    await expect(fixture.t.query(listEligible, {
      ...fixture.ownership,
      environment: "staging",
      limit: 10,
    })).rejects.toThrow("environment mismatch");
  });

  it("does not alter campaign activation or lead qualification while tracking upload review", async () => {
    const fixture = await preparedFixture();
    await fixture.t.mutation(markNeedsReview, {
      ...fixture.ownership,
      leadId: fixture.leadId,
      requestId: fixture.requestId,
      requestSha256: sha,
      reasonCode: "provider_outcome_ambiguous",
    });
    const { lead, campaign, events } = await fixture.t.run(async (ctx) => ({
      lead: await ctx.db.get(fixture.leadId),
      campaign: await ctx.db.get(fixture.run.campaignId),
      events: await ctx.db.query("leadEvents").collect(),
    }));
    expect(lead).toMatchObject({
      qualificationStatus: "qualified_cui_unknown",
      verificationStatus: "safe",
      dataDeployable: true,
      routingState: "deployable",
      instantlyUploadState: "needs_review",
    });
    expect(campaign).toMatchObject({ instantlyCampaignStatus: 2 });
    expect(events.filter((event) => event.eventType === "instantly_lead_upload_state_changed"))
      .toEqual(expect.arrayContaining([expect.objectContaining({
        leadId: fixture.leadId,
        source: "instantly",
        resultingState: "needs_review",
        reasonCode: "provider_outcome_ambiguous",
      })]));
  });
});
