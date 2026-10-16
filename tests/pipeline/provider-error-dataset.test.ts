import { describe, expect, it } from "vitest";
import {
  executeBoundedApifyProvider,
  isProviderErrorDataset,
} from "../../pipeline/src/bounded-sourcing-provider";
import type {
  ApifyBatchClient,
  PrepareProviderRunInput,
  ProviderRunSnapshot,
  ProviderRunStateClient,
} from "../../pipeline/src/providers/apify";
import { validateSourcingEnvelope } from "../../pipeline/src/sourcing-envelope";

/**
 * What a provider says it did, and what it actually returned.
 *
 * Both halves of this came from one live run. It succeeded, charged $0.02, reported no output
 * count, and wrote a single error object into its dataset explaining that the Actor refuses
 * API-initiated runs on a free plan. Two things went wrong with how we recorded that: the known
 * $0.02 was discarded and the full $0.50 ceiling charged instead, and an error object was on its
 * way into normalization as though it were a candidate.
 */

const PROVIDER = validateSourcingEnvelope({
  schema_version: 1,
  mode: "bounded_campaign_sourcing",
  campaign_slug: "synthetic-error-dataset",
  environment: "development",
  search_description: "US software companies, head of sales",
  limits: { max_total_candidates: 3, max_total_leads: 3, max_total_usd: 0.5, max_provider_dispatches: 4 },
  fallbacks_allowed: false,
  safety: { lead_upload_authorized: false, campaign_activation_authorized: false, sending_authorized: false },
  stages: {
    source_leads: {
      record_limit: 3,
      preferred: {
        provider_key: "code_crafter", display_name: "Lead Finder",
        actor_id: "code_crafter/leads-finder", build_id: "0FRSVh6S4FR2DmRcR",
        max_records_per_call: 3, cost_ceiling_usd_per_call: 0.5,
      },
    },
  },
}).stages.source_leads!.preferred;

type Recorded = {
  status: string;
  errorCode: string | null;
  actualCount: number | null;
  actualCostMicroUsd: number | null;
};

function store() {
  const rows = new Map<string, ProviderRunSnapshot>();
  const recorded: Recorded[] = [];
  const find = (id: string) => {
    for (const row of rows.values()) if (row.providerRunId === id) return row;
    throw new Error("unknown provider run");
  };
  const state: ProviderRunStateClient & { recorded: Recorded[] } = {
    recorded,
    async prepareProviderRequest(input: PrepareProviderRunInput) {
      const existing = rows.get(input.requestId);
      if (existing) return { ...existing, reused: true };
      const snapshot: ProviderRunSnapshot = {
        providerRunId: "pr-1", provider: "apify", operation: input.operation,
        requestId: input.requestId, requestSha256: input.requestSha256,
        actorId: input.actorId, buildId: input.buildId, status: "prepared",
        externalRunId: null, datasetId: null, recordCap: input.recordCap,
        costCapMicroUsd: input.costCapMicroUsd, requestedCount: input.requestedCount,
        estimatedCostMicroUsd: input.estimatedCostMicroUsd, actualCount: null,
        actualCostMicroUsd: null, providerStatusRaw: null, capBreached: false, errorCode: null,
      };
      rows.set(input.requestId, snapshot);
      return snapshot;
    },
    async getProviderRequest(requestId: string) { return rows.get(requestId) ?? null; },
    async markProviderRequestAttempted(id: string) { const r = find(id); r.status = "attempted"; return r; },
    async recordProviderRequestExternalRun(input) {
      const r = find(input.providerRunId);
      r.externalRunId = input.externalRunId;
      r.datasetId = input.datasetId ?? r.datasetId;
      return r;
    },
    async completeProviderRequest(input) {
      const r = find(input.providerRunId);
      const recoverableFalseError = r.status === "failed"
        && r.errorCode === "apify_provider_error_dataset"
        && r.providerStatusRaw === "SUCCEEDED";
      if ((r.status === "needs_review" && r.errorCode !== "apify_usage_ambiguous")
        || (r.status === "failed" && !recoverableFalseError)) {
        throw new Error("provider run is not recoverable");
      }
      r.status = "complete"; r.errorCode = null; r.actualCount = input.actualCount;
      r.actualCostMicroUsd = input.actualCostMicroUsd;
      recorded.push({ status: "complete", errorCode: null, actualCount: input.actualCount, actualCostMicroUsd: input.actualCostMicroUsd });
      return r;
    },
    async failProviderRequest(input) {
      const r = find(input.providerRunId);
      r.status = "failed"; r.errorCode = input.errorCode;
      r.actualCount = input.actualCount; r.actualCostMicroUsd = input.actualCostMicroUsd;
      r.providerStatusRaw = input.providerStatusRaw ?? r.providerStatusRaw;
      recorded.push({ status: "failed", errorCode: input.errorCode, actualCount: input.actualCount, actualCostMicroUsd: input.actualCostMicroUsd });
      return r;
    },
    async markProviderRequestNeedsReview(input) {
      const r = find(input.providerRunId);
      r.status = "needs_review"; r.errorCode = input.reasonCode;
      r.providerStatusRaw = input.providerStatusRaw ?? r.providerStatusRaw;
      r.actualCount = input.actualCount ?? r.actualCount;
      r.actualCostMicroUsd = input.actualCostMicroUsd ?? r.actualCostMicroUsd;
      recorded.push({
        status: "needs_review", errorCode: input.reasonCode,
        actualCount: input.actualCount ?? null,
        actualCostMicroUsd: input.actualCostMicroUsd ?? null,
      });
      return r;
    },
  };
  return state;
}

