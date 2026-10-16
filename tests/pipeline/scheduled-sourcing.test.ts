import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BACKGROUND_BATCH_PROBE_LIMIT,
  boundedBatchKey,
  resolveBackgroundBatchNumber,
} from "../../pipeline/src/bounded-sourcing-command";
import {
  runScheduledSourcingIteration,
  safeFailureCode,
  scheduledSourcingOutcome,
} from "../../pipeline/src/scheduled-sourcing";
import {
  runBoundedSourcing,
  type BoundedSourcingBatchState,
  type BoundedSourcingPersistence,
  type BoundedSourcingProcessors,
  type BatchCounters,
  type BatchStage,
  type BatchStatus,
  type BoundedSourcingResult,
  type SourcedCandidate,
} from "../../pipeline/src/bounded-sourcing-run";
import { validateSourceSearchCriteria } from "../../pipeline/src/bounded-sourcing-contracts";
import type { SourcingAllowance } from "../../pipeline/src/contracts";
import type {
  ApifyBatchClient,
  PrepareProviderRunInput,
  ProviderRunSnapshot,
  ProviderRunStateClient,
} from "../../pipeline/src/providers/apify";
import { createRunCallBudget } from "../../pipeline/src/run-budget";
import { validateSourcingEnvelope, type SourcingEnvelope } from "../../pipeline/src/sourcing-envelope";

/**
 * Background sourcing, as Railway actually runs it.
 *
 * The properties under test are the ones that cost money, leak permission, or lose work if
 * they are wrong when nobody is watching: an unapproved or exhausted envelope contacts
 * nobody, a firing that follows a killed container reattaches to the provider run that
 * container already paid for rather than starting a second one, a provider failure ends the
 * process instead of being retried, and no scheduled path reaches the sequencer at all.
 */

const PIPELINE_SOURCE = resolve(process.cwd(), "pipeline", "src");

// ---------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------

function envelopeDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    mode: "bounded_campaign_sourcing",
    campaign_slug: "synthetic-scheduled",
    environment: "development",
    search_description: "US defense manufacturers, owner or general manager",
    limits: { max_total_candidates: 500, max_total_leads: 100, max_total_usd: 20, max_provider_dispatches: 20 },
    fallbacks_allowed: false,
    safety: { lead_upload_authorized: false, campaign_activation_authorized: false, sending_authorized: false },
    stages: {
      source_leads: {
        record_limit: 200,
        preferred: {
          provider_key: "code_crafter", display_name: "Lead Finder",
          actor_id: "code_crafter/leads-finder", build_id: "0FRSVh6S4FR2DmRcR",
          max_records_per_call: 200, cost_ceiling_usd_per_call: 2,
        },
      },
      email_verification: {
        record_limit: 200,
        preferred: {
          provider_key: "million", display_name: "Email Verifier",
          actor_id: "account56/email-verifier", build_id: "65hd7pro94QewYDPa",
          max_records_per_call: 200, cost_ceiling_usd_per_call: 1,
        },
      },
    },
    ...overrides,
  };
}

function envelope(overrides: Record<string, unknown> = {}): SourcingEnvelope {
  return validateSourcingEnvelope(envelopeDocument(overrides));
}

const CRITERIA = validateSourceSearchCriteria({
  contact_job_title: ["owner", "president"],
  company_keywords: ["manufacturing"],
});

/** A durable provider-run store, standing in for Convex across simulated restarts. */
class FakeProviderStore implements ProviderRunStateClient {
  readonly rows = new Map<string, ProviderRunSnapshot>();
  /** Every Actor start this store witnessed, which is what paid work looks like. */
  readonly starts: string[] = [];
  private nextId = 1;

  async prepareProviderRequest(input: PrepareProviderRunInput): Promise<ProviderRunSnapshot> {
    const existing = this.rows.get(input.requestId);
    if (existing) return { ...existing, reused: true };
    const snapshot: ProviderRunSnapshot = {
      providerRunId: `run-${this.nextId++}`,
      provider: "apify", operation: input.operation, requestId: input.requestId,
      requestSha256: input.requestSha256, actorId: input.actorId, buildId: input.buildId,
      status: "prepared", externalRunId: null, datasetId: null,
      recordCap: input.recordCap, costCapMicroUsd: input.costCapMicroUsd,
      requestedCount: input.requestedCount, estimatedCostMicroUsd: input.estimatedCostMicroUsd,
      actualCount: null, actualCostMicroUsd: null, providerStatusRaw: null,
      capBreached: false, errorCode: null,
    };
    this.rows.set(input.requestId, snapshot);
    return snapshot;
  }

