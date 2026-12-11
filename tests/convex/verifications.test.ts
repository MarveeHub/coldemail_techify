import { describe, expect, it } from "vitest";
import { internal } from "../../convex/_generated/api";
import { completeRun, completeVerificationRun, internalRef, qualifyAndVerify, seedCampaign, seedCandidate, seedPipelineRun, testDb, validateEmployment } from "./helpers";

async function completeInvalidEmailRecovery(t: ReturnType<typeof testDb>, campaignId: any, leadId: any, invalidEmail: string) {
  const requestId = `invalid-email-recovery:${leadId}:${invalidEmail}`;
  const pipelineRunId = await seedPipelineRun(t, campaignId);
  const prepared = await t.mutation(internal.providerRuns.prepare, {
    campaignId, pipelineRunId, provider: "apify", operation: "fallback_work_email_enrichment", requestId,
    requestSha256: "d".repeat(64), actorId: "example/email-finder", buildId: "build-1",
    recordCap: 1, costCapMicroUsd: 10_000, requestedCount: 1, estimatedCostMicroUsd: 10_000,
  });
  const claimed = await t.mutation(internal.leads.claimInvalidEmailRecovery, {
    campaignId, leadId, providerRunId: prepared.runId, requestId, operatorIdentity: "stephanie",
  });
  const replay = await t.mutation(internal.leads.claimInvalidEmailRecovery, {
    campaignId, leadId, providerRunId: prepared.runId, requestId, operatorIdentity: "stephanie",
  });
  expect(replay).toEqual({ ...claimed, reused: true });
  await t.mutation(internal.providerRuns.markAttempted, { campaignId, runId: prepared.runId });
  await t.mutation(internal.providerRuns.complete, {
    campaignId, runId: prepared.runId, externalRunId: `run-${requestId}`,
    datasetId: `dataset-${requestId}`, actualCount: 1, actualCostMicroUsd: 10_000,
  });
  return { requestId, providerRunId: prepared.runId };
}

