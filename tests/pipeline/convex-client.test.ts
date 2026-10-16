import { describe, expect, it } from "vitest";
import { sourceKeysFromPriorReceipts } from "../../pipeline/src/convex-client";

describe("Convex sourcing candidate receipts", () => {
  it("resumes candidates from the same receipt and blocks candidates from prior batches", () => {
    const blocked = sourceKeysFromPriorReceipts([
      { sourceKey: "same", apifyRunId: "run-2", apifyDatasetId: "dataset-2" },
      { sourceKey: "old-run", apifyRunId: "run-1", apifyDatasetId: "dataset-2" },
      { sourceKey: "old-dataset", apifyRunId: "run-2", apifyDatasetId: "dataset-1" },
    ], { externalRunId: "run-2", datasetId: "dataset-2" });

    expect([...blocked].sort()).toEqual(["old-dataset", "old-run"]);
  });
});
