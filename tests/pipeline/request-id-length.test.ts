import { describe, expect, it } from "vitest";
import { REQUEST_ID_MAX_LENGTH } from "../../convex/lib/validation";
import { deterministicBoundedRequest } from "../../pipeline/src/bounded-sourcing-provider";
import { PROVIDER_STAGES } from "../../pipeline/src/providers/registry";

// A campaign slug may be up to 100 characters, and a provider request ID repeats it inside
// its batch key. A 42-character slug once produced a 201-character job-check request that
// the database refused after the paid search had already run.
describe("provider request IDs fit the database limit", () => {
  it("fits for the longest campaign slug, every stage and the longest subject key", () => {
    const campaignSlug = "a".repeat(100);
    const batchKey = ["sourcing", "production", campaignSlug, `seg-${"f".repeat(24)}`].join(":");
    for (const stage of PROVIDER_STAGES) {
      const { requestId } = deterministicBoundedRequest({
        environment: "production", campaignSlug, batchKey, stage,
        providerKey: "harvest_email", subjectKey: `s${"x".repeat(79)}`,
        actorId: "harvestapi/linkedin-profile-scraper", buildId: "mnQFNrR3EhRO4CR0T",
        actorInput: {}, recordCap: 100, costCapMicroUsd: 500_000, requestedCount: 100,
      });
      expect(requestId.length).toBeLessThanOrEqual(REQUEST_ID_MAX_LENGTH);
    }
  });
});