  private byRunId(providerRunId: string): ProviderRunSnapshot {
    for (const row of this.rows.values()) if (row.providerRunId === providerRunId) return row;
    throw new Error(`unknown provider run ${providerRunId}`);
  }

  async getProviderRequest(requestId: string): Promise<ProviderRunSnapshot | null> {
    return this.rows.get(requestId) ?? null;
  }

  async markProviderRequestAttempted(providerRunId: string): Promise<ProviderRunSnapshot> {
    const row = this.byRunId(providerRunId);
    row.status = "attempted";
    return row;
  }

  async recordProviderRequestExternalRun(input: {
    providerRunId: string; externalRunId: string; datasetId?: string; providerStatusRaw?: string;
  }): Promise<ProviderRunSnapshot> {
    const row = this.byRunId(input.providerRunId);
    row.externalRunId = input.externalRunId;
    row.datasetId = input.datasetId ?? row.datasetId;
    return row;
  }

  async completeProviderRequest(input: {
    providerRunId: string; externalRunId?: string; datasetId?: string;
    actualCount: number; actualCostMicroUsd: number;
  }): Promise<ProviderRunSnapshot> {
    const row = this.byRunId(input.providerRunId);
    row.status = "complete";
    row.externalRunId = input.externalRunId ?? row.externalRunId;
    row.datasetId = input.datasetId ?? row.datasetId;
    row.actualCount = input.actualCount;
    row.actualCostMicroUsd = input.actualCostMicroUsd;
    return row;
  }

  async failProviderRequest(input: {
    providerRunId: string; errorCode: string; actualCount: number; actualCostMicroUsd: number;
  }): Promise<ProviderRunSnapshot> {
    const row = this.byRunId(input.providerRunId);
    row.status = "failed";
    row.errorCode = input.errorCode;
    row.actualCount = input.actualCount;
    row.actualCostMicroUsd = input.actualCostMicroUsd;
    return row;
  }

  async markProviderRequestNeedsReview(input: {
    providerRunId: string; reasonCode: string;
  }): Promise<ProviderRunSnapshot> {
    const row = this.byRunId(input.providerRunId);
    row.status = "needs_review";
    row.errorCode = input.reasonCode;
    return row;
  }
}

/** An Actor that takes a configurable number of polls to finish. */
function fakeApify(options: {
  store: FakeProviderStore;
  pollsToFinish?: number;
  items?: Array<Record<string, unknown>>;
  status?: string;
}): ApifyBatchClient {
  let polls = 0;
  let lastApprovedBuild: string | null = null;
  const items = options.items ?? [];
  return {
    async startActorRun(args: { actorId: string; buildId: string }) {
      options.store.starts.push(args.actorId);
      lastApprovedBuild = args.buildId;
      return {
        runId: `apify-run-${options.store.starts.length}`, datasetId: "dataset-1",
        providerStatus: "RUNNING", buildId: args.buildId, approvedBuildId: args.buildId,
      };
    },
    async pollActorRun(runId: string) {
      polls += 1;
      const done = polls >= (options.pollsToFinish ?? 1);
      const status = done ? (options.status ?? "SUCCEEDED") : "RUNNING";
      return {
        runId, status, terminal: done, datasetId: "dataset-1",
        actualCostMicroUsd: done ? 10_000 : null,
        actualCount: done ? items.length : null,
        buildId: lastApprovedBuild,
        payPerEventBilling: done ? {
          primaryEventCount: 10_000, oneTimeEventsSettled: true, billedCostMicroUsd: 0,
        } : null,
      };
    },
    assertRunBuild(approved: string, reported: string | null) {
      if (reported !== null && reported !== approved) throw new Error("apify_build_identity_mismatch");
    },
    async readCompletedDataset() {
      return items;
    },
  } as unknown as ApifyBatchClient;
}

/** An Apify client that fails the test if anything at all reaches the provider. */
function forbiddenApify(): ApifyBatchClient {
  const refuse = () => { throw new Error("the scheduled run contacted a provider"); };
  return {
    startActorRun: refuse, pollActorRun: refuse, readCompletedDataset: refuse,
    assertRunBuild: () => undefined,
  } as unknown as ApifyBatchClient;
}

class FakeBatchState implements BoundedSourcingBatchState {
  readonly batches = new Map<string, {
    batchId: string; stage: BatchStage; status: BatchStatus; requestedCandidateCap: number;
    counters: Partial<BatchCounters>; stoppedReason?: string;
  }>();
  readonly opens: string[] = [];