describe("verification and deployability invariants", () => {
  it("propagates only explicit first-name trust and keeps legacy missing trust false", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    for (const [suffix, explicitTrust] of [["trusted", true], ["legacy", undefined]] as const) {
      const candidate = await seedCandidate(t, campaignId, suffix, explicitTrust);
      await t.mutation(internal.leads.applyQualification, {
        campaignId,
        updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
      });
      await validateEmployment(t, campaignId, candidate!._id);
      const { runId: providerRunId } = await completeVerificationRun(t, campaignId, `trust-${suffix}`);
      await t.mutation(internal.verifications.ingestBatch, {
        campaignId,
        providerRunId,
        rows: [{
          candidateId: candidate!._id,
          email: `${suffix}@example.com`,
          classification: "safe",
          providerStatusRaw: "valid",
          verifiedAt: 1_800_000_000_000,
        }],
      });
      const lead = await t.run(async (ctx) => await ctx.db.query("leads")
        .withIndex("by_campaign_normalized_email", (q) =>
          q.eq("campaignId", campaignId).eq("normalizedEmail", `${suffix}@example.com`))
        .unique());
      expect(lead?.firstNameTrusted === true).toBe(explicitTrust === true);
    }
  });

  it("carries corroborated name trust from employment into a verified lead", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "name-trust");
    const candidate = await seedCandidate(t, campaignId, "name-trust");
    await t.mutation(internal.leads.applyQualification, {
      campaignId, updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
    });
    await validateEmployment(t, campaignId, candidate!._id, 1_800_000_000_000, true);
    const { runId: providerRunId } = await completeVerificationRun(t, campaignId, "name-trust-verification");
    await t.mutation(internal.verifications.ingestBatch, {
      campaignId, providerRunId,
      rows: [{ candidateId: candidate!._id, email: "name-trust@example.com", classification: "safe",
        providerStatusRaw: "valid", verifiedAt: 1_800_000_000_100 }],
    });
    const lead = await t.run(async (ctx) => await ctx.db.query("leads")
      .withIndex("by_campaign_normalized_email", (q) =>
        q.eq("campaignId", campaignId).eq("normalizedEmail", "name-trust@example.com"))
      .unique());
    expect(lead?.firstNameTrusted).toBe(true);
    await validateEmployment(t, campaignId, candidate!._id, 1_800_000_000_200, false);
    const downgraded = await t.run(async (ctx) => await ctx.db.get(lead!._id));
    expect(downgraded?.firstNameTrusted).toBe(false);
  });

  it("is idempotent, honors qualification, and never clears suppression on stale results", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    const candidate = await seedCandidate(t, campaignId);
    await t.mutation(internal.leads.applyQualification, {
      campaignId,
      updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
    });
    await validateEmployment(t, campaignId, candidate!._id);
    const { runId: providerRunId } = await completeVerificationRun(t, campaignId, "job-1");
    const safe = {
      campaignId, providerRunId,
      rows: [{ candidateId: candidate!._id, email: "one@example.com", classification: "safe" as const, providerStatusRaw: "valid", evidenceJson: "{\"mx\":true}", verifiedAt: 1_800_000_000_000 }],
    };
    await t.mutation(internal.verifications.ingestBatch, safe);
    await t.mutation(internal.verifications.ingestBatch, safe);

    let stats = await t.run(async (ctx) => await ctx.db.query("campaignStats").withIndex("by_campaign", (q) => q.eq("campaignId", campaignId)).unique());
    expect(stats).toMatchObject({ candidateCount: 1, leadCount: 1, deployableLeadCount: 1 });

    await t.mutation(internal.leads.applySuppression, {
      campaignId,
      rows: [{ candidateId: candidate!._id, suppression: { reason: "legal", source: "operator", sourceKey: "legal-1", createdAt: 1_800_000_000_100 } }],
    });
    await t.mutation(internal.verifications.ingestBatch, {
      ...safe,
      rows: [{ ...safe.rows[0], classification: "invalid" as const, providerStatusRaw: "stale", verifiedAt: 1_700_000_000_000 }],
    });
    const lead = await t.run(async (ctx) => await ctx.db.query("leads").withIndex("by_campaign_normalized_email", (q) => q.eq("campaignId", campaignId).eq("normalizedEmail", "one@example.com")).unique());
    stats = await t.run(async (ctx) => await ctx.db.query("campaignStats").withIndex("by_campaign", (q) => q.eq("campaignId", campaignId)).unique());
    expect(lead?.verificationStatus).toBe("safe");
    expect(lead).toMatchObject({
      jobTitle: "President", currentJobTitle: "President",
      companyName: "Example Defense", currentCompanyName: "Example Defense",
      companyDomain: "example.com", currentCompanyDomain: "example.com",
    });
    expect(lead?.suppressions).toContainEqual(expect.objectContaining({ reason: "legal", sourceKey: "legal-1" }));
    expect(stats?.deployableLeadCount).toBe(0);
  });

  it("rejects cross-campaign candidates and invalid provider jobs", async () => {
    const t = testDb();
    const campaignA = await seedCampaign(t, "campaign-a");
    const campaignB = await seedCampaign(t, "campaign-b");
    const candidate = await seedCandidate(t, campaignA);
    const { runId } = await completeVerificationRun(t, campaignB, "job-b");
    await expect(t.mutation(internal.verifications.ingestBatch, {
      campaignId: campaignB, providerRunId: runId,
      rows: [{ candidateId: candidate!._id, email: "one@example.com", classification: "safe", providerStatusRaw: "valid", verifiedAt: 1_800_000_000_000 }],
    })).rejects.toThrow("candidate does not belong to campaign");
  });

  it("requires the provider-neutral Apify email_verification operation", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t);
    const candidate = await seedCandidate(t, campaignId);
    const runId = await completeRun(t, campaignId, "apify", "enrichment-job", "enrichment-job", "fallback_work_email_enrichment");
    await expect(t.mutation(internal.verifications.ingestBatch, {
      campaignId, providerRunId: runId,
      rows: [{ candidateId: candidate!._id, email: "one@example.com", classification: "safe", providerStatusRaw: "FOUND", verifiedAt: 1_800_000_000_000 }],
    })).rejects.toThrow("verification requires an Apify email_verification run");
  });

  it("fails closed until current employment and an approved email domain are durable", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "domain-gate");
    const candidate = await seedCandidate(t, campaignId);
    await t.mutation(internal.leads.applyQualification, {
      campaignId, updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
    });
    const { runId } = await completeVerificationRun(t, campaignId, "domain-gate-job");
    const input = {
      campaignId, providerRunId: runId,
      rows: [{ candidateId: candidate!._id, email: "one@example.com", classification: "safe" as const, providerStatusRaw: "valid", verifiedAt: 1_800_000_000_000 }],
    };
    await expect(t.mutation(internal.verifications.ingestBatch, input)).rejects.toThrow("verification requires a current company");
    await t.mutation(internal.leads.applyValidationBatch, {
      campaignId,
      rows: [{
        candidateId: candidate!._id, employmentStatus: "mismatch", employmentValidatedAt: 1_800_000_000_000,
        currentCompanyRequalificationRequired: true, approvedCompanyDomains: [],
        routingState: "current_company_requalification_required",
      }],
    });
    await expect(t.mutation(internal.verifications.ingestBatch, input)).rejects.toThrow("verification requires a current company");
  });

  it("removes deployability and deployable routing when qualification becomes disqualified", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "qualification-regression");
    const candidate = await seedCandidate(t, campaignId);
    const lead = await qualifyAndVerify(t, campaignId, candidate!._id, "qualification-regression-job");
    expect(lead).toMatchObject({ dataDeployable: true, routingState: "deployable" });

    await t.mutation(internal.leads.applyQualification, {
      campaignId,
      updates: [{ candidateId: candidate!._id, status: "disqualified", reason: "outside approved ICP" }],
    });
    const updated = await t.run(async (ctx) => await ctx.db.get(lead!._id));
    expect(updated?.dataDeployable).toBe(false);
    expect(updated?.routingState).toBe("rejected");
    expect(updated?.routingState).not.toBe("deployable");
  });

  it("blocks verification while current-company requalification is required", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "requalification-gate");
    const candidate = await seedCandidate(t, campaignId);
    await t.mutation(internal.leads.applyQualification, {
      campaignId, updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
    });
    await validateEmployment(t, campaignId, candidate!._id);
    await t.run(async (ctx) => await ctx.db.patch(candidate!._id, { currentCompanyRequalificationRequired: true }));
    const { runId } = await completeVerificationRun(t, campaignId, "requalification-gate-job");
    await expect(t.mutation(internal.verifications.ingestBatch, {
      campaignId, providerRunId: runId,
      rows: [{ candidateId: candidate!._id, email: "one@example.com", classification: "safe", providerStatusRaw: "valid", verifiedAt: 1_800_000_000_000 }],
    })).rejects.toThrow("current-company requalification");
    const lead = await t.run(async (ctx) => await ctx.db.query("leads")
      .withIndex("by_campaign_normalized_email", (q) => q.eq("campaignId", campaignId).eq("normalizedEmail", "one@example.com")).unique());
    expect(lead).toBeNull();
  });

  it("rejects a verified email outside the approved current-company domain set", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "unapproved-domain");
    const candidate = await seedCandidate(t, campaignId);
    await t.mutation(internal.leads.applyQualification, {
      campaignId, updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
    });
    await validateEmployment(t, campaignId, candidate!._id);
    const { runId } = await completeVerificationRun(t, campaignId, "unapproved-domain-job");
    await expect(t.mutation(internal.verifications.ingestBatch, {
      campaignId, providerRunId: runId,
      rows: [{ candidateId: candidate!._id, email: "one@unrelated.example", classification: "safe", providerStatusRaw: "valid", verifiedAt: 1_800_000_000_000 }],
    })).rejects.toThrow("email domain is not approved");
  });

  it.each(["risky", "invalid", "unknown"] as const)(
    "keeps a fresh %s verification non-deployable",
    async (classification) => {
      const t = testDb();
      const campaignId = await seedCampaign(t, `non-safe-${classification}`);
      const candidate = await seedCandidate(t, campaignId);
      await t.mutation(internal.leads.applyQualification, {
        campaignId, updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
      });
      await validateEmployment(t, campaignId, candidate!._id);
      const { runId } = await completeVerificationRun(t, campaignId, `non-safe-${classification}-run`);
      await t.mutation(internal.verifications.ingestBatch, {
        campaignId, providerRunId: runId,
        rows: [{ candidateId: candidate!._id, email: "one@example.com", classification, providerStatusRaw: classification, verifiedAt: 1_800_000_000_000 }],
      });
      const lead = await t.run(async (ctx) => await ctx.db.query("leads")
        .withIndex("by_campaign_normalized_email", (q) => q.eq("campaignId", campaignId).eq("normalizedEmail", "one@example.com")).unique());
      expect(lead).toMatchObject({
        verificationStatus: classification,
        dataDeployable: false,
        routingState: classification === "invalid" ? "needs_email_enrichment" : "qualified_non_deployable",
      });
    },
  );

  it("rejects a verification provider run from another environment", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "verification-environment");
    const candidate = await seedCandidate(t, campaignId);
    await t.mutation(internal.leads.applyQualification, {
      campaignId, updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
    });
    await validateEmployment(t, campaignId, candidate!._id);
    const { runId } = await completeVerificationRun(t, campaignId, "verification-environment-job");
    await t.run(async (ctx) => await ctx.db.patch(runId, { environment: "production" }));
    await expect(t.mutation(internal.verifications.ingestBatch, {
      campaignId, providerRunId: runId,
      rows: [{ candidateId: candidate!._id, email: "one@example.com", classification: "safe", providerStatusRaw: "valid", verifiedAt: 1_800_000_000_000 }],
    })).rejects.toThrow("provider run environment mismatch");
  });

  it("claims one durable recovery operation and promotes only a different safe email", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "invalid-recovery-safe");
    const candidate = await seedCandidate(t, campaignId);
    await t.mutation(internal.leads.applyQualification, {
      campaignId, updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
    });
    await validateEmployment(t, campaignId, candidate!._id);
    const initialRun = await completeVerificationRun(t, campaignId, "invalid-initial-job");
    await t.mutation(internal.verifications.ingestBatch, {
      campaignId, providerRunId: initialRun.runId,
      rows: [{ candidateId: candidate!._id, email: "one@example.com", classification: "invalid", providerStatusRaw: "invalid", verifiedAt: 1_800_000_000_000 }],
    });
    let lead = await t.run(async (ctx) => await ctx.db.query("leads")
      .withIndex("by_campaign_normalized_email", (q) => q.eq("campaignId", campaignId).eq("normalizedEmail", "one@example.com")).unique());
    expect(lead).toMatchObject({
      normalizedEmail: "one@example.com", invalidEmailRecoveryRequired: true,
      invalidEmailRecoveryUsed: false, invalidEmailRecoveryState: "required",
      routingState: "needs_email_enrichment",
    });

    const recovery = await completeInvalidEmailRecovery(t, campaignId, lead!._id, "one@example.com");
    const recoveryState = await t.query(internal.leads.getInvalidEmailRecoveryState, { campaignId, leadId: lead!._id });
    expect(recoveryState).toMatchObject({
      invalidEmailRecoveryRequired: true, invalidEmailRecoveryUsed: true,
      invalidEmailRecoveryState: "claimed",
      invalidEmailRecoveryProviderRunId: recovery.providerRunId,
      invalidEmailRecoveryRequestId: recovery.requestId,
      knownInvalidEmails: ["one@example.com"],
    });
    const second = await t.mutation(internal.providerRuns.prepare, {
      campaignId, pipelineRunId: await seedPipelineRun(t, campaignId), provider: "apify", operation: "fallback_work_email_enrichment", requestId: "second-recovery",
      requestSha256: "f".repeat(64), actorId: "example/email-finder", buildId: "build-1",
      recordCap: 1, costCapMicroUsd: 10_000, requestedCount: 1, estimatedCostMicroUsd: 10_000,
    });
    await expect(t.mutation(internal.leads.claimInvalidEmailRecovery, {
      campaignId, leadId: lead!._id, providerRunId: second.runId,
      requestId: "second-recovery", operatorIdentity: "stephanie",
    })).rejects.toThrow("slot is already claimed");
    expect((await t.run(async (ctx) => await ctx.db.get(second.runId)))?.status).toBe("prepared");

    const recoveredRun = await completeVerificationRun(t, campaignId, "recovered-safe-job");
    await t.mutation(internal.verifications.ingestBatch, {
      campaignId, providerRunId: recoveredRun.runId,
      rows: [{ candidateId: candidate!._id, email: "replacement@example.com", classification: "safe", providerStatusRaw: "valid", verifiedAt: 1_800_000_001_000 }],
    });
    lead = await t.run(async (ctx) => await ctx.db.get(lead!._id));
    expect(lead).toMatchObject({
      normalizedEmail: "replacement@example.com", verificationStatus: "safe",
      invalidEmailRecoveryRequired: false, invalidEmailRecoveryUsed: true,
      invalidEmailRecoveryState: "recovered",
      dataDeployable: true, routingState: "deployable",
    });
    const history = await t.run(async (ctx) => await ctx.db.query("verifications")
      .withIndex("by_lead_verified_at", (q) => q.eq("leadId", lead!._id)).collect());
    expect(history.map((record) => [record.email, record.classification])).toEqual([
      ["one@example.com", "invalid"], ["replacement@example.com", "safe"],
    ]);
  });

  it("durably exhausts a Gmail recovery result and rejects another automatic recovery operation", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "personal-email-recovery-exhaustion");
    const candidate = await seedCandidate(t, campaignId);
    await t.mutation(internal.leads.applyQualification, {
      campaignId, updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
    });
    await validateEmployment(t, campaignId, candidate!._id);
    const initialRun = await completeVerificationRun(t, campaignId, "personal-recovery-initial-job");
    await t.mutation(internal.verifications.ingestBatch, {
      campaignId, providerRunId: initialRun.runId,
      rows: [{ candidateId: candidate!._id, email: "one@example.com", classification: "invalid", providerStatusRaw: "invalid", verifiedAt: 1_800_000_000_000 }],
    });
    const lead = await t.run(async (ctx) => await ctx.db.query("leads")
      .withIndex("by_campaign_normalized_email", (q) => q.eq("campaignId", campaignId).eq("normalizedEmail", "one@example.com")).unique());
    const recovery = await completeInvalidEmailRecovery(t, campaignId, lead!._id, "one@example.com");

    await t.mutation(internal.leads.exhaustInvalidEmailRecovery, {
      campaignId, leadId: lead!._id, providerRunId: recovery.providerRunId,
      reasonCode: "personal_or_free_email", operatorIdentity: "stephanie",
    });
    const exhausted = await t.run(async (ctx) => await ctx.db.get(lead!._id));
    const routedCandidate = await t.run(async (ctx) => await ctx.db.get(candidate!._id));
    expect(exhausted).toMatchObject({
      normalizedEmail: "one@example.com", verificationStatus: "invalid",
      invalidEmailRecoveryRequired: false, invalidEmailRecoveryUsed: true,
      invalidEmailRecoveryState: "exhausted",
      invalidEmailRecoveryProviderRunId: recovery.providerRunId,
      invalidEmailRecoveryRequestId: recovery.requestId,
      dataDeployable: false, routingState: "manual_review",
      routingReasonCode: "personal_or_free_email",
    });
    expect(routedCandidate).toMatchObject({
      routingState: "manual_review", routingReasonCode: "personal_or_free_email",
    });
    const history = await t.run(async (ctx) => await ctx.db.query("verifications")
      .withIndex("by_lead_verified_at", (q) => q.eq("leadId", lead!._id)).collect());
    expect(history.map((record) => [record.email, record.classification])).toEqual([
      ["one@example.com", "invalid"],
    ]);

    const forbidden = await t.mutation(internal.providerRuns.prepare, {
      campaignId, pipelineRunId: await seedPipelineRun(t, campaignId), provider: "apify", operation: "fallback_work_email_enrichment",
      requestId: "forbidden-second-personal-email-recovery", requestSha256: "f".repeat(64),
      actorId: "example/email-finder", buildId: "build-1", recordCap: 1,
      costCapMicroUsd: 10_000, requestedCount: 1, estimatedCostMicroUsd: 10_000,
    });
    await expect(t.mutation(internal.leads.claimInvalidEmailRecovery, {
      campaignId, leadId: lead!._id, providerRunId: forbidden.runId,
      requestId: "forbidden-second-personal-email-recovery", operatorIdentity: "stephanie",
    })).rejects.toThrow("slot is already closed");
  });

  it("stores a failed recovered address in history without replacing the invalid canonical email", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "invalid-recovery-failed");
    const candidate = await seedCandidate(t, campaignId);
    await t.mutation(internal.leads.applyQualification, {
      campaignId, updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
    });
    await validateEmployment(t, campaignId, candidate!._id);
    const initialRun = await completeVerificationRun(t, campaignId, "invalid-failed-initial-job");
    await t.mutation(internal.verifications.ingestBatch, {
      campaignId, providerRunId: initialRun.runId,
      rows: [{ candidateId: candidate!._id, email: "one@example.com", classification: "invalid", providerStatusRaw: "invalid", verifiedAt: 1_800_000_000_000 }],
    });
    const lead = await t.run(async (ctx) => await ctx.db.query("leads")
      .withIndex("by_campaign_normalized_email", (q) => q.eq("campaignId", campaignId).eq("normalizedEmail", "one@example.com")).unique());
    await completeInvalidEmailRecovery(t, campaignId, lead!._id, "one@example.com");
    const recoveredRun = await completeVerificationRun(t, campaignId, "recovered-invalid-job");
    await t.mutation(internal.verifications.ingestBatch, {
      campaignId, providerRunId: recoveredRun.runId,
      rows: [{ candidateId: candidate!._id, email: "bad-replacement@example.com", classification: "invalid", providerStatusRaw: "invalid", verifiedAt: 1_800_000_001_000 }],
    });
    const updated = await t.run(async (ctx) => await ctx.db.get(lead!._id));
    expect(updated).toMatchObject({
      normalizedEmail: "one@example.com", verificationStatus: "invalid",
      invalidEmailRecoveryRequired: false, invalidEmailRecoveryUsed: true,
      invalidEmailRecoveryState: "exhausted",
      dataDeployable: false, routingState: "manual_review", routingReasonCode: "recovered_email_invalid",
    });
    const recoveryState = await t.query(internal.leads.getInvalidEmailRecoveryState, { campaignId, leadId: lead!._id });
    expect(recoveryState.knownInvalidEmails).toEqual(["bad-replacement@example.com", "one@example.com"]);
  });

  it("keeps legacy verification rows without email and uses the current invalid canonical as an exclusion", async () => {
    const t = testDb();
    const campaignId = await seedCampaign(t, "legacy-verification-email");
    const candidate = await seedCandidate(t, campaignId);
    await t.mutation(internal.leads.applyQualification, {
      campaignId, updates: [{ candidateId: candidate!._id, status: "qualified_cui_unknown" }],
    });
    await validateEmployment(t, campaignId, candidate!._id);
    const run = await completeVerificationRun(t, campaignId, "legacy-verification-email-job");
    await t.mutation(internal.verifications.ingestBatch, {
      campaignId, providerRunId: run.runId,
      rows: [{ candidateId: candidate!._id, email: "one@example.com", classification: "invalid", providerStatusRaw: "invalid", verifiedAt: 1_800_000_000_000 }],
    });
    const lead = await t.run(async (ctx) => await ctx.db.query("leads")
      .withIndex("by_campaign_normalized_email", (q) => q.eq("campaignId", campaignId).eq("normalizedEmail", "one@example.com")).unique());
    const record = await t.run(async (ctx) => await ctx.db.query("verifications")
      .withIndex("by_lead_verified_at", (q) => q.eq("leadId", lead!._id)).unique());
    await t.run(async (ctx) => await ctx.db.patch(record!._id, { email: undefined }));

    const state = await t.query(internal.leads.getInvalidEmailRecoveryState, { campaignId, leadId: lead!._id });
    expect(state.knownInvalidEmails).toEqual(["one@example.com"]);
    expect((await t.run(async (ctx) => await ctx.db.get(record!._id)))?.email).toBeUndefined();
  });
});
