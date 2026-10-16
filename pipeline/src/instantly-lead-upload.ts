import { createHash } from "node:crypto";
import {
  buildCreateInstantlyLeadPayload,
  InstantlyLeadApiError,
  type CreateInstantlyLeadInput,
  type CreateInstantlyLeadPayload,
  type InstantlyLeadIdentity,
  type InstantlyLeadLookupResult,
} from "./providers/instantly";
import {
  materializeLeadCopy,
  type LeadVariableContract,
  type PersonalizationInput,
} from "./lead-copy-materialization";

export type LeadUploadReviewReason =
  | "eligibility_changed_before_attempt"
  | "provider_outcome_ambiguous"
  | "provider_rejected"
  | "remote_identity_mismatch"
  | "duplicate_conflict"
  | "malformed_provider_response"
  | "manual_review_required";

export type LeadUploadState = "not_prepared" | "prepared" | "attempted" | "uploaded" | "needs_review";

export type LeadUploadCandidate = {
  campaignId: string;
  campaignSlug: string;
  instantlyCampaignName: string;
  instantlyCampaignId: string;
  lead: {
    leadId: string;
    normalizedEmail: string;
    firstName: string | null;
    firstNameTrusted: boolean;
    lastName: string | null;
    currentCompanyName: string | null;
    currentJobTitle: string | null;
    qualificationStatus: string;
    personalizationLine: string | null;
    personalizationBasis: "category" | "prospect_specific" | "combined" | null;
    personalizationProvenanceKey: string | null;
    personalizationSourceUrl: string | null;
    personalizationSourcedAt: number | null;
  };
  eligibility: { eligible: true; reason: null } | { eligible: false; reason: string };
  upload: {
    state: LeadUploadState;
    requestId: string | null;
    requestSha256: string | null;
    campaignId: string | null;
    instantlyLeadId: string | null;
    preparedAt: number | null;
    attemptedAt: number | null;
    uploadedAt: number | null;
    errorCode: string | null;
  };
};

export type PreparedLeadUpload =
  | { status: "prepared"; reused: boolean; requestId: string }
  | { status: "uploaded"; reused: true; requestId: string; instantlyLeadId: string; instantlyUploadedAt: number };

export interface LeadUploadStateClient {
  getLeadUploadCandidate(leadId: string): Promise<LeadUploadCandidate>;
  prepareLeadUpload(input: { leadId: string; requestSha256: string }): Promise<PreparedLeadUpload>;
  markLeadUploadAttempted(input: {
    leadId: string; requestId: string; requestSha256: string;
  }): Promise<{ attempted: true; status: "attempted"; attemptedAt: number } | {
    attempted: false; status: "needs_review"; reason: "eligibility_changed_before_attempt";
  }>;
  completeLeadUpload(input: LeadUploadReceiptInput): Promise<LeadUploadReceipt>;
  recoverLeadUpload(input: LeadUploadReceiptInput): Promise<LeadUploadReceipt>;
  markLeadUploadNeedsReview(input: {
    leadId: string; requestId: string; requestSha256: string; reasonCode: LeadUploadReviewReason;
  }): Promise<{ status: "needs_review"; reused: boolean }>;
}

export type LeadUploadReceiptInput = {
  leadId: string;
  requestId: string;
  requestSha256: string;
  instantlyLeadId: string;
  remoteCampaignId: string;
  remoteEmail: string;
};

export type LeadUploadReceipt = {
  status: "uploaded";
  reused: boolean;
  instantlyLeadId: string;
  instantlyUploadedAt: number;
};

export interface InstantlyOneLeadClient {
  lookupLeadsByEmail(input: { email: string; limit: number }): Promise<InstantlyLeadLookupResult>;
  getCampaign(id: string): Promise<{ id: string; name: string; status: { code: number } }>;
  createOneLead(input: CreateInstantlyLeadInput): Promise<InstantlyLeadIdentity>;
}

export type OneLeadUploadResult =
  | { status: "uploaded"; source: "created" | "duplicate_recovery"; instantlyLeadId: string; requestSha256: string }
  | { status: "already_uploaded"; instantlyLeadId: string; uploadedAt: number }
  | { status: "needs_review"; reason: string };

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => [key, stable(child)]));
}

export function instantlyLeadPayloadSha256(payload: CreateInstantlyLeadPayload): string {
  return createHash("sha256").update(JSON.stringify(stable(payload))).digest("hex");
}