  async getBatch(batchKey: string) {
    const row = this.batches.get(batchKey);
    return row ? {
      batchId: row.batchId, stage: row.stage, status: row.status,
      requestedCandidateCap: row.requestedCandidateCap,
    } : null;
  }

  async open(input: { batchKey: string; requestedCandidateCap: number }) {
    this.opens.push(input.batchKey);
    const existing = this.batches.get(input.batchKey);
    if (existing) {
      return {
        batchId: existing.batchId, reattached: true, stage: existing.stage,
        status: existing.status, requestedCandidateCap: existing.requestedCandidateCap,
      };
    }
    const row = {
      batchId: `batch-${this.batches.size + 1}`, stage: "sourcing" as BatchStage,
      status: "in_progress" as BatchStatus, requestedCandidateCap: input.requestedCandidateCap,
      counters: {} as Partial<BatchCounters>,
    };
    this.batches.set(input.batchKey, row);
    return { ...row, reattached: false };
  }

  async advance(input: {
    batchId: string; stage: BatchStage; status: BatchStatus;
    counters?: Partial<BatchCounters>; stoppedReason?: string;
  }): Promise<void> {
    for (const row of this.batches.values()) {
      if (row.batchId !== input.batchId) continue;
      row.stage = input.stage;
      row.status = input.status;
      row.counters = { ...row.counters, ...input.counters };
      row.stoppedReason = input.stoppedReason;
    }
  }
}

class FakePersistence implements BoundedSourcingPersistence {
  readonly verifications: Array<{ candidateId: string; email: string }> = [];

  async importCandidates(candidates: SourcedCandidate[]): Promise<Map<string, string>> {
    return new Map(candidates.map((entry) => [entry.sourceKey, `candidate-${entry.sourceKey}`]));
  }

  async recordQualification(): Promise<void> {}
  async recordEmployment(): Promise<void> {}

  async recordVerification(input: { rows: Array<{ candidateId: string; outcome: { email: string } }> }) {
    for (const row of input.rows) {
      this.verifications.push({ candidateId: row.candidateId, email: row.outcome.email });
    }
  }
}

function processors(): BoundedSourcingProcessors {
  return {
    async normalize({ items }) {
      return items.map((_item, index) => ({
        sourceKey: `source-${index + 1}`, sourceId: `id-${index + 1}`,
        firstName: `First${index + 1}`, lastName: `Last${index + 1}`,
        jobTitle: "Owner", companyName: `Company ${index + 1}`,
        companyDomain: `company${index + 1}.example`,
        linkedinUrl: `https://www.linkedin.com/in/person-${index + 1}`,
        workEmail: `person${index + 1}@company${index + 1}.example`,
        fields: {},
      }));
    },
    async qualify(candidates) {
      return candidates.map((entry) => ({
        sourceKey: entry.sourceKey, status: "qualified" as const, reason: "Fits the search criteria.",
      }));
    },
    async validateEmployment({ candidates }) {
      return candidates.map((entry) => ({
        sourceKey: entry.sourceKey, status: "confirmed" as const, reason: "Confirmed at their company.",
        currentCompanyDomain: entry.companyDomain,
      }));
    },
    async normalizeEnrichment({ candidates }) {
      return candidates.map((entry) => ({
        sourceKey: entry.sourceKey, email: `${entry.firstName}@${entry.companyDomain}`.toLowerCase(),
        reason: "Found a work email.",
      }));
    },
    async normalizeVerification({ emails }) {
      return emails.map((entry) => ({
        sourceKey: entry.sourceKey, email: entry.email, classification: "safe" as const,
        providerStatusRaw: "valid", reason: "Deliverable.",
      }));
    },
  };
}

function allowanceOf(overrides: Partial<Extract<SourcingAllowance, { approved: true }>> = {}): SourcingAllowance {
  return {
    approved: true, campaignId: "campaign-1", envelopeSha256: "a".repeat(64),
    maxTotalLeads: 100,
    remainingCandidates: 500, remainingMicroUsd: 20_000_000, remainingDispatches: 20,
    spentMicroUsd: 0, committedMicroUsd: 0, usedCandidates: 0, usedDispatches: 0,
    ...overrides,
  };
}