/** A provider whose run succeeds and whose dataset and reported figures a test chooses. */
function apify(options: {
  items: Array<Record<string, unknown>>;
  cost?: number | null;
  count?: number | null;
  reads?: { count: number };
  starts?: { count: number };
  billing?: boolean;
}): ApifyBatchClient {
  return {
    async startActorRun(args: { buildId: string }) {
      if (options.starts) options.starts.count += 1;
      return {
        runId: "apify-run-1", datasetId: "dataset-1", providerStatus: "RUNNING",
        buildId: args.buildId, approvedBuildId: args.buildId,
      };
    },
    async pollActorRun(runId: string) {
      return {
        runId, status: "SUCCEEDED", terminal: true, datasetId: "dataset-1",
        actualCostMicroUsd: options.cost === undefined ? 20_000 : options.cost,
        actualCount: options.count === undefined ? 0 : options.count,
        buildId: "0FRSVh6S4FR2DmRcR",
        payPerEventBilling: options.billing === false ? null : {
          primaryEventCount: 10_000, oneTimeEventsSettled: true, billedCostMicroUsd: 0,
        },
      };
    },
    assertRunBuild() {},
    async readCompletedDataset() {
      if (options.reads) options.reads.count += 1;
      return options.items;
    },
  } as unknown as ApifyBatchClient;
}

async function dispatch(
  state: ProviderRunStateClient,
  client: ApifyBatchClient,
  timing: { pollIntervalMs?: number; sleep?: (milliseconds: number) => Promise<void> } = {},
) {
  return await executeBoundedApifyProvider({
    environment: "development", campaignSlug: "synthetic-error-dataset",
    batchKey: "batch-1", stage: "source_leads", provider: PROVIDER,
    subjectKey: "batch", actorInput: { fetch_count: 3 }, requestedCount: 3,
    state, apify: client, pollSliceMs: 0, ...timing,
  });
}

/** The single error object the live run actually wrote. */
const LIVE_ERROR_DATASET = [{
  error: "Users on the free Apify plan can run the actor through the UI and not via other methods.",
}];

