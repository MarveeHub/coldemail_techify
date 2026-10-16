import type { OneLeadUploadResult } from "./instantly-lead-upload";

/** One bounded upload slice. The caller owns the campaign lock and upload approval. */
export type BackgroundLeadUploadDependencies = {
  listEligibleLeadIds: (limit: number) => Promise<string[]>;
  uploadOneLead: (leadId: string) => Promise<OneLeadUploadResult>;
};

export type BackgroundLeadUploadResult = {
  selected: number;
  uploaded: number;
  alreadyUploaded: number;
  needsReview: number;
  /** A full slice may have more work; only an empty slice establishes no pending work. */
  mayHaveMore: boolean;
};

export async function runBackgroundLeadUploadSlice(
  limit: number,
  dependencies: BackgroundLeadUploadDependencies,
): Promise<BackgroundLeadUploadResult> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("background upload limit must be between 1 and 100");
  }
  const ids = await dependencies.listEligibleLeadIds(limit);
  if (!Array.isArray(ids) || ids.length > limit
    || ids.some((id) => typeof id !== "string" || id.trim() === "")
    || new Set(ids).size !== ids.length) {
    throw new Error("background upload list is invalid");
  }
  const result: BackgroundLeadUploadResult = {
    selected: ids.length, uploaded: 0, alreadyUploaded: 0, needsReview: 0,
    mayHaveMore: ids.length === limit,
  };
  for (const leadId of ids) {
    const outcome = await dependencies.uploadOneLead(leadId);
    if (outcome.status === "uploaded") result.uploaded += 1;
    else if (outcome.status === "already_uploaded") result.alreadyUploaded += 1;
    else if (outcome.status === "needs_review") result.needsReview += 1;
    else throw new Error("background upload outcome is invalid");
  }
  return result;
}