/** One background firing, entered exactly as a repeated Railway execution enters it. */
function iteration(options: {
  store: FakeProviderStore;
  apify: ApifyBatchClient;
  batchState: FakeBatchState;
  persistence?: FakePersistence;
  allowance?: SourcingAllowance;
  batchKey?: string;
}) {
  return runBoundedSourcing({
    environment: "development" as const,
    campaignSlug: "synthetic-scheduled",
    envelope: envelope(),
    criteria: CRITERIA,
    batchKey: options.batchKey ?? "sourcing:development:synthetic-scheduled:abcdef123456:batch-1",
    batchTarget: 50,
    budget: createRunCallBudget({ maxDispatches: 20, budgetMicroUsd: 20_000_000 }),
    providerState: options.store,
    apify: options.apify,
    processors: processors(),
    persistence: options.persistence ?? new FakePersistence(),
    batchState: options.batchState,
    allowance: async () => options.allowance ?? allowanceOf(),
    pollSliceMs: 0,
  });
}

function commandResult(result: BoundedSourcingResult) {
  return {
    launch: {
      campaignSlug: "synthetic-scheduled", batchKey: result.batchKey,
      maxCandidates: 50, approvedTotalUsd: 20, usedUsd: 0, remainingUsd: 20,
    },
    result,
  };
}

// ---------------------------------------------------------------------------------------
// The scheduled path reaches the real bounded sourcing runtime
// ---------------------------------------------------------------------------------------

describe("the scheduled path runs the real bounded sourcing system", () => {
  it("reaches the real sourcing entry point with no dependency injected", async () => {
    // No stub: this is the production default dependency, refusing on the real gate chain
    // because no such campaign is set up. A scheduled path wired to a placeholder could not
    // produce this code.
    const { outcome, exitCode } = await runScheduledSourcingIteration("no-such-campaign-here", {
      PIPELINE_ENVIRONMENT: "development",
    });

    expect(outcome.status).toBe("blocked");
    expect(outcome.detail).toBe("campaign_not_set_up");
    expect(exitCode).toBe(1);
  });

  it("asks the sourcing runtime for the campaign it was given and for durable batch selection", async () => {
    const calls: Array<{ campaign: string; batchNumber: string }> = [];
    await runScheduledSourcingIteration("synthetic-scheduled", { PIPELINE_ENVIRONMENT: "development" }, {
      runSourcing: async (options) => {
        calls.push({ campaign: options.campaign, batchNumber: options.batchNumber });
        return commandResult({
          batchKey: "k", batchId: "b", status: "complete", stage: "complete",
          counters: {
            sourcedCount: 0, normalizedCount: 0, duplicateCount: 0, qualifiedCount: 0,
            employmentConfirmedCount: 0, enrichedCount: 0, verifiedCount: 0,
            rejectedCount: 0, persistedCount: 0,
          },
          rejections: [],
        });
      },
    });

    // The batch is never named by the caller: it is resolved from what the database holds.
    expect(calls).toEqual([{ campaign: "synthetic-scheduled", batchNumber: "next" }]);
  });

  it("saves verified leads and stops there", async () => {
    const store = new FakeProviderStore();
    const persistence = new FakePersistence();
    const result = await iteration({
      store, persistence, batchState: new FakeBatchState(),
      apify: fakeApify({ store, items: [{ id: 1 }, { id: 2 }] }),
    });

    expect(result.status).toBe("complete");
    expect(result.counters.verifiedCount).toBe(2);
    expect(persistence.verifications).toHaveLength(2);
    // Sourcing is the whole job: the stages stop at verification.
    expect(store.starts).toEqual(["code_crafter/leads-finder", "account56/email-verifier"]);
  });
});

// ---------------------------------------------------------------------------------------
// Zero provider activity whenever the envelope does not permit it
// ---------------------------------------------------------------------------------------

