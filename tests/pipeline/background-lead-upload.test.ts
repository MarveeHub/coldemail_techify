import { describe, expect, it, vi } from "vitest";
import { runBackgroundLeadUploadSlice } from "../../pipeline/src/background-lead-upload";

describe("bounded background upload slice", () => {
  it("does nothing when no eligible leads remain", async () => {
    const uploadOneLead = vi.fn();
    expect(await runBackgroundLeadUploadSlice(100, {
      listEligibleLeadIds: async () => [], uploadOneLead,
    })).toEqual({ selected: 0, uploaded: 0, alreadyUploaded: 0, needsReview: 0, mayHaveMore: false });
    expect(uploadOneLead).not.toHaveBeenCalled();
  });

  it("uploads each selected lead once and leaves ambiguous outcomes for review", async () => {
    const uploadOneLead = vi.fn(async (id: string) => id === "new"
      ? { status: "uploaded" as const, source: "created" as const, instantlyLeadId: "remote", requestSha256: "sha" }
      : id === "existing"
        ? { status: "already_uploaded" as const, instantlyLeadId: "remote2", uploadedAt: 1 }
        : { status: "needs_review" as const, reason: "provider_outcome_ambiguous" });
    expect(await runBackgroundLeadUploadSlice(3, {
      listEligibleLeadIds: async () => ["new", "existing", "ambiguous"], uploadOneLead,
    })).toEqual({ selected: 3, uploaded: 1, alreadyUploaded: 1, needsReview: 1, mayHaveMore: true });
    expect(uploadOneLead.mock.calls.map(([id]) => id)).toEqual(["new", "existing", "ambiguous"]);
  });

  it("refuses an invalid limit or a duplicate selection before any upload", async () => {
    const uploadOneLead = vi.fn();
    await expect(runBackgroundLeadUploadSlice(101, {
      listEligibleLeadIds: async () => [], uploadOneLead,
    })).rejects.toThrow("limit");
    await expect(runBackgroundLeadUploadSlice(2, {
      listEligibleLeadIds: async () => ["same", "same"], uploadOneLead,
    })).rejects.toThrow("list is invalid");
    expect(uploadOneLead).not.toHaveBeenCalled();
  });
});
