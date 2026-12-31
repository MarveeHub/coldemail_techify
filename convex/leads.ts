import { internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import {
  isOperationallyDeployable,
  approvedCompanyDomain,
  employmentValidationStatus,
  mergeSuppressions,
  qualificationStatus,
  routingState,
  suppressionEntry,
  type SuppressionEntry,
} from "./model";
import { insertAuditEvent } from "./lib/audit";
import { adjustCampaignStats } from "./lib/stats";
import {
  assertBatchSize,
  assertRange,
  assertTimestamp,
  normalizedEmail,
  normalizedDomain,
  normalizedText,
  REQUEST_ID_MAX_LENGTH,
  optionalText,
  withoutUndefined,
} from "./lib/validation";

/**
 * One sourced candidate as it arrives from a provider. Exported so the service-token
 * sourcing bridge accepts exactly this shape and nothing wider.
 */
/** "https://www.linkedin.com/in/Jane-Doe/" -> "linkedin.com/in/jane-doe": one key per person across sources. */
export function linkedinProfileKey(value: string | undefined): string | undefined {
  const match = value === undefined ? null : /linkedin\.com\/in\/([^/?#\s]+)/i.exec(value);
  if (!match) return undefined;
  let slug = match[1];
  try { slug = decodeURIComponent(slug); } catch { /* keep the raw slug */ }
  return `linkedin.com/in/${slug.toLowerCase()}`;
}

export const candidateInput = v.object({
  sourceKey: v.string(), sourceId: v.string(), apifyRunId: v.string(), apifyDatasetId: v.string(),
  sourceRowJson: v.optional(v.string()),
  email: v.optional(v.string()), firstName: v.optional(v.string()), firstNameTrusted: v.optional(v.boolean()),
  lastName: v.optional(v.string()),
  jobTitle: v.optional(v.string()), companyName: v.optional(v.string()), companyDomain: v.optional(v.string()),
  linkedinUrl: v.optional(v.string()), city: v.optional(v.string()), region: v.optional(v.string()),
  country: v.optional(v.string()), companyEmployeeCountRaw: v.optional(v.string()),
  companyEmployeeCountMin: v.optional(v.number()), companyEmployeeCountMax: v.optional(v.number()),
  companyRevenueRaw: v.optional(v.string()), companyRevenueUsdMin: v.optional(v.number()),
  companyRevenueUsdMax: v.optional(v.number()), naicsCode: v.optional(v.string()), samUei: v.optional(v.string()),
  defenseExposureEvidence: v.optional(v.string()), defenseExposureSourceUrl: v.optional(v.string()),
  cuiStatus: v.optional(v.union(v.literal("confirmed"), v.literal("strong_indicator"), v.literal("unknown"), v.literal("confirmed_no"))),
  cuiEvidence: v.optional(v.string()), cuiSourceUrl: v.optional(v.string()), intentSignals: v.optional(v.string()),
  evidenceObservedAt: v.optional(v.number()), sourceArtifactRef: v.optional(v.string()),
});

export const getInvalidEmailRecoveryState = internalQuery({
  args: { campaignId: v.id("campaigns"), leadId: v.id("leads") },
  handler: async (ctx, args) => {
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
    const records = await ctx.db.query("verifications")
      .withIndex("by_lead_verified_at", (q) => q.eq("leadId", lead._id))
      .take(501);
    if (records.length > 500) throw new Error("verification history bound exceeded");
    const knownInvalidEmails = new Set<string>();
    for (const record of records) {
      if (record.classification === "invalid" && record.email !== undefined) {
        knownInvalidEmails.add(normalizedEmail(record.email));
      }
    }
    // Legacy verification rows may not identify their email. While the current
    // canonical value is invalid, retain it as an explicit exclusion without
    // modifying historical records.
    if (lead.verificationStatus === "invalid") knownInvalidEmails.add(lead.normalizedEmail);
    const providerRun = lead.invalidEmailRecoveryProviderRunId === undefined
      ? null
      : await ctx.db.get(lead.invalidEmailRecoveryProviderRunId);
    if (lead.invalidEmailRecoveryUsed === true &&
      (lead.invalidEmailRecoveryProviderRunId === undefined || lead.invalidEmailRecoveryRequestId === undefined)) {
      throw new Error("claimed invalid-email recovery is missing its request identity");
    }
    if (lead.invalidEmailRecoveryProviderRunId !== undefined && !providerRun) {
      throw new Error("stored invalid-email recovery provider run is unavailable");
    }
    if (providerRun && (providerRun.campaignId !== lead.campaignId ||
      providerRun.requestId !== lead.invalidEmailRecoveryRequestId ||
      providerRun.provider !== "apify" || providerRun.operation !== "fallback_work_email_enrichment")) {
      throw new Error("stored invalid-email recovery provider run is inconsistent");
    }
    return {
      leadId: lead._id,
      currentCanonicalEmail: lead.normalizedEmail,
      invalidEmailRecoveryRequired: lead.invalidEmailRecoveryRequired === true,
      invalidEmailRecoveryUsed: lead.invalidEmailRecoveryUsed === true,
      invalidEmailRecoveryState: lead.invalidEmailRecoveryState ?? null,
      invalidEmailRecoveryEmail: lead.invalidEmailRecoveryEmail ?? null,
      invalidEmailRecoveryProviderRunId: providerRun?._id ?? null,
      invalidEmailRecoveryRequestId: providerRun?.requestId ?? null,
      invalidEmailRecoveryProviderRunState: providerRun?.status ?? null,
      knownInvalidEmails: [...knownInvalidEmails].sort(),
    };
  },
});

export const claimInvalidEmailRecovery = internalMutation({
  args: {
    campaignId: v.id("campaigns"), leadId: v.id("leads"),
    providerRunId: v.id("providerRuns"), requestId: v.string(), operatorIdentity: v.string(),
  },
  handler: async (ctx, args) => {
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
    const run = await ctx.db.get(args.providerRunId);
    const requestId = normalizedText(args.requestId, "requestId", REQUEST_ID_MAX_LENGTH);
    if (!run || run.campaignId !== args.campaignId || run.provider !== "apify" ||
      run.operation !== "fallback_work_email_enrichment" || run.requestId !== requestId) {
      throw new Error("invalid-email recovery provider run identity mismatch");
    }
    const campaign = await ctx.db.get(args.campaignId);
    if (!campaign || run.environment !== campaign.environment) throw new Error("invalid-email recovery environment mismatch");
    if (run.status !== "prepared") throw new Error("invalid-email recovery run must be prepared before claim");
    if (lead.invalidEmailRecoveryState === "exhausted" || lead.invalidEmailRecoveryState === "recovered") {
      throw new Error("invalid-email recovery slot is already closed");
    }
    if (lead.verificationStatus !== "invalid" || lead.invalidEmailRecoveryRequired !== true ||
      lead.invalidEmailRecoveryEmail !== lead.normalizedEmail) {
      throw new Error("recovery is not required for the current invalid canonical email");
    }
    if (lead.invalidEmailRecoveryUsed === true) {
      if (lead.invalidEmailRecoveryProviderRunId !== run._id || lead.invalidEmailRecoveryRequestId !== requestId) {
        throw new Error("invalid-email recovery slot is already claimed");
      }
      return { leadId: lead._id, providerRunId: run._id, requestId, reused: true };
    }
    const operatorIdentity = normalizedText(args.operatorIdentity, "operatorIdentity", 200);
    await ctx.db.patch(lead._id, {
      invalidEmailRecoveryRequired: true, invalidEmailRecoveryUsed: true,
      invalidEmailRecoveryState: "claimed", invalidEmailRecoveryEmail: lead.normalizedEmail,
      invalidEmailRecoveryProviderRunId: run._id, invalidEmailRecoveryRequestId: requestId,
      routingState: "needs_email_enrichment", routingReasonCode: "invalid_email_recovery_claimed",
      dataDeployable: false, updatedAt: Date.now(),
    });
    await insertAuditEvent(ctx, {
      campaignId: args.campaignId, leadId: lead._id, providerRunId: run._id,
      eventType: "routing_applied", source: "convex", operatorIdentity,
      reasonCode: "invalid_email_recovery_claimed", previousState: lead.invalidEmailRecoveryState ?? "required",
      resultingState: "claimed",
    });
    return { leadId: lead._id, providerRunId: run._id, requestId, reused: false };
  },
});

export const exhaustInvalidEmailRecovery = internalMutation({
  args: {
    campaignId: v.id("campaigns"), leadId: v.id("leads"), providerRunId: v.id("providerRuns"),
    reasonCode: v.string(), operatorIdentity: v.string(),
  },
  handler: async (ctx, args) => {
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
    const run = await ctx.db.get(args.providerRunId);
    if (!run || run.campaignId !== args.campaignId || run.provider !== "apify" ||
      run.operation !== "fallback_work_email_enrichment" || run.status !== "complete") {
      throw new Error("invalid-email recovery requires a completed fallback provider run");
    }
    if (lead.invalidEmailRecoveryUsed !== true || lead.invalidEmailRecoveryProviderRunId !== run._id ||
      lead.invalidEmailRecoveryRequestId !== run.requestId || lead.invalidEmailRecoveryEmail !== lead.normalizedEmail ||
      lead.verificationStatus !== "invalid") {
      throw new Error("lead does not reference this claimed invalid-email recovery run");
    }
    const allowedReasons = new Set([
      "personal_or_free_email", "unrelated_company_domain", "known_invalid_email_returned",
      "invalid_email_recovery_exhausted", "missing_identity_matched_response",
      "duplicate_identity_matched_responses", "candidate_identity_changed_after_manifest",
      "response_person_or_domain_identity_mismatch", "missing_malformed_or_insufficient_found_confidence",
      "malformed_or_unrecognized_response", "missing_candidate_email_provenance",
      "malformed_candidate_email_provenance", "invalid_candidate_email_provenance_structure",
    ]);
    const reasonCode = normalizedText(args.reasonCode, "reasonCode", 100);
    if (!allowedReasons.has(reasonCode)) throw new Error("invalid invalid-email recovery exhaustion reason");
    if (lead.invalidEmailRecoveryState === "exhausted") {
      if (lead.routingReasonCode !== reasonCode) throw new Error("invalid-email recovery exhaustion reason conflict");
      return lead._id;
    }
    const operatorIdentity = normalizedText(args.operatorIdentity, "operatorIdentity", 200);
    const provenance = await ctx.db.query("leadProvenance")
      .withIndex("by_lead_candidate", (q) => q.eq("leadId", lead._id)).take(501);
    if (provenance.length > 500) throw new Error("lead provenance bound exceeded");
    for (const entry of provenance) {
      const candidate = await ctx.db.get(entry.candidateId);
      if (!candidate || candidate.campaignId !== args.campaignId) throw new Error("recovery candidate does not belong to campaign");
      await ctx.db.patch(candidate._id, { routingState: "manual_review", routingReasonCode: reasonCode });
    }
    await ctx.db.patch(lead._id, {
      invalidEmailRecoveryRequired: false, invalidEmailRecoveryUsed: true,
      invalidEmailRecoveryState: "exhausted", dataDeployable: false,
      routingState: "manual_review", routingReasonCode: reasonCode, updatedAt: Date.now(),
    });
    await insertAuditEvent(ctx, {
      campaignId: args.campaignId, leadId: lead._id, providerRunId: run._id,
      eventType: "routing_applied", source: "convex", operatorIdentity, reasonCode,
      previousState: lead.invalidEmailRecoveryState ?? "claimed", resultingState: "exhausted",
    });
    return lead._id;
  },
});

export const importCandidates = internalMutation({
  args: { campaignId: v.id("campaigns"), candidates: v.array(candidateInput) },
  handler: async (ctx, args) => {
    if (!await ctx.db.get(args.campaignId)) throw new Error("campaign not found");
    assertBatchSize(args.candidates, "candidate");
    let inserted = 0;
    let updated = 0;
    const now = Date.now();
    for (const item of args.candidates) {
      const sourceKey = normalizedText(item.sourceKey, "sourceKey", 500);
      const sourceId = normalizedText(item.sourceId, "sourceId", 500);
      const apifyRunId = normalizedText(item.apifyRunId, "apifyRunId", 200);
      const apifyDatasetId = normalizedText(item.apifyDatasetId, "apifyDatasetId", 200);
      const sourceArtifactRef = optionalText(item.sourceArtifactRef, "sourceArtifactRef", 1000);
      assertRange(item.companyEmployeeCountMin, item.companyEmployeeCountMax, "employee count", true);
      assertRange(item.companyRevenueUsdMin, item.companyRevenueUsdMax, "revenue", false);
      if (item.evidenceObservedAt !== undefined) assertTimestamp(item.evidenceObservedAt, "evidenceObservedAt");
      const email = item.email === undefined ? undefined : normalizedEmail(item.email);
      const refreshed = withoutUndefined({
        email, normalizedEmail: email,
        firstName: optionalText(item.firstName, "firstName", 200),
        firstNameTrusted: item.firstNameTrusted,
        lastName: optionalText(item.lastName, "lastName", 200),
        jobTitle: optionalText(item.jobTitle, "jobTitle", 300),
        companyName: optionalText(item.companyName, "companyName", 300),
        companyDomain: optionalText(item.companyDomain, "companyDomain", 253)?.toLowerCase(),
        linkedinUrl: optionalText(item.linkedinUrl, "linkedinUrl", 2048),
        normalizedLinkedin: linkedinProfileKey(item.linkedinUrl),
        sourceRowJson: optionalText(item.sourceRowJson, "sourceRowJson", 30000),
        city: optionalText(item.city, "city", 200), region: optionalText(item.region, "region", 200),
        country: optionalText(item.country, "country", 100),
        companyEmployeeCountRaw: optionalText(item.companyEmployeeCountRaw, "companyEmployeeCountRaw", 200),
        companyEmployeeCountMin: item.companyEmployeeCountMin, companyEmployeeCountMax: item.companyEmployeeCountMax,
        companyRevenueRaw: optionalText(item.companyRevenueRaw, "companyRevenueRaw", 200),
        companyRevenueUsdMin: item.companyRevenueUsdMin, companyRevenueUsdMax: item.companyRevenueUsdMax,
        naicsCode: optionalText(item.naicsCode, "naicsCode", 20), samUei: optionalText(item.samUei, "samUei", 50),
        defenseExposureEvidence: optionalText(item.defenseExposureEvidence, "defenseExposureEvidence", 2000),
        defenseExposureSourceUrl: optionalText(item.defenseExposureSourceUrl, "defenseExposureSourceUrl", 2048),
        cuiStatus: item.cuiStatus,
        cuiEvidence: optionalText(item.cuiEvidence, "cuiEvidence", 2000),
        cuiSourceUrl: optionalText(item.cuiSourceUrl, "cuiSourceUrl", 2048),
        intentSignals: optionalText(item.intentSignals, "intentSignals", 2000),
        evidenceObservedAt: item.evidenceObservedAt,
        sourceUpdatedAt: now,
      });
      const existing = await ctx.db.query("leadCandidates").withIndex("by_campaign_source_key", (q) => q.eq("campaignId", args.campaignId).eq("sourceKey", sourceKey)).unique();
      if (existing) {
        if (existing.sourceId !== sourceId) throw new Error("sourceKey collision");
        const mapping = await ctx.db.query("leadProvenance").withIndex("by_candidate", (q) => q.eq("candidateId", existing._id)).unique();
        if (mapping && email !== undefined) {
          if (mapping.campaignId !== args.campaignId) throw new Error("provenance campaign mismatch");
          const mappedLead = await ctx.db.get(mapping.leadId);
          if (!mappedLead || mappedLead.campaignId !== args.campaignId) throw new Error("mapped lead does not belong to campaign");
          if (mappedLead.normalizedEmail !== email) throw new Error("re-import cannot change the email of a mapped candidate");
        }
        // The run, dataset, source ID, and source artifact identify where this candidate
        // first entered the campaign. They are immutable provenance. Replacing them when a
        // later source run returns the same person makes that older duplicate look new on
        // the next resume and changes downstream paid-request payloads.
        await ctx.db.patch(existing._id, refreshed);
        updated += 1;
      } else {
        await ctx.db.insert("leadCandidates", {
          ...refreshed,
          campaignId: args.campaignId,
          source: sourceKey.startsWith("import:") ? "import" as const : "apify" as const,
          sourceKey,
          sourceId,
          apifyRunId,
          apifyDatasetId,
          sourceArtifactRef,
          qualificationStatus: "pending",
          employmentValidationStatus: "pending",
          currentCompanyRequalificationRequired: false,
          approvedCompanyDomains: [],
          routingState: "employment_validation_pending",
          suppressed: false,
          suppressions: [],
          importedAt: now,
          sourceUpdatedAt: now,
        });
        inserted += 1;
      }
    }
    await adjustCampaignStats(ctx, args.campaignId, { candidateCount: inserted });
    await insertAuditEvent(ctx, { campaignId: args.campaignId, eventType: "candidates_imported", source: "apify", count: args.candidates.length });
    return { inserted, updated };
  },
});

export const applyQualification = internalMutation({
  args: {
    campaignId: v.id("campaigns"),
    updates: v.array(v.object({
      candidateId: v.id("leadCandidates"), status: qualificationStatus,
      reason: v.optional(v.string()), normalizedCompanyName: v.optional(v.string()),
      codes: v.optional(v.array(v.string())),
      suppression: v.optional(v.object({
        reason: v.union(v.literal("manual"), v.literal("legal"), v.literal("policy")),
        sourceKey: v.string(), createdAt: v.number(),
      })),
    })),
  },
  handler: async (ctx, args) => {
    assertBatchSize(args.updates, "qualification");
    let deployableDelta = 0;
    for (const update of args.updates) {
      const candidate = await ctx.db.get(update.candidateId);
      if (!candidate || candidate.campaignId !== args.campaignId) throw new Error("candidate does not belong to campaign");
      if (update.status === "do_not_contact" && update.suppression === undefined && candidate.suppressions.length === 0) {
        throw new Error("do_not_contact requires suppression provenance");
      }
      if (update.status !== "do_not_contact" && update.suppression !== undefined) {
        throw new Error("qualification suppression requires do_not_contact status");
      }
      let suppressions = candidate.suppressions as SuppressionEntry[];
      if (update.suppression !== undefined) {
        assertTimestamp(update.suppression.createdAt, "suppression createdAt");
        suppressions = mergeSuppressions(suppressions, [{
          reason: update.suppression.reason,
          source: "qualification",
          sourceKey: normalizedText(update.suppression.sourceKey, "suppression sourceKey", 300),
          createdAt: update.suppression.createdAt,
        }]);
      }
      const patch = withoutUndefined({
        qualificationStatus: update.status,
        qualificationReason: optionalText(update.reason, "qualification reason", 1000),
        qualificationCodes: update.codes?.slice(0, 20).map((code) => normalizedText(code, "qualification code", 100)),
        normalizedCompanyName: optionalText(update.normalizedCompanyName, "normalizedCompanyName", 300),
        suppressions,
        suppressed: suppressions.length > 0,
      });
      await ctx.db.patch(candidate._id, patch);
      const provenance = await ctx.db.query("leadProvenance").withIndex("by_candidate", (q) => q.eq("candidateId", candidate._id)).unique();
      if (provenance) {
        if (provenance.campaignId !== args.campaignId) throw new Error("provenance campaign mismatch");
        const lead = await ctx.db.get(provenance.leadId);
        if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
        const before = lead.dataDeployable === true && isOperationallyDeployable(lead);
        const merged = mergeSuppressions(lead.suppressions as SuppressionEntry[], suppressions);
        const next = { ...lead, qualificationStatus: update.status, suppressed: merged.length > 0 };
        const dataDeployable = routeAllowsAutomaticDeployability(lead.routingState) && isOperationallyDeployable(next);
        const nextRoutingState = merged.length > 0 ? "suppressed" : dataDeployable ? "deployable" :
          update.status === "disqualified" ? "rejected" :
          lead.routingState === "deployable" ? "qualified_non_deployable" : lead.routingState;
        await ctx.db.patch(lead._id, {
          qualificationStatus: update.status,
          qualificationReason: patch.qualificationReason,
          normalizedCompanyName: patch.normalizedCompanyName,
          suppressions: merged,
          suppressed: merged.length > 0,
          dataDeployable,
          routingState: nextRoutingState,
          updatedAt: Date.now(),
        });
        deployableDelta += Number(dataDeployable) - Number(before);
      }
    }
    await adjustCampaignStats(ctx, args.campaignId, { deployableLeadCount: deployableDelta });
    await insertAuditEvent(ctx, { campaignId: args.campaignId, eventType: "qualification_applied", source: "convex", count: args.updates.length });
    return { updated: args.updates.length };
  },
});

export const applySuppression = internalMutation({
  args: {
    campaignId: v.id("campaigns"),
    rows: v.array(v.object({
      candidateId: v.optional(v.id("leadCandidates")), leadId: v.optional(v.id("leads")),
      suppression: suppressionEntry,
    })),
  },
  handler: async (ctx, args) => {
    assertBatchSize(args.rows, "suppression");
    let deployableDelta = 0;
    let added = 0;
    for (const row of args.rows) {
      if ((row.candidateId === undefined) === (row.leadId === undefined)) throw new Error("suppression requires exactly one candidateId or leadId");
      if (row.suppression.reason === "unsubscribe" || row.suppression.source === "reply") throw new Error("unsubscribe suppression must originate from reply ingestion");
      assertTimestamp(row.suppression.createdAt, "suppression createdAt");
      const entry = { ...row.suppression, sourceKey: normalizedText(row.suppression.sourceKey, "suppression sourceKey", 300) } as SuppressionEntry;
      if (row.candidateId !== undefined) {
        const candidate = await ctx.db.get(row.candidateId);
        if (!candidate || candidate.campaignId !== args.campaignId) throw new Error("candidate does not belong to campaign");
        const merged = mergeSuppressions(candidate.suppressions as SuppressionEntry[], [entry]);
        if (merged.length === candidate.suppressions.length) continue;
        await ctx.db.patch(candidate._id, { suppressions: merged, suppressed: true });
        added += 1;
        const provenance = await ctx.db.query("leadProvenance").withIndex("by_candidate", (q) => q.eq("candidateId", candidate._id)).unique();
        if (provenance) {
          const lead = await ctx.db.get(provenance.leadId);
          if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
          const before = lead.dataDeployable === true && isOperationallyDeployable(lead);
          const leadMerged = mergeSuppressions(lead.suppressions as SuppressionEntry[], [entry]);
          await ctx.db.patch(lead._id, { suppressions: leadMerged, suppressed: true, dataDeployable: false, routingState: "suppressed", updatedAt: Date.now() });
          deployableDelta -= Number(before);
        }
      } else {
        const lead = await ctx.db.get(row.leadId!);
        if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
        const merged = mergeSuppressions(lead.suppressions as SuppressionEntry[], [entry]);
        if (merged.length === lead.suppressions.length) continue;
        const before = lead.dataDeployable === true && isOperationallyDeployable(lead);
        await ctx.db.patch(lead._id, { suppressions: merged, suppressed: true, dataDeployable: false, routingState: "suppressed", updatedAt: Date.now() });
        deployableDelta -= Number(before);
        added += 1;
      }
    }
    await adjustCampaignStats(ctx, args.campaignId, { deployableLeadCount: deployableDelta });
    if (added > 0) await insertAuditEvent(ctx, { campaignId: args.campaignId, eventType: "suppression_applied", source: "convex", count: added });
    return { added };
  },
});

const domainEvidence = approvedCompanyDomain;

function normalizeApprovedDomains(values: Array<{ domain: string; evidenceKey: string; validatedAt: number }>) {
  if (values.length > 16) throw new Error("approved company domains cannot exceed 16 entries");
  const seen = new Set<string>();
  return values.map((value) => {
    const domain = normalizedDomain(value.domain);
    if (seen.has(domain)) throw new Error("duplicate approved company domain");
    seen.add(domain);
    assertTimestamp(value.validatedAt, "domain validatedAt");
    return { domain, evidenceKey: normalizedText(value.evidenceKey, "domain evidenceKey", 300), validatedAt: value.validatedAt };
  });
}

function routeAllowsAutomaticDeployability(value: string | undefined): boolean {
  return value === undefined || value === "deployable" || value === "qualified_non_deployable" || value === "email_verification_pending";
}

export const applyValidationBatch = internalMutation({
  args: {
    campaignId: v.id("campaigns"), rows: v.array(v.object({
      candidateId: v.id("leadCandidates"), employmentStatus: employmentValidationStatus,
      employmentValidatedAt: v.number(), currentCompanyRequalificationRequired: v.boolean(),
      firstNameTrusted: v.optional(v.boolean()),
      currentJobTitle: v.optional(v.string()), currentCompanyName: v.optional(v.string()),
      currentCompanyDomain: v.optional(v.string()), currentCompanyLinkedinUrl: v.optional(v.string()),
      employmentEvidenceKey: v.optional(v.string()),
      approvedCompanyDomains: v.array(domainEvidence), routingState, reasonCode: v.optional(v.string()),
    })),
  },
  handler: async (ctx, args) => {
    assertBatchSize(args.rows, "validation");
    let deployableDelta = 0;
    for (const row of args.rows) {
      const candidate = await ctx.db.get(row.candidateId);
      if (!candidate || candidate.campaignId !== args.campaignId) throw new Error("candidate does not belong to campaign");
      assertTimestamp(row.employmentValidatedAt, "employmentValidatedAt");
      const approvedCompanyDomains = normalizeApprovedDomains(row.approvedCompanyDomains);
      if (row.employmentStatus === "confirmed" && row.currentCompanyRequalificationRequired) throw new Error("confirmed employment cannot require company requalification");
      if (row.firstNameTrusted === true && row.employmentStatus !== "confirmed") {
        throw new Error("a first name requires confirmed employment before it can be trusted");
      }
      const firstNameTrusted = row.employmentStatus === "confirmed"
        && (row.firstNameTrusted ?? candidate.firstNameTrusted) === true;
      const currentCompanyDomain = row.currentCompanyDomain === undefined ? undefined : normalizedDomain(row.currentCompanyDomain);
      if (currentCompanyDomain !== undefined && !approvedCompanyDomains.some((entry) => entry.domain === currentCompanyDomain)) {
        throw new Error("validated current-company domain must be in approved domain set");
      }
      const currentJobTitle = optionalText(row.currentJobTitle, "currentJobTitle", 300);
      const currentCompanyName = optionalText(row.currentCompanyName, "currentCompanyName", 300);
      const currentCompanyLinkedinUrl = optionalText(row.currentCompanyLinkedinUrl, "currentCompanyLinkedinUrl", 2048);
      const employmentEvidenceKey = optionalText(row.employmentEvidenceKey, "employmentEvidenceKey", 300);
      if ((row.employmentStatus === "confirmed" || row.employmentStatus === "not_checked")
        && (!currentCompanyName || !currentCompanyDomain || !employmentEvidenceKey)) {
        throw new Error("confirmed employment requires current-company identity and evidence");
      }
      // Not confirmed means the job check could not tell: either there was no LinkedIn link to
      // check, or the check found the company only by name. A linked candidate needs the check.
      if (row.employmentStatus === "not_checked" && (row.currentCompanyRequalificationRequired
        || (candidate.normalizedLinkedin && (employmentEvidenceKey ?? "").startsWith("source:")))) {
        throw new Error("a candidate with a LinkedIn profile needs a job check");
      }
      const routingReasonCode = row.reasonCode === undefined ? undefined : normalizedText(row.reasonCode, "routingReasonCode", 100);
      await ctx.db.patch(candidate._id, {
        employmentValidationStatus: row.employmentStatus, employmentValidatedAt: row.employmentValidatedAt,
        firstNameTrusted,
        currentJobTitle, currentCompanyName, currentCompanyDomain, currentCompanyLinkedinUrl, employmentEvidenceKey,
        currentCompanyRequalificationRequired: row.currentCompanyRequalificationRequired,
        approvedCompanyDomains, routingState: row.routingState, routingReasonCode,
      });
      const provenance = await ctx.db.query("leadProvenance").withIndex("by_candidate", (q) => q.eq("candidateId", candidate._id)).unique();
      if (provenance) {
        const lead = await ctx.db.get(provenance.leadId);
        if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
        const before = lead.dataDeployable === true && isOperationallyDeployable(lead);
        const next = {
          ...lead, employmentValidationStatus: row.employmentStatus, firstNameTrusted,
          employmentValidatedAt: row.employmentValidatedAt,
          currentJobTitle, currentCompanyName, currentCompanyDomain, currentCompanyLinkedinUrl, employmentEvidenceKey,
          currentCompanyRequalificationRequired: row.currentCompanyRequalificationRequired,
          approvedCompanyDomains, routingState: row.routingState,
        };
        const dataDeployable = routeAllowsAutomaticDeployability(row.routingState) && isOperationallyDeployable(next);
        await ctx.db.patch(lead._id, {
          employmentValidationStatus: row.employmentStatus, employmentValidatedAt: row.employmentValidatedAt,
          firstNameTrusted,
          currentJobTitle, currentCompanyName, currentCompanyDomain, currentCompanyLinkedinUrl, employmentEvidenceKey,
          ...(row.employmentStatus === "confirmed" ? {
            jobTitle: currentJobTitle ?? lead.jobTitle,
            companyName: currentCompanyName,
            companyDomain: currentCompanyDomain,
          } : {}),
          currentCompanyRequalificationRequired: row.currentCompanyRequalificationRequired,
          approvedCompanyDomains, routingState: dataDeployable ? "deployable" : row.routingState,
          routingReasonCode, dataDeployable, updatedAt: Date.now(),
        });
        deployableDelta += Number(dataDeployable) - Number(before);
      }
    }
    await adjustCampaignStats(ctx, args.campaignId, { deployableLeadCount: deployableDelta });
    await insertAuditEvent(ctx, { campaignId: args.campaignId, eventType: "validation_applied", source: "convex", count: args.rows.length });
    return { updated: args.rows.length };
  },
});

export const applyRoutingBatch = internalMutation({
  args: {
    campaignId: v.id("campaigns"), rows: v.array(v.object({
      candidateId: v.optional(v.id("leadCandidates")), leadId: v.optional(v.id("leads")),
      routingState, reasonCode: v.string(),
    })),
  },
  handler: async (ctx, args) => {
    assertBatchSize(args.rows, "routing");
    let deployableDelta = 0;
    for (const row of args.rows) {
      if ((row.candidateId === undefined) === (row.leadId === undefined)) throw new Error("routing requires exactly one candidateId or leadId");
      const reasonCode = normalizedText(row.reasonCode, "routingReasonCode", 100);
      if (row.candidateId !== undefined) {
        const candidate = await ctx.db.get(row.candidateId);
        if (!candidate || candidate.campaignId !== args.campaignId) throw new Error("candidate does not belong to campaign");
        await ctx.db.patch(candidate._id, { routingState: row.routingState, routingReasonCode: reasonCode });
      } else {
        const lead = await ctx.db.get(row.leadId!);
        if (!lead || lead.campaignId !== args.campaignId) throw new Error("lead does not belong to campaign");
        const before = lead.dataDeployable === true && isOperationallyDeployable(lead);
        const dataDeployable = row.routingState === "deployable" ? isOperationallyDeployable(lead) : false;
        if (row.routingState === "deployable" && !dataDeployable) throw new Error("routing cannot override deployability gates");
        await ctx.db.patch(lead._id, { routingState: row.routingState, routingReasonCode: reasonCode, dataDeployable, updatedAt: Date.now() });
        deployableDelta += Number(dataDeployable) - Number(before);
      }
    }
    await adjustCampaignStats(ctx, args.campaignId, { deployableLeadCount: deployableDelta });
    await insertAuditEvent(ctx, { campaignId: args.campaignId, eventType: "routing_applied", source: "convex", count: args.rows.length });
    return { updated: args.rows.length };
  },
});