describe("an unapproved or exhausted envelope contacts nobody", () => {
  it("makes no provider call when the lead search is not approved", async () => {
    const store = new FakeProviderStore();
    await expect(iteration({
      store, apify: forbiddenApify(), batchState: new FakeBatchState(),
      allowance: { approved: false, reason: "no approved lead search" },
    })).rejects.toMatchObject({ code: "sourcing_not_approved" });

    expect(store.starts).toEqual([]);
    expect(store.rows.size).toBe(0);
  });

  it("makes no provider call when the approved budget is exhausted", async () => {
    const store = new FakeProviderStore();
    const batchState = new FakeBatchState();
    const result = await iteration({
      store, batchState, apify: forbiddenApify(),
      // Less left than the first call's own approved ceiling, so the call cannot fit.
      allowance: allowanceOf({ remainingMicroUsd: 1_000 }),
    });

    expect(result.status).toBe("stopped");
    expect(store.starts).toEqual([]);
    expect(store.rows.size).toBe(0);
    expect(batchState.batches.get(result.batchKey)?.stoppedReason).toBe("envelope_exhausted");
  });

  it("makes no provider call when the approved candidate allowance is used up", async () => {
    const store = new FakeProviderStore();
    const result = await iteration({
      store, apify: forbiddenApify(), batchState: new FakeBatchState(),
      allowance: allowanceOf({ remainingCandidates: 0 }),
    });

    expect(result.status).toBe("stopped");
    expect(store.starts).toEqual([]);
  });

  it("makes no provider call when the approved dispatch count is used up", async () => {
    const store = new FakeProviderStore();
    const result = await iteration({
      store, apify: forbiddenApify(), batchState: new FakeBatchState(),
      allowance: allowanceOf({ remainingDispatches: 0 }),
    });

    expect(result.status).toBe("stopped");
    expect(store.starts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// Resume rather than repeat
// ---------------------------------------------------------------------------------------

describe("resumable provider work is reattached, never started again", () => {
  it("collects an unfinished Actor on the next firing without a second start", async () => {
    const store = new FakeProviderStore();
    const batchState = new FakeBatchState();
    const batchKey = "sourcing:development:synthetic-scheduled:abcdef123456:batch-1";

    // First firing: the Actor is still running when the container's slice ends.
    const first = await iteration({
      store, batchState, batchKey,
      apify: fakeApify({ store, pollsToFinish: 99, items: [{ id: 1 }] }),
    });
    expect(first.status).toBe("in_progress");
    expect(store.starts).toEqual(["code_crafter/leads-finder"]);

    // Second firing, fresh process and fresh Apify client, same durable state.
    const second = await iteration({
      store, batchState, batchKey,
      apify: fakeApify({ store, items: [{ id: 1 }] }),
    });

    expect(second.status).toBe("complete");
    // The source Actor was started exactly once across both firings. The later start is
    // verification, which is a different stage and its own approved call.
    expect(store.starts).toEqual(["code_crafter/leads-finder", "account56/email-verifier"]);
    expect(batchState.opens).toEqual([batchKey, batchKey]);
  });

  it("does no provider work at all when a firing repeats a finished batch", async () => {
    const store = new FakeProviderStore();
    const batchState = new FakeBatchState();
    const batchKey = "sourcing:development:synthetic-scheduled:abcdef123456:batch-1";

    await iteration({ store, batchState, batchKey, apify: fakeApify({ store, items: [{ id: 1 }] }) });
    const startsAfterFirst = [...store.starts];

    const repeat = await iteration({ store, batchState, batchKey, apify: forbiddenApify() });

    expect(repeat.status).toBe("complete");
    expect(store.starts).toEqual(startsAfterFirst);
  });
});

describe("a firing stops rather than pressing on", () => {
  it("stops safely when the provider fails, and dispatches no later stage", async () => {
    const store = new FakeProviderStore();
    const batchState = new FakeBatchState();
    const result = await iteration({
      store, batchState,
      apify: fakeApify({ store, items: [{ id: 1 }], status: "FAILED" }),
    });

    expect(result.status).toBe("stopped");
    // The failure ends the batch where it happened. Verification is never reached, so a
    // failed search cannot become a second charge at the next stage.
    expect(store.starts).toEqual(["code_crafter/leads-finder"]);
    expect(result.counters.verifiedCount).toBe(0);
  });

  it("stops when a reattached provider run turns out to be a different build", async () => {
    const store = new FakeProviderStore();
    const batchState = new FakeBatchState();
    const batchKey = "sourcing:development:synthetic-scheduled:abcdef123456:batch-1";

    // First firing starts the Actor and hands the batch back while it is still running.
    await iteration({
      store, batchState, batchKey,
      apify: fakeApify({ store, pollsToFinish: 99, items: [{ id: 1 }] }),
    });
    expect(store.starts).toEqual(["code_crafter/leads-finder"]);

    // A later firing reattaches to a run it did not start, and must satisfy itself that the
    // run is still the build the client approved before it trusts a single record from it.
    const drifted = {
      async startActorRun() { throw new Error("the reattaching firing started a second run"); },
      async pollActorRun(runId: string) {
        return {
          runId, status: "SUCCEEDED", terminal: true, datasetId: "dataset-1",
          actualCostMicroUsd: 10_000, actualCount: 1, buildId: "a-different-build",
        };
      },
      assertRunBuild(approved: string, reported: string | null) {
        if (reported !== null && reported !== approved) {
          throw Object.assign(new Error("build mismatch"), { code: "apify_build_identity_mismatch" });
        }
      },
      async readCompletedDataset() { return [{ id: 1 }]; },
    } as unknown as ApifyBatchClient;

    const { outcome, exitCode } = await runScheduledSourcingIteration("synthetic-scheduled", {}, {
      runSourcing: async () => commandResult(await iteration({
        store, batchState, batchKey, apify: drifted,
      })),
    });

    expect(exitCode).toBe(1);
    expect(outcome).toEqual({ status: "blocked", detail: "apify_build_identity_mismatch" });
    // No second Actor was started, and nothing from the unapproved build was kept.
    expect(store.starts).toEqual(["code_crafter/leads-finder"]);
  });
});

describe("the background batch cursor", () => {
  const cursor = (statuses: Array<BatchStatus | null>, probeLimit?: number) => resolveBackgroundBatchNumber({
    environment: "development",
    campaignSlug: "synthetic-scheduled",
    envelopeSha256: "abcdef1234567890",
    ...(probeLimit === undefined ? {} : { probeLimit }),
    lookup: async (batchKey) => {
      const number = Number(batchKey.slice(batchKey.lastIndexOf("-") + 1));
      const status = statuses[number - 1] ?? null;
      return status === null ? null : { status };
    },
  });

  it("opens the first batch when the campaign has never sourced", async () => {
    expect(await cursor([])).toBe(1);
  });

  it("returns to unfinished work before it opens anything new", async () => {
    // Batch 1 finished; batch 2 is holding a provider run that was already paid for.
    expect(await cursor(["complete", "in_progress", null])).toBe(2);
  });

  it("steps over a batch that already reached a terminal outcome", async () => {
    // Replaying a stopped batch would reach the same stop forever and never advance.
    expect(await cursor(["complete", "stopped", "failed"])).toBe(4);
  });

  it("looks at a bounded number of batches so one firing costs a predictable number of reads", async () => {
    const probed: string[] = [];
    const next = await resolveBackgroundBatchNumber({
      environment: "development",
      campaignSlug: "synthetic-scheduled",
      envelopeSha256: "abcdef1234567890",
      probeLimit: 100_000,
      lookup: async (batchKey) => {
        probed.push(batchKey);
        return { status: "complete" };
      },
    });

    expect(probed).toHaveLength(BACKGROUND_BATCH_PROBE_LIMIT);
    expect(next).toBe(BACKGROUND_BATCH_PROBE_LIMIT + 1);
  });

  it("names each batch deterministically, with no clock in the key", async () => {
    const key = (batchNumber: number) => boundedBatchKey({
      environment: "development", campaignSlug: "synthetic-scheduled",
      envelopeSha256: "abcdef1234567890", batchNumber,
    });

    expect(key(2)).toBe(key(2));
    expect(key(2)).not.toBe(key(3));
  });
});

// ---------------------------------------------------------------------------------------
// Exit behaviour
// ---------------------------------------------------------------------------------------

describe("one firing ends the process cleanly", () => {
  const outcomeFor = async (result: Partial<BoundedSourcingResult> & { status: BoundedSourcingResult["status"] }) =>
    await runScheduledSourcingIteration("synthetic-scheduled", {}, {
      runSourcing: async () => commandResult({
        batchKey: "k", batchId: "b", stage: "complete", rejections: [],
        counters: {
          sourcedCount: 3, normalizedCount: 3, duplicateCount: 0, qualifiedCount: 3,
          employmentConfirmedCount: 3, enrichedCount: 0, verifiedCount: 2,
          rejectedCount: 1, persistedCount: 3,
        },
        ...result,
      }),
    });

  it("exits successfully when sourcing completed", async () => {
    const { outcome, exitCode } = await outcomeFor({ status: "complete" });
    expect(exitCode).toBe(0);
    expect(outcome.status).toBe("complete");
    expect(outcome.detail).toBe("sourcing_batch_complete");
    expect(outcome.counters?.verifiedCount).toBe(2);
  });

  it("exits successfully when an Actor is still running, so the next firing collects it", async () => {
    const { outcome, exitCode } = await outcomeFor({ status: "in_progress" });
    expect(exitCode).toBe(0);
    expect(outcome.status).toBe("in_progress");
  });

  it("exits successfully when an approved limit has been reached", async () => {
    const { outcome, exitCode } = await outcomeFor({
      status: "stopped", reason: "The approved number of leads for this campaign has been reached.",
    });
    expect(exitCode).toBe(0);
    expect(outcome.status).toBe("stopped");
    expect(outcome.reason).toBe("The approved number of leads for this campaign has been reached.");
  });

  it("exits quietly when another firing still holds the campaign", async () => {
    const { outcome, exitCode } = await runScheduledSourcingIteration("synthetic-scheduled", {}, {
      runSourcing: async () => { throw Object.assign(new Error("held"), { code: "sourcing_run_overlapping" }); },
    });

    expect(exitCode).toBe(0);
    expect(outcome).toEqual({ status: "overlapping", detail: "sourcing_run_overlapping", providerCalls: 0 });
  });

  it("does not touch Instantly without the separate upload switch", async () => {
    const upload = vi.fn(async () => ({ selected: 1, uploaded: 1, alreadyUploaded: 0, needsReview: 0, mayHaveMore: false }));
    await runScheduledSourcingIteration("synthetic-scheduled", {}, {
      runSourcing: async () => ({ result: {
        status: "complete", stage: "complete", counters: {},
      } }) as never,
      runUpload: upload,
    });
    expect(upload).not.toHaveBeenCalled();
  });

  it("uploads a bounded slice after approved source work when explicitly enabled", async () => {
    const upload = vi.fn(async () => ({ selected: 1, uploaded: 1, alreadyUploaded: 0, needsReview: 0, mayHaveMore: false }));
    const result = await runScheduledSourcingIteration("synthetic-scheduled", { PIPELINE_UPLOAD_ENABLED: "true" }, {
      runSourcing: async () => ({ result: {
        status: "complete", stage: "complete", counters: {},
      } }) as never,
      runUpload: upload,
    });
    expect(result.exitCode).toBe(0);
    expect(result.outcome.upload?.uploaded).toBe(1);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("drains saved leads without a second Apify call after reviewed search space is exhausted", async () => {
    const upload = vi.fn(async () => ({ selected: 1, uploaded: 1, alreadyUploaded: 0, needsReview: 0, mayHaveMore: false }));
    const result = await runScheduledSourcingIteration("synthetic-scheduled", { PIPELINE_UPLOAD_ENABLED: "true" }, {
      runSourcing: async () => {
        throw Object.assign(new Error("done"), { code: "sourcing_query_space_exhausted" });
      },
      runUpload: upload,
    });
    expect(result.outcome).toMatchObject({ status: "stopped", providerCalls: 0, upload: { uploaded: 1 } });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("stops cleanly, and still drains uploads, when the approved budget cannot cover another slice", async () => {
    const upload = vi.fn(async () => ({ selected: 1, uploaded: 1, alreadyUploaded: 0, needsReview: 0, mayHaveMore: false }));
    const result = await runScheduledSourcingIteration("synthetic-scheduled", { PIPELINE_UPLOAD_ENABLED: "true" }, {
      runSourcing: async () => {
        throw Object.assign(new Error("spent"), { code: "sourcing_envelope_exhausted" });
      },
      runUpload: upload,
    });
    expect(result.exitCode).toBe(0);
    expect(result.outcome).toMatchObject({
      status: "stopped", detail: "sourcing_envelope_exhausted", providerCalls: 0, upload: { uploaded: 1 },
    });
  });

  it("names the upload, not sourcing, when only the upload fails", async () => {
    const result = await runScheduledSourcingIteration("synthetic-scheduled", { PIPELINE_UPLOAD_ENABLED: "true" }, {
      runSourcing: async () => ({ result: {
        status: "complete", stage: "complete", counters: {},
      } }) as never,
      runUpload: async () => { throw new Error("[Request ID: 1] Server Error"); },
    });
    expect(result.exitCode).toBe(1);
    expect(result.outcome).toMatchObject({ status: "failed", detail: "upload_failed", stage: "complete" });
  });

  it("exits safely and visibly when a provider failed", async () => {
    const { outcome, exitCode } = await runScheduledSourcingIteration("synthetic-scheduled", {}, {
      runSourcing: async () => { throw Object.assign(new Error("boom"), { code: "apify_provider_error_dataset" }); },
    });

    expect(exitCode).toBe(1);
    expect(outcome).toEqual({ status: "blocked", detail: "apify_provider_error_dataset" });
  });

  it("never retries the failed work inside the same firing", async () => {
    let attempts = 0;
    await runScheduledSourcingIteration("synthetic-scheduled", {}, {
      runSourcing: async () => {
        attempts += 1;
        throw Object.assign(new Error("boom"), { code: "apify_usage_ambiguous" });
      },
    });

    expect(attempts).toBe(1);
  });

  it("reports an unrecognised fault without repeating anything it might carry", async () => {
    // A thrown message is the one place a path, a row or a credential can escape, so the
    // message is never echoed: the fault is reported as a fixed code and nothing else.
    const { outcome, exitCode } = await runScheduledSourcingIteration("synthetic-scheduled", {}, {
      runSourcing: async () => {
        throw new Error("ENOENT: /srv/app/scripts/campaigns/acme/leads/sourcing-envelope.json");
      },
    });

    expect(exitCode).toBe(1);
    expect(outcome).toEqual({ status: "failed", detail: "sourcing_failed" });
    expect(JSON.stringify(outcome)).not.toMatch(/ENOENT|srv|acme|\.json/);
  });

  it("logs only codes from the product's own fixed vocabulary", () => {
    expect(safeFailureCode({ code: "sourcing_not_approved" })).toBe("sourcing_not_approved");
    // Anything shaped like a path, an identifier or a message is not this product's
    // vocabulary and is dropped whole rather than trimmed.
    expect(safeFailureCode({ code: "/srv/app/campaign.config.json" })).toBeNull();
    expect(safeFailureCode({ code: "Could not read /srv/app/leads" })).toBeNull();
    expect(safeFailureCode({ code: "x".repeat(200) })).toBeNull();
    expect(safeFailureCode(new Error("plain"))).toBeNull();
  });

  it("reports what the batch did without inventing a provider count it does not have", () => {
    const outcome = scheduledSourcingOutcome(commandResult({
      batchKey: "k", batchId: "b", status: "complete", stage: "complete", rejections: [],
      counters: {
        sourcedCount: 4, normalizedCount: 4, duplicateCount: 0, qualifiedCount: 4,
        employmentConfirmedCount: 4, enrichedCount: 0, verifiedCount: 4,
        rejectedCount: 0, persistedCount: 4,
      },
    }));

    expect(outcome.counters?.sourcedCount).toBe(4);
    expect(outcome.providerCalls).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------
// The schedule can reach only paused lead upload, not activation or sending
// ---------------------------------------------------------------------------------------

/**
 * Follow the runtime import graph from an entry point.
 *
 * Type-only imports are skipped because TypeScript erases them: they name a shape, never
 * load a module, and cannot carry a capability into the running process.
 */
async function runtimeModuleGraph(entry: string): Promise<Set<string>> {
  const seen = new Set<string>();
  const queue = [resolve(PIPELINE_SOURCE, entry)];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    const id = file.slice(PIPELINE_SOURCE.length + 1);
    if (seen.has(id)) continue;
    seen.add(id);
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(/import\s+(type\s+)?([\s\S]*?)from\s*["'](\.[^"']+)["']/g)) {
      if (match[1]) continue;
      queue.push(resolve(file, "..", `${match[3]}.ts`));
    }
  }
  return seen;
}

describe("a schedule separates sourcing from approved lead upload", () => {
  it("loads only the guarded Instantly lead client beneath the scheduled entry point", async () => {
    const graph = await runtimeModuleGraph("scheduled-cli.ts");

    expect(graph.has("scheduled-command.ts")).toBe(true);
    expect(graph.has("scheduled-sourcing.ts")).toBe(true);
    expect(graph.has("bounded-sourcing-command.ts")).toBe(true);
    expect(graph.has("bounded-sourcing-run.ts")).toBe(true);

    expect(graph.has("background-upload-command.ts")).toBe(true);
    expect(graph.has("background-upload-approval.ts")).toBe(true);
    expect(graph.has("instantly-lead-upload.ts")).toBe(true);

    for (const id of graph) {
      const source = await readFile(resolve(PIPELINE_SOURCE, id), "utf8");
      const code = source.replace(/\/\*\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(code, id).not.toMatch(/activateCampaign\s*\(|sendCampaign\s*\(/);
    }
  });

  it("holds no activation or sending call in the scheduled runtime itself", async () => {
    for (const file of ["scheduled-cli.ts", "scheduled-command.ts", "scheduled-sourcing.ts"]) {
      const source = await readFile(resolve(PIPELINE_SOURCE, file), "utf8");
      const code = source.replace(/\/\*\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(code).not.toMatch(/activateCampaign|sendCampaign/i);
    }
  });

  it("names no campaign anywhere in the scheduled runtime, so the image is client-agnostic", async () => {
    for (const file of ["scheduled-cli.ts", "scheduled-command.ts", "scheduled-sourcing.ts"]) {
      const source = await readFile(resolve(PIPELINE_SOURCE, file), "utf8");
      expect(source).not.toMatch(/scripts\/campaigns\//);
    }
    // The only place a campaign is named is the runtime variable the deployment supplies.
    const command = await readFile(resolve(PIPELINE_SOURCE, "scheduled-command.ts"), "utf8");
    expect(command).toContain("TECHIFY_CAMPAIGN_SLUG");
  });
});