describe("recognising a provider error dataset", () => {
  it("recognises the shape the live run produced", () => {
    expect(isProviderErrorDataset(LIVE_ERROR_DATASET)).toBe(true);
  });

  it("recognises the common spellings of an error field", () => {
    expect(isProviderErrorDataset([{ errorMessage: "refused" }])).toBe(true);
    expect(isProviderErrorDataset([{ error_message: "refused" }])).toBe(true);
    expect(isProviderErrorDataset([{ Error: "refused" }])).toBe(true);
  });

  it("does not mistake real leads for an error", () => {
    expect(isProviderErrorDataset([
      { first_name: "Jordan", last_name: "Lee", email: "jordan@example.com" },
    ])).toBe(false);
  });

  it("does not mistake normal results carrying an empty error field for errors", () => {
    expect(isProviderErrorDataset([
      { email: "jordan@example.com", status: "risky", is_safe_to_send: false, error: null },
      { email: "casey@example.com", status: "safe", is_safe_to_send: true, error: "" },
    ])).toBe(false);
  });

  it("does not treat an empty dataset as an error", () => {
    // Nothing found is a normal answer, handled by the ordinary zero-record path.
    expect(isProviderErrorDataset([])).toBe(false);
  });

  it("only refuses when every record looks like an error", () => {
    // A mixed dataset is not confidently an error, so it is not silently discarded here.
    expect(isProviderErrorDataset([
      { error: "partial failure" },
      { first_name: "Jordan", email: "jordan@example.com" },
    ])).toBe(false);
  });
});