function personalization(candidate: LeadUploadCandidate): PersonalizationInput | undefined {
  if (candidate.lead.personalizationLine === null) return undefined;
  return {
    status: "approved",
    line: candidate.lead.personalizationLine,
    basis: candidate.lead.personalizationBasis ?? undefined,
    provenanceKey: candidate.lead.personalizationProvenanceKey ?? undefined,
    sourceUrl: candidate.lead.personalizationSourceUrl ?? undefined,
    sourcedAt: candidate.lead.personalizationSourcedAt ?? undefined,
  };
}

export function materializeInstantlyLeadInput(
  candidate: LeadUploadCandidate,
  contract: LeadVariableContract,
): CreateInstantlyLeadInput {
  if (!candidate.lead.currentCompanyName?.trim()) throw new Error("lead upload company is missing");
  const copy = materializeLeadCopy({
    dataDeployable: candidate.eligibility.eligible,
    qualificationStatus: candidate.lead.qualificationStatus,
    firstName: candidate.lead.firstName ?? undefined,
    firstNameTrusted: candidate.lead.firstNameTrusted,
    personalization: personalization(candidate),
  }, contract);
  return {
    campaignId: candidate.instantlyCampaignId,
    email: candidate.lead.normalizedEmail,
    firstName: candidate.lead.firstName ?? undefined,
    firstNameTrusted: candidate.lead.firstNameTrusted,
    lastName: candidate.lead.lastName ?? undefined,
    companyName: candidate.lead.currentCompanyName,
    jobTitle: candidate.lead.currentJobTitle ?? undefined,
    personalization: copy.variables.personalization,
    customVariables: {
      greeting: copy.variables.greeting,
      personalizationBasis: copy.variables.personalizationBasis,
    },
  };
}

function completeResult(
  receipt: LeadUploadReceipt,
  source: "created" | "duplicate_recovery",
  requestSha256: string,
): OneLeadUploadResult {
  return { status: "uploaded", source, instantlyLeadId: receipt.instantlyLeadId, requestSha256 };
}

function existingIdentity(candidate: LeadUploadCandidate): {
  requestId: string; requestSha256: string;
} | undefined {
  if (!candidate.upload.requestId || !candidate.upload.requestSha256) return undefined;
  return { requestId: candidate.upload.requestId, requestSha256: candidate.upload.requestSha256 };
}

async function markReview(
  state: LeadUploadStateClient,
  leadId: string,
  identity: { requestId: string; requestSha256: string },
  reasonCode: LeadUploadReviewReason,
  reason: string,
): Promise<OneLeadUploadResult> {
  await state.markLeadUploadNeedsReview({ leadId, ...identity, reasonCode });
  return { status: "needs_review", reason };
}

function providerReview(error: unknown): { reasonCode: LeadUploadReviewReason; reason: string } {
  if (!(error instanceof InstantlyLeadApiError)) {
    return { reasonCode: "manual_review_required", reason: "instantly_read_failed" };
  }
  if (error.category === "known_provider_rejection") {
    return { reasonCode: "provider_rejected", reason: "provider_rejected" };
  }
  if (error.category === "malformed_response") {
    return { reasonCode: "malformed_provider_response", reason: "malformed_provider_response" };
  }
  return { reasonCode: "provider_outcome_ambiguous", reason: "provider_outcome_ambiguous" };
}

