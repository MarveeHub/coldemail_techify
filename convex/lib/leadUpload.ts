import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { assertSuppressionInvariant, isOperationallyDeployable } from "../model";

type PipelineCtx = MutationCtx | QueryCtx;

export type EligibleUpload = {
  eligible: true;
  lead: Doc<"leads">;
  verification: Doc<"verifications">;
  verificationRun: Doc<"providerRuns">;
};

export type IneligibleUpload = { eligible: false; reason: string };

export async function evaluateUploadEligibility(
  ctx: PipelineCtx,
  campaign: Doc<"campaigns">,
  lead: Doc<"leads"> | null,
  now: number,
): Promise<EligibleUpload | IneligibleUpload> {
  if (!lead || lead.campaignId !== campaign._id) return { eligible: false, reason: "lead_campaign_mismatch" };
  try {
    assertSuppressionInvariant(lead.suppressed, lead.suppressions);
  } catch {
    return { eligible: false, reason: "suppression_state_invalid" };
  }
  if (lead.dataDeployable !== true || lead.routingState !== "deployable" ||
    !isOperationallyDeployable(lead, now)) {
    return { eligible: false, reason: "lead_not_operationally_deployable" };
  }
  if (lead.suppressed || lead.suppressions.length !== 0) return { eligible: false, reason: "lead_suppressed" };
  if (!lead.currentCompanyName?.trim() || !lead.currentCompanyDomain?.trim() || !lead.employmentEvidenceKey?.trim()) {
    return { eligible: false, reason: "current_employment_evidence_missing" };
  }
  const emailDomain = lead.normalizedEmail.split("@")[1];
  const approved = (lead.approvedCompanyDomains ?? []).find((entry) => entry.domain === emailDomain);
  if (!approved || !approved.evidenceKey.trim() || !Number.isSafeInteger(approved.validatedAt) || approved.validatedAt <= 0 ||
    !(lead.approvedCompanyDomains ?? []).some((entry) => entry.domain === lead.currentCompanyDomain)) {
    return { eligible: false, reason: "approved_company_domain_evidence_missing" };
  }
  const verification = await ctx.db.query("verifications")
    .withIndex("by_lead_verified_at", (q) => q.eq("leadId", lead._id))
    .order("desc")
    .first();
  if (!verification || verification.campaignId !== campaign._id || verification.email !== lead.normalizedEmail ||
    verification.classification !== "safe" || verification.verifiedAt !== lead.verifiedAt ||
    lead.verificationExpiresAt === undefined || lead.verificationExpiresAt <= now) {
    return { eligible: false, reason: "canonical_safe_verification_missing" };
  }
  const verificationRun = await ctx.db.get(verification.providerRunId);
  if (!verificationRun || verificationRun.campaignId !== campaign._id ||
    verificationRun.environment !== campaign.environment || verificationRun.provider !== "apify" ||
    verificationRun.operation !== "email_verification" || verificationRun.status !== "complete") {
    return { eligible: false, reason: "independent_verification_run_invalid" };
  }
  return { eligible: true, lead, verification, verificationRun };
}
