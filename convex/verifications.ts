import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { hasCurrentCompany, isOperationallyDeployable, mergeSuppressions, verificationStatus, type SuppressionEntry } from "./model";
import { insertAuditEvent } from "./lib/audit";
import { adjustCampaignStats } from "./lib/stats";
import { assertBatchSize, assertPositiveInteger, assertTimestamp, normalizedEmail, normalizedText, optionalText, withoutUndefined } from "./lib/validation";

const verificationRow = v.object({
  candidateId: v.id("leadCandidates"), email: v.string(), classification: verificationStatus,
  providerStatusRaw: v.string(), evidenceJson: v.optional(v.string()), verifiedAt: v.number(), firstName: v.optional(v.string()),
  firstNameTrusted: v.optional(v.boolean()),
  lastName: v.optional(v.string()), jobTitle: v.optional(v.string()), companyName: v.optional(v.string()),
  normalizedCompanyName: v.optional(v.string()), companyDomain: v.optional(v.string()),
  linkedinUrl: v.optional(v.string()), city: v.optional(v.string()), region: v.optional(v.string()),
  country: v.optional(v.string()),
});

export const ingestBatch = internalMutation({
  args: {
    campaignId: v.id("campaigns"), providerRunId: v.id("providerRuns"),
    rows: v.array(verificationRow),
  },
  handler: async (ctx, args) => {
    assertBatchSize(args.rows, "verification");
    const campaign = await ctx.db.get(args.campaignId);
    if (!campaign) throw new Error("campaign not found");
    const run = await ctx.db.get(args.providerRunId);
    if (!run || run.campaignId !== args.campaignId || run.provider !== "apify" || run.operation !== "email_verification") throw new Error("verification requires an Apify email_verification run for this campaign");
    if (run.status !== "complete") throw new Error("verification requires a completed Apify email_verification run");
    if (run.environment !== campaign.environment) throw new Error("verification provider run environment mismatch");
    const verificationFreshnessDays = campaign.verificationFreshnessDays ?? 30;
    let leadDelta = 0;
    let deployableDelta = 0;
    let ingested = 0;
    for (const row of args.rows) {
      const candidate = await ctx.db.get(row.candidateId);
      if (!candidate || candidate.campaignId !== args.campaignId) throw new Error("candidate does not belong to campaign");
      assertTimestamp(row.verifiedAt, "verifiedAt");
      const email = normalizedEmail(row.email);
      const selectedFirstName = row.firstName ?? candidate.firstName;
      const firstNameTrusted = row.firstName !== undefined
        ? row.firstNameTrusted === true
        : candidate.firstNameTrusted === true;
      if (!hasCurrentCompany(candidate.employmentValidationStatus)) throw new Error("verification requires a current company");
      if (candidate.currentCompanyRequalificationRequired !== false) throw new Error("verification blocked by current-company requalification");
      const approvedCompanyDomains = candidate.approvedCompanyDomains ?? [];
      const emailDomain = email.split("@")[1];
      if (!approvedCompanyDomains.some((entry) => entry.domain === emailDomain)) throw new Error("verification email domain is not approved for current company");
      const verificationExpiresAt = row.verifiedAt + verificationFreshnessDays * 24 * 60 * 60 * 1000;
      if (!Number.isSafeInteger(verificationExpiresAt)) throw new Error("verification expiration exceeds safe timestamp range");
      const providerStatusRaw = normalizedText(row.providerStatusRaw, "providerStatusRaw", 200);
      const evidenceJson = optionalText(row.evidenceJson, "evidenceJson", 4000);
      const candidateMapping = await ctx.db.query("leadProvenance").withIndex("by_candidate", (q) => q.eq("candidateId", candidate._id)).unique();
      const emailLead = await ctx.db.query("leads").withIndex("by_campaign_normalized_email", (q) => q.eq("campaignId", args.campaignId).eq("normalizedEmail", email)).unique();
      let lead = emailLead;
      let recoveryCandidate = false;
      if (candidateMapping) {
        if (candidateMapping.campaignId !== args.campaignId) throw new Error("provenance campaign mismatch");
        const mappedLead = await ctx.db.get(candidateMapping.leadId);
        if (!mappedLead || mappedLead.campaignId !== args.campaignId) throw new Error("mapped lead does not belong to campaign");
        recoveryCandidate = mappedLead.normalizedEmail !== email;
        if (recoveryCandidate) {
          if (mappedLead.verificationStatus !== "invalid" || mappedLead.invalidEmailRecoveryRequired !== true ||
            mappedLead.invalidEmailRecoveryUsed !== true || mappedLead.invalidEmailRecoveryEmail !== mappedLead.normalizedEmail ||
            mappedLead.invalidEmailRecoveryProviderRunId === undefined || mappedLead.invalidEmailRecoveryRequestId === undefined) {
            throw new Error("candidate email change requires a claimed invalid-email recovery");
          }
          const recoveryRun = await ctx.db.get(mappedLead.invalidEmailRecoveryProviderRunId);
          if (!recoveryRun || recoveryRun.campaignId !== args.campaignId ||
            recoveryRun.requestId !== mappedLead.invalidEmailRecoveryRequestId ||
            recoveryRun.provider !== "apify" || recoveryRun.operation !== "fallback_work_email_enrichment" ||
            recoveryRun.environment !== campaign.environment || recoveryRun.status !== "complete") {
            throw new Error("candidate email change requires the completed durable recovery request");
          }
        }
        if (emailLead && emailLead._id !== mappedLead._id) throw new Error("canonical email collision");
        lead = mappedLead;
      }
      const existingByCandidateRun = await ctx.db.query("verifications").withIndex("by_candidate_provider_run", (q) => q.eq("candidateId", candidate._id).eq("providerRunId", run._id)).unique();
      if (existingByCandidateRun && lead && existingByCandidateRun.leadId !== lead._id) throw new Error("candidate verification run collision");
      const suppressions = mergeSuppressions((lead?.suppressions ?? []) as SuppressionEntry[], candidate.suppressions as SuppressionEntry[]);
      const beforeDeployable = lead?.dataDeployable === true && isOperationallyDeployable(lead);
      const stale = lead !== null && row.verifiedAt < lead.verifiedAt;
      const conflictingSameTimestamp = lead !== null && !recoveryCandidate && row.verifiedAt === lead.verifiedAt && row.classification !== lead.verificationStatus;
      if (conflictingSameTimestamp) throw new Error("conflicting verification at identical timestamp");
      const now = Date.now();
      if (!lead) {
        const recoveryRequired = row.classification === "invalid";
        const routing = recoveryRequired ? "needs_email_enrichment" as const : "qualified_non_deployable" as const;
        const leadId = await ctx.db.insert("leads", {
          ...withoutUndefined({
            campaignId: args.campaignId,
            normalizedEmail: email,
            firstName: optionalText(selectedFirstName, "firstName", 200),
            firstNameTrusted,
            lastName: optionalText(row.lastName ?? candidate.lastName, "lastName", 200),
            jobTitle: optionalText(candidate.currentJobTitle ?? row.jobTitle ?? candidate.jobTitle, "jobTitle", 300),
            companyName: optionalText(candidate.currentCompanyName ?? row.companyName ?? candidate.companyName, "companyName", 300),
            normalizedCompanyName: optionalText(row.normalizedCompanyName ?? candidate.normalizedCompanyName, "normalizedCompanyName", 300),
            companyDomain: optionalText(candidate.currentCompanyDomain ?? row.companyDomain ?? candidate.companyDomain, "companyDomain", 253)?.toLowerCase(),
            linkedinUrl: optionalText(row.linkedinUrl ?? candidate.linkedinUrl, "linkedinUrl", 2048),
            city: optionalText(row.city ?? candidate.city, "city", 200), region: optionalText(row.region ?? candidate.region, "region", 200),
            country: optionalText(row.country ?? candidate.country, "country", 100),
            companyEmployeeCountRaw: candidate.companyEmployeeCountRaw,
            companyEmployeeCountMin: candidate.companyEmployeeCountMin,
            companyEmployeeCountMax: candidate.companyEmployeeCountMax,
            companyRevenueRaw: candidate.companyRevenueRaw,
            companyRevenueUsdMin: candidate.companyRevenueUsdMin,
            companyRevenueUsdMax: candidate.companyRevenueUsdMax,
            naicsCode: candidate.naicsCode, samUei: candidate.samUei,
            defenseExposureEvidence: candidate.defenseExposureEvidence,
            defenseExposureSourceUrl: candidate.defenseExposureSourceUrl,
            cuiStatus: candidate.cuiStatus, cuiEvidence: candidate.cuiEvidence, cuiSourceUrl: candidate.cuiSourceUrl,
            intentSignals: candidate.intentSignals, evidenceObservedAt: candidate.evidenceObservedAt,
            qualificationStatus: candidate.qualificationStatus,
            qualificationReason: candidate.qualificationReason,
          }),
          campaignId: args.campaignId,
          normalizedEmail: email,
          qualificationStatus: candidate.qualificationStatus,
          verificationStatus: row.classification,
          verifiedAt: row.verifiedAt,
          verificationExpiresAt,
          employmentValidationStatus: candidate.employmentValidationStatus,
          employmentValidatedAt: candidate.employmentValidatedAt,
          currentJobTitle: candidate.currentJobTitle,
          currentCompanyName: candidate.currentCompanyName,
          currentCompanyDomain: candidate.currentCompanyDomain,
          currentCompanyLinkedinUrl: candidate.currentCompanyLinkedinUrl,
          employmentEvidenceKey: candidate.employmentEvidenceKey,
          currentCompanyRequalificationRequired: candidate.currentCompanyRequalificationRequired,
          approvedCompanyDomains,
          routingState: routing,
          routingReasonCode: recoveryRequired ? "invalid_email_recovery_required" : undefined,
          dataDeployable: false,
          invalidEmailRecoveryRequired: recoveryRequired,
          invalidEmailRecoveryUsed: false,
          invalidEmailRecoveryState: recoveryRequired ? "required" : undefined,
          invalidEmailRecoveryEmail: recoveryRequired ? email : undefined,
          suppressions,
          suppressed: suppressions.length > 0,
          createdAt: now,
          updatedAt: now,
        });
        lead = (await ctx.db.get(leadId))!;
        const dataDeployable = isOperationallyDeployable(lead);
        const routingState = dataDeployable ? "deployable" as const : routing;
        await ctx.db.patch(leadId, { dataDeployable, routingState, updatedAt: now });
        lead = { ...lead, dataDeployable, routingState };
        if (recoveryRequired) {
          await ctx.db.patch(candidate._id, { routingState: "needs_email_enrichment", routingReasonCode: "invalid_email_recovery_required" });
        }
        leadDelta += 1;
      } else if (recoveryCandidate) {
        const history = await ctx.db.query("verifications").withIndex("by_lead_verified_at", (q) => q.eq("leadId", lead!._id)).take(501);
        if (history.length > 500) throw new Error("verification history bound exceeded");
        const knownInvalidEmails = new Set(
          history.filter((record) => record.classification === "invalid" && record.email !== undefined)
            .map((record) => normalizedEmail(record.email!)),
        );
        knownInvalidEmails.add(lead.normalizedEmail);
        if (row.classification === "safe" && knownInvalidEmails.has(email)) {
          throw new Error("known-invalid recovered email cannot become canonical");
        }
        if (!stale && row.classification === "safe") {
          const patch = withoutUndefined({
            normalizedEmail: email,
            firstName: optionalText(row.firstName, "firstName", 200),
            firstNameTrusted: row.firstName === undefined ? undefined : firstNameTrusted,
            lastName: optionalText(row.lastName, "lastName", 200),
            jobTitle: optionalText(candidate.currentJobTitle ?? row.jobTitle, "jobTitle", 300),
            companyName: optionalText(candidate.currentCompanyName ?? row.companyName, "companyName", 300),
            normalizedCompanyName: optionalText(row.normalizedCompanyName, "normalizedCompanyName", 300),
            companyDomain: optionalText(candidate.currentCompanyDomain ?? row.companyDomain, "companyDomain", 253)?.toLowerCase(),
            linkedinUrl: optionalText(row.linkedinUrl, "linkedinUrl", 2048),
            city: optionalText(row.city, "city", 200), region: optionalText(row.region, "region", 200),
            country: optionalText(row.country, "country", 100),
            verificationStatus: row.classification,
            verifiedAt: row.verifiedAt,
            verificationExpiresAt,
            employmentValidationStatus: candidate.employmentValidationStatus,
            employmentValidatedAt: candidate.employmentValidatedAt,
            currentJobTitle: candidate.currentJobTitle,
            currentCompanyName: candidate.currentCompanyName,
            currentCompanyDomain: candidate.currentCompanyDomain,
            currentCompanyLinkedinUrl: candidate.currentCompanyLinkedinUrl,
            employmentEvidenceKey: candidate.employmentEvidenceKey,
            currentCompanyRequalificationRequired: candidate.currentCompanyRequalificationRequired,
            approvedCompanyDomains,
            suppressions,
            suppressed: suppressions.length > 0,
            invalidEmailRecoveryRequired: false,
            invalidEmailRecoveryState: "recovered" as const,
            updatedAt: now,
          });
          const next = { ...lead, ...patch };
          const dataDeployable = isOperationallyDeployable(next);
          const routingState = dataDeployable ? "deployable" as const : "qualified_non_deployable" as const;
          await ctx.db.patch(lead._id, { ...patch, dataDeployable, routingState, routingReasonCode: undefined });
          await ctx.db.patch(candidate._id, { email, normalizedEmail: email, routingState, routingReasonCode: undefined });
          lead = { ...next, dataDeployable, routingState, routingReasonCode: undefined };
        } else {
          const reasonCode = stale ? "stale_recovery_verification" : `recovered_email_${row.classification}`;
          await ctx.db.patch(lead._id, {
            suppressions, suppressed: suppressions.length > 0, dataDeployable: false,
            invalidEmailRecoveryRequired: false,
            invalidEmailRecoveryState: "exhausted",
            routingState: suppressions.length > 0 ? "suppressed" : "manual_review",
            routingReasonCode: reasonCode, updatedAt: now,
          });
          await ctx.db.patch(candidate._id, {
            routingState: suppressions.length > 0 ? "suppressed" : "manual_review",
            routingReasonCode: reasonCode,
          });
          lead = {
            ...lead, suppressions, suppressed: suppressions.length > 0, dataDeployable: false,
            routingState: suppressions.length > 0 ? "suppressed" as const : "manual_review" as const,
            routingReasonCode: reasonCode, updatedAt: now,
          };
        }
      } else if (!stale) {
        const recoveryRequired = row.classification === "invalid";
        const recoveryExhausted = recoveryRequired && lead.invalidEmailRecoveryUsed === true;
        const patch = withoutUndefined({
          firstName: optionalText(row.firstName, "firstName", 200),
          firstNameTrusted: row.firstName === undefined ? undefined : firstNameTrusted,
          lastName: optionalText(row.lastName, "lastName", 200),
          jobTitle: optionalText(candidate.currentJobTitle ?? row.jobTitle, "jobTitle", 300),
          companyName: optionalText(candidate.currentCompanyName ?? row.companyName, "companyName", 300),
          normalizedCompanyName: optionalText(row.normalizedCompanyName, "normalizedCompanyName", 300),
          companyDomain: optionalText(candidate.currentCompanyDomain ?? row.companyDomain, "companyDomain", 253)?.toLowerCase(),
          linkedinUrl: optionalText(row.linkedinUrl, "linkedinUrl", 2048),
          city: optionalText(row.city, "city", 200), region: optionalText(row.region, "region", 200),
          country: optionalText(row.country, "country", 100),
          verificationStatus: row.classification,
          verifiedAt: row.verifiedAt,
          verificationExpiresAt,
          employmentValidationStatus: candidate.employmentValidationStatus,
          employmentValidatedAt: candidate.employmentValidatedAt,
          currentJobTitle: candidate.currentJobTitle,
          currentCompanyName: candidate.currentCompanyName,
          currentCompanyDomain: candidate.currentCompanyDomain,
          currentCompanyLinkedinUrl: candidate.currentCompanyLinkedinUrl,
          employmentEvidenceKey: candidate.employmentEvidenceKey,
          currentCompanyRequalificationRequired: candidate.currentCompanyRequalificationRequired,
          approvedCompanyDomains,
          suppressions,
          suppressed: suppressions.length > 0,
          invalidEmailRecoveryRequired: recoveryRequired,
          invalidEmailRecoveryState: recoveryRequired
            ? recoveryExhausted ? "exhausted" : "required"
            : lead.invalidEmailRecoveryState,
          invalidEmailRecoveryEmail: recoveryRequired ? email : lead.invalidEmailRecoveryEmail,
          updatedAt: now,
        });
        const next = { ...lead, ...patch };
        const dataDeployable = isOperationallyDeployable(next);
        const routingState = dataDeployable ? "deployable" as const : recoveryRequired
          ? recoveryExhausted ? "manual_review" as const : "needs_email_enrichment" as const
          : "qualified_non_deployable" as const;
        const routingReasonCode = recoveryRequired
          ? recoveryExhausted ? "invalid_email_recovery_exhausted" : "invalid_email_recovery_required"
          : undefined;
        await ctx.db.patch(lead._id, { ...patch, dataDeployable, routingState, routingReasonCode });
        if (recoveryRequired) await ctx.db.patch(candidate._id, { routingState, routingReasonCode });
        lead = { ...next, dataDeployable, routingState, routingReasonCode };
      } else if (
        suppressions.length !== lead.suppressions.length ||
        suppressions.some((entry, index) =>
          entry.reason !== lead!.suppressions[index]?.reason ||
          entry.source !== lead!.suppressions[index]?.source ||
          entry.sourceKey !== lead!.suppressions[index]?.sourceKey ||
          entry.createdAt !== lead!.suppressions[index]?.createdAt)
      ) {
        // A stale verification result cannot roll verification state backward,
        // but newly observed suppression evidence must take effect immediately.
        await ctx.db.patch(lead._id, {
          suppressions,
          suppressed: suppressions.length > 0,
          dataDeployable: false,
          routingState: "suppressed",
          updatedAt: now,
        });
        lead = { ...lead, suppressions, suppressed: suppressions.length > 0, dataDeployable: false, routingState: "suppressed" as const, updatedAt: now };
      }
      if (!lead) throw new Error("verification ingestion failed to resolve a lead");
      if (!candidateMapping) {
        await ctx.db.insert("leadProvenance", {
          campaignId: args.campaignId, leadId: lead._id, candidateId: candidate._id,
          source: candidate.source, sourceId: candidate.sourceId, createdAt: now,
        });
      }
      const existingVerification = existingByCandidateRun;
      if (existingVerification) {
        if (existingVerification.candidateId !== candidate._id || existingVerification.providerRunId !== run._id) throw new Error("verification run collision");
        if (existingVerification.email !== undefined && existingVerification.email !== email) throw new Error("verification run email collision");
        if (row.verifiedAt >= existingVerification.verifiedAt) {
          await ctx.db.patch(existingVerification._id, {
            email, providerStatusRaw, evidenceJson, classification: row.classification, verifiedAt: row.verifiedAt, updatedAt: now,
          });
        }
      } else {
        await ctx.db.insert("verifications", {
          campaignId: args.campaignId, leadId: lead._id, candidateId: candidate._id,
          providerRunId: run._id, provider: "apify", email, providerStatusRaw, evidenceJson,
          classification: row.classification, verifiedAt: row.verifiedAt, createdAt: now, updatedAt: now,
        });
      }
      const afterDeployable = lead.dataDeployable === true && isOperationallyDeployable(lead);
      deployableDelta += Number(afterDeployable) - Number(beforeDeployable);
      ingested += 1;
    }
    await adjustCampaignStats(ctx, args.campaignId, { leadCount: leadDelta, deployableLeadCount: deployableDelta });
    await insertAuditEvent(ctx, { campaignId: args.campaignId, providerRunId: args.providerRunId, eventType: "verification_ingested", source: "apify", count: ingested });
    return { ingested, leadsInserted: leadDelta };
  },
});

export const expireStaleBatch = internalMutation({
  args: { campaignId: v.id("campaigns"), now: v.number(), limit: v.number() },
  handler: async (ctx, args) => {
    const campaign = await ctx.db.get(args.campaignId);
    if (!campaign) throw new Error("campaign not found");
    assertTimestamp(args.now, "now");
    assertPositiveInteger(args.limit, "limit");
    if (args.limit > 100) throw new Error("limit cannot exceed 100");
    const stale = await ctx.db.query("leads")
      .withIndex("by_campaign_data_deployable_expires_at", (q) =>
        q.eq("campaignId", args.campaignId).eq("dataDeployable", true).lte("verificationExpiresAt", args.now))
      .take(args.limit);
    for (const lead of stale) {
      await ctx.db.patch(lead._id, {
        dataDeployable: false,
        routingState: "email_verification_pending",
        routingReasonCode: "verification_expired",
        updatedAt: Date.now(),
      });
    }
    await adjustCampaignStats(ctx, args.campaignId, { deployableLeadCount: -stale.length });
    return { expired: stale.length, moreMayRemain: stale.length === args.limit };
  },
});