export async function uploadOneLead(args: {
  leadId: string;
  state: LeadUploadStateClient;
  instantly: InstantlyOneLeadClient;
  variableContract: LeadVariableContract;
}): Promise<OneLeadUploadResult> {
  const candidate = await args.state.getLeadUploadCandidate(args.leadId);
  if (candidate.lead.leadId !== args.leadId) return { status: "needs_review", reason: "lead_identity_mismatch" };
  if (candidate.upload.state === "uploaded") {
    if (!candidate.upload.instantlyLeadId || !candidate.upload.uploadedAt) {
      return { status: "needs_review", reason: "stored_receipt_incomplete" };
    }
    return {
      status: "already_uploaded",
      instantlyLeadId: candidate.upload.instantlyLeadId,
      uploadedAt: candidate.upload.uploadedAt,
    };
  }
  if (candidate.upload.state === "needs_review") {
    return { status: "needs_review", reason: candidate.upload.errorCode ?? "manual_review_required" };
  }
  if (candidate.upload.state === "not_prepared" && !candidate.eligibility.eligible) {
    return { status: "needs_review", reason: "lead_not_eligible" };
  }
  if ((candidate.upload.state === "prepared" || candidate.upload.state === "attempted")
    && !candidate.eligibility.eligible) {
    const identity = existingIdentity(candidate);
    if (!identity) return { status: "needs_review", reason: "prepared_identity_missing" };
    return await markReview(args.state, args.leadId, identity, "eligibility_changed_before_attempt",
      "lead_not_eligible_after_preparation");
  }

  let input: CreateInstantlyLeadInput;
  let payload: CreateInstantlyLeadPayload;
  try {
    input = materializeInstantlyLeadInput(candidate, args.variableContract);
    payload = buildCreateInstantlyLeadPayload(input);
  } catch {
    return { status: "needs_review", reason: "lead_payload_invalid" };
  }
  const requestSha256 = instantlyLeadPayloadSha256(payload);
  let identity = existingIdentity(candidate);

  if (candidate.upload.state === "attempted") {
    if (!identity || identity.requestSha256 !== requestSha256 ||
      candidate.upload.campaignId !== candidate.instantlyCampaignId) {
      if (identity) {
        return await markReview(args.state, args.leadId, identity, "manual_review_required", "attempted_identity_mismatch");
      }
      return { status: "needs_review", reason: "attempted_identity_incomplete" };
    }
  } else {
    try {
      const prepared = await args.state.prepareLeadUpload({ leadId: args.leadId, requestSha256 });
      if (prepared.status === "uploaded") {
        return {
          status: "already_uploaded",
          instantlyLeadId: prepared.instantlyLeadId,
          uploadedAt: prepared.instantlyUploadedAt,
        };
      }
      identity = { requestId: prepared.requestId, requestSha256 };
    } catch {
      const stored = existingIdentity(candidate);
      if (stored && candidate.upload.state === "prepared") {
        return await markReview(args.state, args.leadId, stored, "manual_review_required", "payload_identity_changed");
      }
      return { status: "needs_review", reason: "prepare_failed" };
    }
  }
  if (!identity) return { status: "needs_review", reason: "prepared_identity_missing" };

  let matches: InstantlyLeadLookupResult;
  try {
    matches = await args.instantly.lookupLeadsByEmail({ email: payload.email, limit: 100 });
  } catch (error) {
    const review = providerReview(error);
    return await markReview(args.state, args.leadId, identity, review.reasonCode, review.reason);
  }
  if (matches.truncated) {
    return await markReview(args.state, args.leadId, identity, "duplicate_conflict", "duplicate_lookup_truncated");
  }
  if (matches.items.length === 1 && matches.items[0].campaignId === payload.campaign) {
    const match = matches.items[0];
    const receipt = await args.state.recoverLeadUpload({
      leadId: args.leadId,
      ...identity,
      instantlyLeadId: match.id,
      remoteCampaignId: payload.campaign,
      remoteEmail: payload.email,
    });
    return completeResult(receipt, "duplicate_recovery", requestSha256);
  }
  if (matches.items.length > 0) {
    return await markReview(args.state, args.leadId, identity, "duplicate_conflict",
      matches.items.length === 1 ? "duplicate_in_other_campaign" : "multiple_duplicate_matches");
  }
  if (candidate.upload.state === "attempted") {
    return await markReview(args.state, args.leadId, identity, "provider_outcome_ambiguous", "attempted_receipt_not_recoverable");
  }

  let remoteCampaign: { id: string; name: string; status: { code: number } };
  try {
    remoteCampaign = await args.instantly.getCampaign(payload.campaign);
  } catch {
    return await markReview(args.state, args.leadId, identity, "manual_review_required", "campaign_read_failed");
  }
  if (remoteCampaign.id !== payload.campaign || remoteCampaign.name !== candidate.instantlyCampaignName) {
    return await markReview(args.state, args.leadId, identity, "remote_identity_mismatch", "campaign_identity_mismatch");
  }
  if (remoteCampaign.status.code !== 2) {
    return await markReview(args.state, args.leadId, identity, "manual_review_required", "campaign_not_paused");
  }

  const attempted = await args.state.markLeadUploadAttempted({ leadId: args.leadId, ...identity });
  if (!attempted.attempted) return { status: "needs_review", reason: attempted.reason };

  let created: InstantlyLeadIdentity;
  try {
    created = await args.instantly.createOneLead(input);
  } catch (error) {
    const review = providerReview(error);
    return await markReview(args.state, args.leadId, identity, review.reasonCode, review.reason);
  }

  try {
    const receipt = await args.state.completeLeadUpload({
      leadId: args.leadId,
      ...identity,
      instantlyLeadId: created.id,
      remoteCampaignId: created.campaignId ?? "",
      remoteEmail: created.email,
    });
    return completeResult(receipt, "created", requestSha256);
  } catch {
    return await markReview(args.state, args.leadId, identity,
      "provider_outcome_ambiguous", "receipt_persistence_failed");
  }
}