describe("an error dataset is a provider failure, never lead data", () => {
  it("records a provider failure and returns no items", async () => {
    const state = store();
    const result = await dispatch(state, apify({ items: LIVE_ERROR_DATASET }));
    expect(result.status).toBe("failed");
    expect(result.status === "failed" && result.reason).toBe("apify_provider_error_dataset");
    // Nothing downstream can receive an item, because none is returned at all.
    expect("items" in result).toBe(false);
  });

  it("counts the error record as zero candidates", async () => {
    const state = store();
    await dispatch(state, apify({ items: LIVE_ERROR_DATASET }));
    expect(state.recorded.at(-1)).toMatchObject({ status: "failed", actualCount: 0 });
  });

  it("keeps the cost the provider actually charged", async () => {
    // $0.02 charged against a $0.50 ceiling. The ceiling is not the answer here.
    const state = store();
    await dispatch(state, apify({ items: LIVE_ERROR_DATASET, cost: 20_000 }));
    expect(state.recorded.at(-1)).toMatchObject({ actualCostMicroUsd: 20_000 });
    expect(state.recorded.at(-1)?.actualCostMicroUsd).not.toBe(500_000);
  });

  it("does not try the provider again", async () => {
    const reads = { count: 0 };
    const starts = { count: 0 };
    const state = store();
    await dispatch(state, apify({ items: LIVE_ERROR_DATASET, reads, starts }));
    expect(reads.count).toBe(1);
    // A second entry rereads the same stored dataset for safe recovery, but never starts
    // another paid Actor run while the dataset still contains a real error.
    const again = await dispatch(state, apify({ items: LIVE_ERROR_DATASET, reads, starts }));
    expect(again.status).toBe("failed");
    expect(reads.count).toBe(2);
    expect(starts.count).toBe(1);
  });

  it("recovers a normal dataset previously misclassified because error was null", async () => {
    const state = store();
    const normal = [{ email: "jordan@example.com", status: "risky", error: null }];
    await dispatch(state, apify({ items: LIVE_ERROR_DATASET, cost: 5_900, count: 1 }));
    const recovered = await dispatch(state, apify({ items: normal, cost: 5_900, count: 1 }));
    expect(recovered).toMatchObject({
      status: "complete", reused: true, actualCount: 1, actualCostMicroUsd: 5_900,
      items: normal,
    });
  });

  it("waits for pay-per-event billing to settle before recording the cost", async () => {
    const state = store();
    const items = [
      { email: "one@example.com", status: "risky", error: null },
      { email: "two@example.com", status: "risky", error: null },
      { email: "three@example.com", status: "risky", error: null },
    ];
    let polls = 0;
    const client = {
      async startActorRun(args: { buildId: string }) {
        return {
          runId: "apify-run-1", datasetId: "dataset-1", providerStatus: "RUNNING",
          buildId: args.buildId, approvedBuildId: args.buildId,
        };
      },
      async pollActorRun(runId: string) {
        polls += 1;
        const settled = polls > 1;
        return {
          runId, status: "SUCCEEDED", terminal: true, datasetId: "dataset-1",
          actualCostMicroUsd: settled ? 5_900 : 0, actualCount: null,
          buildId: "0FRSVh6S4FR2DmRcR",
          payPerEventBilling: {
            primaryEventCount: settled ? 3 : 0,
            oneTimeEventsSettled: settled,
            billedCostMicroUsd: settled ? 5_900 : 0,
          },
        };
      },
      assertRunBuild() {},
      async readCompletedDataset() { return items; },
    } as unknown as ApifyBatchClient;

    const result = await dispatch(state, client, {
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    expect(result).toMatchObject({
      status: "complete", actualCount: 3, actualCostMicroUsd: 5_900,
    });
    expect(polls).toBe(2);
    expect(state.recorded.at(-1)).toMatchObject({
      status: "complete", actualCount: 3, actualCostMicroUsd: 5_900,
    });
  });

  it("waits when charged events are complete but Apify's dollar total still shows only the start fee", async () => {
    const state = store();
    let polls = 0;
    const client = {
      async startActorRun(args: { buildId: string }) {
        return {
          runId: "apify-run-1", datasetId: "dataset-1", providerStatus: "RUNNING",
          buildId: args.buildId, approvedBuildId: args.buildId,
        };
      },
      async pollActorRun(runId: string) {
        polls += 1;
        return {
          runId, status: "SUCCEEDED", terminal: true, datasetId: "dataset-1",
          actualCostMicroUsd: polls === 1 ? 20_000 : 26_000,
          actualCount: null, buildId: "0FRSVh6S4FR2DmRcR",
          payPerEventBilling: {
            primaryEventCount: 3, oneTimeEventsSettled: true,
            billedCostMicroUsd: 26_000,
          },
        };
      },
      assertRunBuild() {},
      async readCompletedDataset() { return Array.from({ length: 3 }, (_, i) => ({ source: i })); },
    } as unknown as ApifyBatchClient;
    const result = await dispatch(state, client, { pollIntervalMs: 1, sleep: async () => {} });
    expect(result).toMatchObject({ status: "complete", actualCostMicroUsd: 26_000 });
    expect(polls).toBe(2);
    expect(state.recorded.at(-1)).toMatchObject({ actualCostMicroUsd: 26_000 });
  });

  it("comes back for charges still arriving after a recent run, without starting another", async () => {
    const state = store();
    let settled = false;
    let starts = 0;
    const client = {
      async startActorRun(args: { buildId: string }) {
        starts += 1;
        return {
          runId: "apify-run-1", datasetId: "dataset-1", providerStatus: "RUNNING",
          buildId: args.buildId, approvedBuildId: args.buildId,
        };
      },
      async pollActorRun(runId: string) {
        return {
          runId, status: "SUCCEEDED", terminal: true, datasetId: "dataset-1",
          actualCostMicroUsd: settled ? 5_900 : 0, actualCount: null,
          buildId: "0FRSVh6S4FR2DmRcR", finishedAt: Date.now() - 20_000,
          payPerEventBilling: {
            primaryEventCount: settled ? 3 : 0, oneTimeEventsSettled: settled,
            billedCostMicroUsd: settled ? 5_900 : 0,
          },
        };
      },
      assertRunBuild() {},
      async readCompletedDataset() { return Array.from({ length: 3 }, (_, i) => ({ source: i })); },
    } as unknown as ApifyBatchClient;
    const options = { pollIntervalMs: 11_000, sleep: async () => {} };

    const late = await dispatch(state, client, options);
    expect(late).toMatchObject({ status: "in_progress" });
    expect(state.recorded).toEqual([]);
    settled = true;
    const recovered = await dispatch(state, client, options);
    expect(recovered).toMatchObject({ status: "complete", actualCostMicroUsd: 5_900 });
    expect(starts).toBe(1);
  });

  it("keeps the full call cap reserved when pay-per-event billing evidence is absent", async () => {
    const state = store();
    const result = await dispatch(state, apify({
      items: [{ email: "one@example.com", status: "risky" }], cost: 20_000, count: 1,
      billing: false,
    }), {
      pollIntervalMs: 11_000,
      sleep: async () => {},
    });
    expect(result).toMatchObject({ status: "needs_review", reason: "apify_usage_ambiguous" });
    expect(state.recorded.at(-1)).toMatchObject({ status: "needs_review", actualCostMicroUsd: null });
  });
});

describe("an ordinary dataset still works", () => {
  it("completes with the records it was given", async () => {
    const state = store();
    const result = await dispatch(state, apify({
      items: [{ first_name: "Jordan", email: "jordan@example.com" }], count: 1,
    }));
    expect(result.status).toBe("complete");
    expect(result.status === "complete" && result.items).toHaveLength(1);
    expect(state.recorded.at(-1)).toMatchObject({ status: "complete", actualCount: 1, actualCostMicroUsd: 20_000 });
  });

  it("completes with zero records when the provider simply found nobody", async () => {
    const state = store();
    const result = await dispatch(state, apify({ items: [], count: 0 }));
    expect(result.status).toBe("complete");
    expect(state.recorded.at(-1)).toMatchObject({ status: "complete", actualCount: 0 });
  });
});

describe("a half-known outcome keeps the half that is known", () => {
  it("uses the bounded dataset count when a successful run omits its output count", async () => {
    // Exactly the live case: cost stated, count absent, and the completed dataset has the answer.
    const state = store();
    const result = await dispatch(state, apify({
      items: [{ first_name: "Jordan", email: "jordan@example.com" }], cost: 20_000, count: null,
    }));
    expect(result.status).toBe("complete");
    expect(state.recorded.at(-1)).toMatchObject({
      status: "complete", actualCount: 1, actualCostMicroUsd: 20_000,
    });
  });

  it("stores a known count even when the cost is missing", async () => {
    const state = store();
    await dispatch(state, apify({ items: LIVE_ERROR_DATASET, cost: null, count: 2 }));
    expect(state.recorded.at(-1)).toMatchObject({ status: "needs_review", actualCount: 2 });
  });

  it("stores neither when the provider stated neither", async () => {
    // Genuinely unknown in both respects, so the campaign is charged its ceiling and the
    // request is held at its full size. Conservative behaviour is unchanged.
    const state = store();
    await dispatch(state, apify({ items: LIVE_ERROR_DATASET, cost: null, count: null }));
    expect(state.recorded.at(-1)).toMatchObject({
      status: "needs_review", actualCount: null, actualCostMicroUsd: null,
    });
  });

  it("never retries when cost remains ambiguous", async () => {
    const reads = { count: 0 };
    const state = store();
    await dispatch(state, apify({ items: LIVE_ERROR_DATASET, cost: null, count: 1, reads }));
    const again = await dispatch(state, apify({ items: LIVE_ERROR_DATASET, cost: null, count: 1, reads }));
    expect(again.status).toBe("needs_review");
    expect(reads.count).toBe(0);
  });

  it("resumes a stored missing-count review from the same run and dataset", async () => {
    const state = store();
    const first = await dispatch(state, apify({
      items: [{ first_name: "Jordan", email: "jordan@example.com" }], cost: null, count: 1,
    }));
    expect(first.status).toBe("needs_review");

    const client = apify({
      items: [{ first_name: "Jordan", email: "jordan@example.com" }], cost: 20_000, count: null,
    });
    let starts = 0;
    client.startActorRun = async () => {
      starts += 1;
      throw new Error("recovery must not start another paid run");
    };

    const recovered = await dispatch(state, client);
    expect(recovered.status).toBe("complete");
    expect(starts).toBe(0);
    expect(state.recorded.at(-1)).toMatchObject({ status: "complete", actualCount: 1 });
  });
});

describe("Harvest email-mode billing", () => {
  // The email-mode event is not tagged primary by Apify, so settlement must count both
  // profile and profile-with-email events instead of waiting on primaryEventCount.
  const EMAIL_FINDER = validateSourcingEnvelope({
    schema_version: 1,
    mode: "bounded_campaign_sourcing",
    campaign_slug: "synthetic-error-dataset",
    environment: "development",
    search_description: "US software companies, head of sales",
    limits: { max_total_candidates: 3, max_total_leads: 3, max_total_usd: 0.5, max_provider_dispatches: 4 },
    fallbacks_allowed: false,
    safety: { lead_upload_authorized: false, campaign_activation_authorized: false, sending_authorized: false },
    stages: {
      source_leads: {
        record_limit: 3,
        preferred: {
          provider_key: "code_crafter", display_name: "Lead Finder",
          actor_id: "code_crafter/leads-finder", build_id: "0FRSVh6S4FR2DmRcR",
          max_records_per_call: 3, cost_ceiling_usd_per_call: 0.5,
        },
      },
      email_enrichment: {
        record_limit: 3,
        preferred: {
          provider_key: "harvest_email", display_name: "Email Finder",
          actor_id: "harvestapi/linkedin-profile-scraper", build_id: "e4ZOkNXYXUbMX2OSY",
          max_records_per_call: 3, cost_ceiling_usd_per_call: 0.5,
        },
      },
    },
  }).stages.email_enrichment!.preferred;

  function finder(items: unknown[], harvestProfileEventCount: number, costMicroUsd: number) {
    return {
      async startActorRun(args: { buildId: string }) {
        return {
          runId: "apify-run-1", datasetId: "dataset-1", providerStatus: "RUNNING",
          buildId: args.buildId, approvedBuildId: args.buildId,
        };
      },
      async pollActorRun(runId: string) {
        return {
          runId, status: "SUCCEEDED", terminal: true, datasetId: "dataset-1",
          actualCostMicroUsd: costMicroUsd, actualCount: null, buildId: "e4ZOkNXYXUbMX2OSY",
          payPerEventBilling: {
            primaryEventCount: 0, harvestProfileEventCount,
            oneTimeEventsSettled: true, billedCostMicroUsd: costMicroUsd,
          },
        };
      },
      assertRunBuild() {},
      async readCompletedDataset() { return items; },
    } as unknown as ApifyBatchClient;
  }

  async function run(client: ApifyBatchClient) {
    const state = store();
    let time = 0;
    const result = await executeBoundedApifyProvider({
      environment: "development", campaignSlug: "synthetic-error-dataset",
      batchKey: "batch-1", stage: "email_enrichment", provider: EMAIL_FINDER,
      subjectKey: "batch", actorInput: {}, requestedCount: 2,
      state, apify: client, pollSliceMs: 0, pollIntervalMs: 1_000,
      now: () => time,
      sleep: async (milliseconds) => { time += milliseconds; },
    });
    return { state, result };
  }

  const noEmail = { emails: [] };
  const found = { emails: [{ email: "jordan@example.com" }] };

  it("settles two email-mode profiles even when neither yielded an address", async () => {
    const { state, result } = await run(finder([noEmail, noEmail], 2, 20_000));
    expect(result).toMatchObject({ status: "complete", actualCount: 2, actualCostMicroUsd: 20_000 });
    expect(state.recorded.at(-1)).toMatchObject({ status: "complete", actualCostMicroUsd: 20_000 });
  });

  it("waits when only one of two profile events has settled", async () => {
    const { result } = await run(finder([found, noEmail], 1, 10_000));
    expect(result).toMatchObject({ status: "needs_review", reason: "apify_usage_ambiguous" });
  });

  it("settles once every profile event is charged", async () => {
    const { result } = await run(finder([found, noEmail], 2, 20_000));
    expect(result).toMatchObject({ status: "complete", actualCount: 2, actualCostMicroUsd: 20_000 });
  });
});
