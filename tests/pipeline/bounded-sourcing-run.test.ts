import { describe, expect, it } from "vitest";
import {
  deterministicBoundedRequest,
  executeBoundedApifyProvider,
  type BoundedProviderResult,
} from "../../pipeline/src/bounded-sourcing-provider";
import {
  candidatesFromStoredSnapshot,
  dedupeCandidates,
  runBoundedSourcing,
  type BoundedSourcingBatchState,
  type BoundedSourcingPersistence,
  type BoundedSourcingProcessors,
  type BatchCounters,
  type BatchStage,
  type BatchStatus,
  type SourcedCandidate,
} from "../../pipeline/src/bounded-sourcing-run";
import type { SourcingAllowance } from "../../pipeline/src/contracts";
import {
  ApifyProofError,
  type ApifyBatchClient,
  type ApifySafeDiagnostic,
  type PrepareProviderRunInput,
  type ProviderRunSnapshot,
  type ProviderRunStateClient,
} from "../../pipeline/src/providers/apify";
import { createRunCallBudget } from "../../pipeline/src/run-budget";
import { validateSourceSearchCriteria } from "../../pipeline/src/bounded-sourcing-contracts";
import { documentFingerprint, validateSourcingEnvelope, type SourcingEnvelope } from "../../pipeline/src/sourcing-envelope";
import { runScheduledSourcingIteration } from "../../pipeline/src/scheduled-sourcing";

/**
 * The bounded multi-candidate sourcing runtime.
 *
 * The properties under test are the ones that cost money or leak permission if they are
 * wrong: a batch is sized by the approved allowance, a long Actor is reattached rather than
 * started again, a duplicate firing does no extra provider work, an exhausted envelope
 * stops the run cleanly instead of partially overrunning it, and nothing anywhere here
 * uploads or sends.
 */

function envelopeDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    mode: "bounded_campaign_sourcing",
    campaign_slug: "synthetic-bulk",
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
      employment_validation: {
        record_limit: 200,
        preferred: {
          provider_key: "harvest", display_name: "Profile Check",
          actor_id: "harvestapi/linkedin-profile-scraper", build_id: "e4ZOkNXYXUbMX2OSY",
          max_records_per_call: 200, cost_ceiling_usd_per_call: 2,
        },
      },
      email_enrichment: {
        record_limit: 200,
        preferred: {
          provider_key: "harvest_email", display_name: "Email Finder",
          actor_id: "harvestapi/linkedin-profile-scraper", build_id: "e4ZOkNXYXUbMX2OSY",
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

function candidate(index: number, overrides: Partial<SourcedCandidate> = {}): SourcedCandidate {
  return {
    sourceKey: `source-${index}`,
    sourceId: `id-${index}`,
    firstName: `First${index}`,
    lastName: `Last${index}`,
    jobTitle: "Owner",
    companyName: `Company ${index}`,
    companyDomain: `company${index}.example`,
    linkedinUrl: `https://www.linkedin.com/in/person-${index}`,
    workEmail: `person${index}@company${index}.example`,
    fields: {},
    ...overrides,
  };
}

/** A durable provider-run store, standing in for Convex across simulated restarts. */
class FakeProviderStore implements ProviderRunStateClient {
  readonly rows = new Map<string, ProviderRunSnapshot>();
  /** Every Actor start this store witnessed, which is what paid work looks like. */
  readonly starts: string[] = [];
  private nextId = 1;

  async prepareProviderRequest(input: PrepareProviderRunInput): Promise<ProviderRunSnapshot> {
    const existing = this.rows.get(input.requestId);
    if (existing) {
      if (existing.requestSha256 !== input.requestSha256
        || existing.actorId !== input.actorId
        || existing.buildId !== input.buildId
        || existing.requestedCount !== input.requestedCount
        || JSON.stringify(existing.candidateSourceKeys ?? null)
          !== JSON.stringify(input.candidateSourceKeys ?? null)) {
        throw new Error("requestId collision");
      }
      return { ...existing, reused: true };
    }
    const snapshot: ProviderRunSnapshot = {
      providerRunId: `run-${this.nextId++}`,
      provider: "apify", operation: input.operation, requestId: input.requestId,
      requestSha256: input.requestSha256, actorId: input.actorId, buildId: input.buildId,
      status: "prepared", externalRunId: null, datasetId: null,
      recordCap: input.recordCap, costCapMicroUsd: input.costCapMicroUsd,
      requestedCount: input.requestedCount, estimatedCostMicroUsd: input.estimatedCostMicroUsd,
      candidateSourceKeys: input.candidateSourceKeys ?? null,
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
    providerDiagnosticJson?: string;
  }): Promise<ProviderRunSnapshot> {
    const row = this.byRunId(input.providerRunId);
    row.status = "failed";
    row.errorCode = input.errorCode;
    row.actualCount = input.actualCount;
    row.actualCostMicroUsd = input.actualCostMicroUsd;
    row.providerDiagnosticJson = input.providerDiagnosticJson ?? null;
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
  cost?: number;
} = { store: new FakeProviderStore() }): ApifyBatchClient {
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
      return {
        runId, status: done ? "SUCCEEDED" : "RUNNING", terminal: done,
        datasetId: "dataset-1",
        actualCostMicroUsd: done ? (options.cost ?? 10_000) : null,
        actualCount: done ? items.length : null,
        buildId: lastApprovedBuild,
        payPerEventBilling: done ? {
          primaryEventCount: 10_000, harvestProfileEventCount: 10_000,
          oneTimeEventsSettled: true, billedCostMicroUsd: 0,
        } : null,
      };
    },
    // The real client refuses a run reporting a build other than the approved one.
    assertRunBuild(approved: string, reported: string | null) {
      if (reported !== null && reported !== approved) throw new Error("apify_build_identity_mismatch");
    },
    async readCompletedDataset() {
      return items;
    },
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
  readonly imported: SourcedCandidate[] = [];
  readonly qualifications: Array<{ candidateId: string; reason: string; status: string }> = [];
  readonly employment: Array<{ candidateId: string; status: string }> = [];
  readonly verifications: Array<{ candidateId: string; email: string }> = [];

  async importCandidates(candidates: SourcedCandidate[]): Promise<Map<string, string>> {
    this.imported.push(...candidates);
    return new Map(candidates.map((entry) => [entry.sourceKey, `candidate-${entry.sourceKey}`]));
  }

  async recordQualification(rows: Array<{ candidateId: string; outcome: { status: string; reason: string } }>) {
    for (const row of rows) {
      this.qualifications.push({ candidateId: row.candidateId, status: row.outcome.status, reason: row.outcome.reason });
    }
  }

  async recordEmployment(rows: Array<{ candidateId: string; outcome: { status: string } }>) {
    for (const row of rows) this.employment.push({ candidateId: row.candidateId, status: row.outcome.status });
  }

  async recordVerification(input: { rows: Array<{ candidateId: string; outcome: { email: string } }> }) {
    for (const row of input.rows) {
      this.verifications.push({ candidateId: row.candidateId, email: row.outcome.email });
    }
  }
}

function processors(overrides: Partial<BoundedSourcingProcessors> = {}): BoundedSourcingProcessors {
  return {
    async normalize({ items }) {
      return items.map((item, index) => candidate(index + 1, item as Partial<SourcedCandidate>));
    },
    async qualify(candidates) {
      return candidates.map((entry) => ({
        sourceKey: entry.sourceKey, status: "qualified" as const, reason: "Fits the search criteria.",
      }));
    },
    async validateEmployment({ candidates }) {
      return candidates.map((entry) => ({
        sourceKey: entry.sourceKey, status: "confirmed" as const, reason: "Confirmed at their company.",
        currentCompanyDomain: entry.companyDomain, currentCompanyName: entry.companyName,
        currentJobTitle: entry.jobTitle, employmentEvidenceKey: `evidence:${entry.sourceKey}`,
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
    ...overrides,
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

function runOptions(options: {
  store: FakeProviderStore;
  apify: ApifyBatchClient;
  batchState: FakeBatchState;
  persistence: FakePersistence;
  allowance?: SourcingAllowance;
  envelopeValue?: SourcingEnvelope;
  processorOverrides?: Partial<BoundedSourcingProcessors>;
  batchTarget?: number;
  batchKey?: string;
  sourceCheckpointOnly?: boolean;
  verificationCheckpointOnly?: boolean;
}) {
  return {
    environment: "development" as const,
    campaignSlug: "synthetic-bulk",
    envelope: options.envelopeValue ?? envelope(),
    criteria: CRITERIA,
    batchKey: options.batchKey ?? "batch-one",
    batchTarget: options.batchTarget ?? 50,
    budget: createRunCallBudget({ maxDispatches: 20, budgetMicroUsd: 20_000_000 }),
    providerState: options.store,
    apify: options.apify,
    processors: processors(options.processorOverrides),
    persistence: options.persistence,
    batchState: options.batchState,
    allowance: async () => options.allowance ?? allowanceOf(),
    ...(options.sourceCheckpointOnly === undefined ? {} : { sourceCheckpointOnly: options.sourceCheckpointOnly }),
    ...(options.verificationCheckpointOnly === undefined ? {} : {
      verificationCheckpointOnly: options.verificationCheckpointOnly,
    }),
    pollSliceMs: 0,
  };
}

describe("verification-only pilot checkpoint", () => {
  it("reuses the source receipt, skips enrichment, and keeps no leads", async () => {
    const store = new FakeProviderStore();
    const batchState = new FakeBatchState();
    const persistence = new FakePersistence();
    const items = [
      { workEmail: "one@company1.example" },
      { workEmail: "two@company2.example" },
      { workEmail: null },
    ];
    const first = await runBoundedSourcing(runOptions({
      store, batchState, persistence, apify: fakeApify({ store, items }),
      batchTarget: 3, sourceCheckpointOnly: true,
    }));
    expect(first.status).toBe("checkpoint_complete");
    expect(store.starts).toEqual(["code_crafter/leads-finder"]);
    const verified = await runBoundedSourcing(runOptions({
      store, batchState, persistence, apify: fakeApify({ store, items }),
      batchTarget: 0, verificationCheckpointOnly: true,
    }));
    expect(verified).toMatchObject({ status: "checkpoint_complete", stage: "persisting" });
    expect(verified.counters.qualifiedCount).toBe(3);
    expect(verified.counters.verifiedCount).toBe(2);
    expect(store.starts).toEqual([
      "code_crafter/leads-finder",
      "harvestapi/linkedin-profile-scraper",
      "account56/email-verifier",
    ]);
    expect(persistence.verifications).toEqual([]);
    expect(batchState.batches.get("batch-one")).toMatchObject({
      stage: "persisting", status: "in_progress",
    });
  });

  it("refuses to verify when no completed source checkpoint exists", async () => {
    const store = new FakeProviderStore();
    await expect(runBoundedSourcing(runOptions({
      store, batchState: new FakeBatchState(), persistence: new FakePersistence(),
      apify: fakeApify({ store }), verificationCheckpointOnly: true,
    }))).rejects.toMatchObject({ code: "verification_source_checkpoint_missing" });
    expect(store.starts).toEqual([]);
  });
});

describe("durable paid-stage candidate snapshots", () => {
  it("reuses the exact stored candidate set when reconstruction contains an extra person", () => {
    const stored = {
      candidateSourceKeys: ["source-1"],
      requestedCount: 1,
    } as ProviderRunSnapshot;
    const frozen = candidatesFromStoredSnapshot(
      [candidate(1), candidate(2)], stored, "employment_validation",
    );
    expect(frozen.map((entry) => entry.sourceKey)).toEqual(["source-1"]);
  });

  it("fails closed when a stored candidate cannot be reconstructed", () => {
    const stored = {
      candidateSourceKeys: ["source-missing"],
      requestedCount: 1,
    } as ProviderRunSnapshot;
    expect(() => candidatesFromStoredSnapshot(
      [candidate(1)], stored, "employment_validation",
    )).toThrowError(expect.objectContaining({ code: "sourcing_stage_snapshot_candidate_missing" }));
  });
});

describe("batching and sizing", () => {
  it("completes a no-spend scheduled filter-only iteration through verification", async () => {
    const store = new FakeProviderStore();
    const v2 = validateSourcingEnvelope(envelopeDocument({
      schema_version: 2,
      source_criteria_sha256: documentFingerprint(CRITERIA),
      stages: {
        ...envelopeDocument().stages as Record<string, unknown>,
        email_verification: { record_limit: 200, preferred: {
          provider_key: "million", display_name: "Email Verifier",
          actor_id: "account56/email-verifier", build_id: "65hd7pro94QewYDPa",
          max_records_per_call: 200, cost_ceiling_usd_per_call: 1,
        } },
      },
    }));
    const scheduled = await runScheduledSourcingIteration("synthetic-bulk", {}, {
      runSourcing: async () => {
        const result = await runBoundedSourcing(runOptions({
          store,
          apify: fakeApify({ store, items: [{ sourceKey: "source-1" }] }),
          batchState: new FakeBatchState(), persistence: new FakePersistence(),
          envelopeValue: v2,
        }));
        return { launch: {
          campaignSlug: "synthetic-bulk", batchKey: result.batchKey,
          maxCandidates: 50, approvedTotalUsd: 20, usedUsd: 0, remainingUsd: 20,
        }, result };
      },
    });
    expect(scheduled.exitCode).toBe(0);
    expect(scheduled.outcome.status).toBe("complete");
    expect(scheduled.outcome.counters?.verifiedCount).toBe(1);
    expect(store.starts).toEqual([
      "code_crafter/leads-finder",
      "harvestapi/linkedin-profile-scraper",
      "account56/email-verifier",
    ]);
  });

  it("sources one batch rather than one call per lead", async () => {
    const store = new FakeProviderStore();
    const items = Array.from({ length: 5 }, (_, index) => ({ sourceKey: `source-${index + 1}` }));
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items }),
      batchState: new FakeBatchState(), persistence: new FakePersistence(),
    }));
    expect(result.status).toBe("complete");
    // Four Actor starts for five leads: one per stage, not one per lead.
    expect(store.starts).toEqual([
      "code_crafter/leads-finder",
      "harvestapi/linkedin-profile-scraper",
      "account56/email-verifier",
    ]);
    expect(result.counters.sourcedCount).toBe(5);
    expect(result.counters.verifiedCount).toBe(5);
    expect(result.counters.safeCompanyCount).toBe(5);
  });

  it("counts safe people and distinct safe companies separately", async () => {
    const store = new FakeProviderStore();
    const result = await runBoundedSourcing(runOptions({
      store,
      apify: fakeApify({ store, items: [
        { sourceKey: "owner", companyDomain: "shared.example", workEmail: "owner@shared.example" },
        { sourceKey: "partner", companyDomain: "shared.example", workEmail: "partner@shared.example" },
      ] }),
      batchState: new FakeBatchState(), persistence: new FakePersistence(),
    }));
    expect(result.counters.verifiedCount).toBe(2);
    expect(result.counters.safeCompanyCount).toBe(1);
  });

  it("sizes the source call to the remaining campaign candidate allowance", async () => {
    const store = new FakeProviderStore();
    await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items: [{ sourceKey: "source-1" }] }),
      batchState: new FakeBatchState(), persistence: new FakePersistence(),
      batchTarget: 400,
      allowance: allowanceOf({ remainingCandidates: 17 }),
    }));
    const sourceRow = [...store.rows.values()].find((row) => row.operation === "source_leads");
    // 17 left beats a target of 400 and a per-call cap of 200.
    expect(sourceRow?.requestedCount).toBe(17);
  });

  it("never lets the provider's own default volume apply", async () => {
    const store = new FakeProviderStore();
    let sentInput: Record<string, unknown> | null = null;
    const apify = {
      async startActorRun(args: { actorInput: Record<string, unknown>; actorId: string; buildId: string }) {
        if (args.actorId === "code_crafter/leads-finder") sentInput = args.actorInput;
        store.starts.push(args.actorId);
        return {
          runId: `apify-${store.starts.length}`, datasetId: "dataset-1",
          providerStatus: "RUNNING", buildId: args.buildId, approvedBuildId: args.buildId,
        };
      },
      async pollActorRun(runId: string) {
        return {
          runId, status: "SUCCEEDED", terminal: true, datasetId: "dataset-1",
          actualCostMicroUsd: 10_000, actualCount: 1, buildId: null,
          payPerEventBilling: {
            primaryEventCount: 1, oneTimeEventsSettled: true, billedCostMicroUsd: 0,
          },
        };
      },
      assertRunBuild() {},
      async readCompletedDataset() { return [{ sourceKey: "source-1" }]; },
    } as unknown as ApifyBatchClient;
    await runBoundedSourcing(runOptions({
      store, apify, batchState: new FakeBatchState(), persistence: new FakePersistence(),
      batchTarget: 12,
    }));
    expect(sentInput).not.toBeNull();
    expect((sentInput as unknown as Record<string, unknown>).fetch_count).toBe(12);
    expect((sentInput as unknown as Record<string, unknown>).fetch_count).not.toBe(100_000);
  });

  it("returns the permission approval action from the real bounded sourcing flow", async () => {
    const store = new FakeProviderStore();
    const diagnostic: ApifySafeDiagnostic = {
      httpStatus: 403,
      errorType: "full-permission-actor-not-approved",
      message: "This Actor requires approval.",
      approvalUrl: "https://console.apify.com/actors/code_crafter~leads-finder?approvePermissions=true",
    };
    const apify = {
      async startActorRun() {
        throw new ApifyProofError("apify_actor_forbidden", diagnostic);
      },
    } as unknown as ApifyBatchClient;
    const result = await runBoundedSourcing(runOptions({
      store, apify, batchState: new FakeBatchState(), persistence: new FakePersistence(),
    }));
    expect(result).toMatchObject({
      status: "stopped",
      stoppedReason: "apify_actor_forbidden",
      providerDiagnostic: diagnostic,
    });
    expect(result.reason).toContain(diagnostic.approvalUrl);
  });
});

describe("stopping cleanly at the approved envelope", () => {
  it("stops before sourcing when no candidate allowance is left", async () => {
    const store = new FakeProviderStore();
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store }),
      batchState: new FakeBatchState(), persistence: new FakePersistence(),
      allowance: allowanceOf({ remainingCandidates: 0 }),
    }));
    expect(result.status).toBe("stopped");
    expect(result.reason).toContain("approved number of leads");
    expect(store.starts).toEqual([]);
  });

  it("stops before sourcing when the approved budget cannot cover the next call", async () => {
    const store = new FakeProviderStore();
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store }),
      batchState: new FakeBatchState(), persistence: new FakePersistence(),
      // The source provider's per-call ceiling is $2.00; only $0.50 of the envelope is left.
      allowance: allowanceOf({ remainingMicroUsd: 500_000 }),
    }));
    expect(result.status).toBe("stopped");
    expect(result.reason).toContain("approved budget");
    expect(store.starts).toEqual([]);
  });

  it("stops when the approved number of calls is used up", async () => {
    const store = new FakeProviderStore();
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store }),
      batchState: new FakeBatchState(), persistence: new FakePersistence(),
      allowance: allowanceOf({ remainingDispatches: 0 }),
    }));
    expect(result.status).toBe("stopped");
    expect(result.reason).toContain("search calls");
    expect(store.starts).toEqual([]);
  });

  it("stops part-way rather than overrunning when a later stage does not fit", async () => {
    const store = new FakeProviderStore();
    const batchState = new FakeBatchState();
    let call = 0;
    const options = runOptions({
      store, apify: fakeApify({ store, items: [{ sourceKey: "source-1" }] }),
      batchState, persistence: new FakePersistence(),
    });
    // Room for the source call, none for the employment check that follows it.
    const result = await runBoundedSourcing({
      ...options,
      allowance: async () => {
        call += 1;
        return call === 1 ? allowanceOf() : allowanceOf({ remainingDispatches: 0 });
      },
    });
    expect(result.status).toBe("stopped");
    expect(result.stage).toBe("employment_validation");
    expect(store.starts).toEqual(["code_crafter/leads-finder"]);
    expect([...batchState.batches.values()][0].stoppedReason).toBe("envelope_exhausted");
  });
});

describe("long runs and duplicate firings", () => {
  it("records a source checkpoint without starting a later provider", async () => {
    const store = new FakeProviderStore();
    const persistence = new FakePersistence();
    const result = await runBoundedSourcing(runOptions({
      store,
      apify: fakeApify({ store, items: [{ sourceKey: "source-1" }] }),
      batchState: new FakeBatchState(),
      persistence,
      sourceCheckpointOnly: true,
    }));
    expect(result).toMatchObject({
      status: "checkpoint_complete",
      sourceReceipt: { savedCount: 1, externalRunId: "apify-run-1", datasetId: "dataset-1" },
    });
    expect(store.starts).toEqual(["code_crafter/leads-finder"]);
    expect(persistence.imported).toHaveLength(1);
  });

  it("resumes a source checkpoint without starting the source Actor twice", async () => {
    const store = new FakeProviderStore();
    const persistence = new FakePersistence();
    const batchState = new FakeBatchState();
    const apify = fakeApify({ store, items: [{ sourceKey: "source-1" }] });
    const shared = { store, persistence, batchState, apify };
    const checkpoint = await runBoundedSourcing(runOptions({ ...shared, sourceCheckpointOnly: true }));
    expect(checkpoint.status).toBe("checkpoint_complete");
    const resumed = await runBoundedSourcing(runOptions(shared));
    expect(resumed.status).toBe("complete");
    expect(store.starts.filter((actor) => actor === "code_crafter/leads-finder")).toHaveLength(1);
    expect(resumed.counters.verifiedCount).toBe(1);
  });

  it("does not pay to process candidates already seen in an earlier batch", async () => {
    const store = new FakeProviderStore();
    const persistence = new FakePersistence();
    persistence.importCandidates = async () => new Map();
    const result = await runBoundedSourcing(runOptions({
      store,
      apify: fakeApify({ store, items: [{ sourceKey: "source-1" }] }),
      batchState: new FakeBatchState(),
      persistence,
      processorOverrides: {
        async qualify() { throw new Error("duplicate reached qualification"); },
      },
    }));
    expect(result).toMatchObject({
      status: "stopped", stage: "normalizing", stoppedReason: "no_new_candidates",
      counters: { persistedCount: 0, duplicateCount: 1 },
    });
    expect(store.starts).toEqual(["code_crafter/leads-finder"]);
  });

  it("resumes an already-paid source request after the candidate allowance is consumed", async () => {
    const store = new FakeProviderStore();
    const batchState = new FakeBatchState();
    const persistence = new FakePersistence();
    let failImport = true;
    const originalImport = persistence.importCandidates.bind(persistence);
    persistence.importCandidates = async (candidates) => {
      if (failImport) {
        failImport = false;
        throw new Error("synthetic persistence interruption");
      }
      return await originalImport(candidates);
    };
    const items = [{ sourceKey: "source-1" }];

    await expect(runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items }), batchState, persistence,
    }))).rejects.toThrow("synthetic persistence interruption");
    expect(store.starts.filter((actor) => actor === "code_crafter/leads-finder")).toHaveLength(1);

    const resumed = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items }), batchState, persistence,
      allowance: allowanceOf({ remainingCandidates: 0 }),
    }));
    expect(resumed.status).toBe("complete");
    expect(store.starts.filter((actor) => actor === "code_crafter/leads-finder")).toHaveLength(1);
  });

  it("hands the batch back while the Actor is still running", async () => {
    const store = new FakeProviderStore();
    const batchState = new FakeBatchState();
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, pollsToFinish: 99, items: [] }),
      batchState, persistence: new FakePersistence(),
    }));
    expect(result.status).toBe("in_progress");
    expect(result.stage).toBe("sourcing");
    expect(store.starts).toEqual(["code_crafter/leads-finder"]);
    // The run's identity is written down, which is what a later firing reattaches through.
    const row = [...store.rows.values()][0];
    expect(row.status).toBe("attempted");
    expect(row.externalRunId).toBe("apify-run-1");
  });

  it("reattaches to a running Actor without starting a second paid run", async () => {
    const store = new FakeProviderStore();
    const batchState = new FakeBatchState();
    const persistence = new FakePersistence();
    const items = [{ sourceKey: "source-1" }];

    // First firing: the Actor is still going when the slice ends.
    const first = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, pollsToFinish: 99, items }),
      batchState, persistence,
    }));
    expect(first.status).toBe("in_progress");
    expect(store.starts).toHaveLength(1);

    // Second firing, a fresh process: the same batch key, a client that would finish.
    const second = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, pollsToFinish: 1, items }),
      batchState, persistence,
    }));
    expect(second.status).toBe("complete");
    // The source Actor was started exactly once across both firings.
    expect(store.starts.filter((actor) => actor === "code_crafter/leads-finder")).toHaveLength(1);
    expect(batchState.opens).toEqual(["batch-one", "batch-one"]);
  });

  it("does no extra provider work when a firing is duplicated after completion", async () => {
    const store = new FakeProviderStore();
    const batchState = new FakeBatchState();
    const persistence = new FakePersistence();
    const items = [{ sourceKey: "source-1" }];
    const first = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items }), batchState, persistence,
    }));
    expect(first.status).toBe("complete");
    const startsAfterFirst = [...store.starts];

    const duplicate = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items }), batchState, persistence,
    }));
    expect(duplicate.status).toBe("complete");
    // Nothing new was started: every request was already stored and complete.
    expect(store.starts).toEqual(startsAfterFirst);
  });

  it("reports an unknowable outcome for review rather than starting again", async () => {
    // A crash between marking attempted and recording the run leaves this state. Starting
    // again could pay twice, and assuming nothing ran could lose a paid result.
    const store = new FakeProviderStore();
    const actorInput = { contact_job_title: ["owner"], fetch_count: 50 };
    const identity = deterministicBoundedRequest({
      environment: "development", campaignSlug: "synthetic-bulk", batchKey: "batch-one",
      stage: "source_leads", providerKey: "code_crafter", subjectKey: "batch",
      actorId: "code_crafter/leads-finder", buildId: "0FRSVh6S4FR2DmRcR",
      actorInput, recordCap: 200, costCapMicroUsd: 2_000_000, requestedCount: 50,
    });
    await store.prepareProviderRequest({
      provider: "apify", operation: "source_leads",
      requestId: identity.requestId,
      requestSha256: identity.requestSha256,
      actorId: "code_crafter/leads-finder", buildId: "0FRSVh6S4FR2DmRcR",
      recordCap: 200, costCapMicroUsd: 2_000_000, requestedCount: 50, estimatedCostMicroUsd: 2_000_000,
    });
    const row = [...store.rows.values()][0];
    row.status = "attempted";
    row.externalRunId = null;

    const result: BoundedProviderResult = await executeBoundedApifyProvider({
      environment: "development", campaignSlug: "synthetic-bulk", batchKey: "batch-one",
      stage: "source_leads", provider: envelope().stages.source_leads!.preferred,
      subjectKey: "batch",
      actorInput,
      requestedCount: 50, state: store, apify: fakeApify({ store }), pollSliceMs: 0,
    });
    expect(result.status).toBe("needs_review");
    expect(result.status === "needs_review" && result.reason).toBe("apify_attempt_outcome_unknown");
    expect(store.starts).toEqual([]);
  });

  it("uses the same sanitized permission diagnostic in the bounded runtime", async () => {
    const store = new FakeProviderStore();
    const diagnostic: ApifySafeDiagnostic = {
      httpStatus: 403,
      errorType: "full-permission-actor-not-approved",
      message: "Approve this Actor once.",
      approvalUrl: "https://console.apify.com/actors/code_crafter~leads-finder",
    };
    const apify = {
      async startActorRun() {
        throw new ApifyProofError("apify_actor_forbidden", diagnostic);
      },
    } as unknown as ApifyBatchClient;
    const result = await executeBoundedApifyProvider({
      environment: "development", campaignSlug: "synthetic-bulk", batchKey: "permission-check",
      stage: "source_leads", provider: envelope().stages.source_leads!.preferred,
      subjectKey: "batch", actorInput: { contact_job_title: ["owner"], fetch_count: 1 },
      requestedCount: 1, state: store, apify,
    });
    expect(result).toMatchObject({ status: "failed", reason: "apify_actor_forbidden", diagnostic });
    const row = [...store.rows.values()][0];
    expect(JSON.parse(row.providerDiagnosticJson!)).toEqual(diagnostic);
  });
});

describe("stage routing", () => {
  it("skips enrichment when every candidate already has a usable work email", async () => {
    const store = new FakeProviderStore();
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items: [{ sourceKey: "source-1" }] }),
      batchState: new FakeBatchState(), persistence: new FakePersistence(),
    }));
    expect(result.status).toBe("complete");
    expect([...store.rows.values()].some((row) => row.operation === "email_enrichment")).toBe(false);
    expect(result.counters.enrichedCount).toBe(0);
  });

  it("runs enrichment only for the candidates whose email is missing", async () => {
    const store = new FakeProviderStore();
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items: [{}, {}] }),
      batchState: new FakeBatchState(), persistence: new FakePersistence(),
      processorOverrides: {
        async normalize() {
          return [
            candidate(1),
            candidate(2, { workEmail: null }),
          ];
        },
      },
    }));
    expect(result.status).toBe("complete");
    expect(store.starts).toContain("harvestapi/linkedin-profile-scraper");
    const enrichmentRow = [...store.rows.values()].find((row) => row.operation === "email_enrichment");
    // One person needed an email, so one person was looked up.
    expect(enrichmentRow?.requestedCount).toBe(1);
    expect(result.counters.enrichedCount).toBe(1);
  });

  it("verifies the enriched email as well as the ones already known", async () => {
    const store = new FakeProviderStore();
    const persistence = new FakePersistence();
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items: [{}, {}] }),
      batchState: new FakeBatchState(), persistence,
      processorOverrides: {
        async normalize() {
          return [candidate(1), candidate(2, { workEmail: null })];
        },
      },
    }));
    expect(result.counters.verifiedCount).toBe(2);
    expect(persistence.verifications.map((row) => row.candidateId).sort())
      .toEqual(["candidate-source-1", "candidate-source-2"]);
  });

  it("rejects a candidate with no email when enrichment is not part of the approved search", async () => {
    const store = new FakeProviderStore();
    const withoutEnrichment = envelopeDocument();
    delete (withoutEnrichment.stages as Record<string, unknown>).email_enrichment;
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items: [{}] }),
      batchState: new FakeBatchState(), persistence: new FakePersistence(),
      envelopeValue: validateSourcingEnvelope(withoutEnrichment),
      processorOverrides: {
        async normalize() { return [candidate(1, { workEmail: null })]; },
      },
    }));
    expect([...store.rows.values()].some((row) => row.operation === "email_enrichment")).toBe(false);
    expect(result.status).toBe("stopped");
    expect(result.rejections.map((entry) => entry.reason)).toContain("No work email was found for them.");
  });
});

describe("duplicates and rejection reasons", () => {
  it("removes duplicates on key, email and profile", () => {
    const { unique, duplicates } = dedupeCandidates([
      candidate(1),
      candidate(1),
      candidate(2, { sourceKey: "source-2b", workEmail: "person2@company2.example", linkedinUrl: "https://www.linkedin.com/in/other" }),
      candidate(3, { sourceKey: "source-3b", linkedinUrl: "https://www.linkedin.com/in/person-3/", workEmail: null }),
      candidate(3, { sourceKey: "source-3c", linkedinUrl: "https://www.linkedin.com/in/person-3", workEmail: null }),
    ]);
    expect(unique.map((entry) => entry.sourceKey)).toEqual(["source-1", "source-2b", "source-3b"]);
    expect(duplicates.map((entry) => entry.reason)).toEqual([
      "Already found earlier in this search.",
      "The same person was already found for this search.",
    ]);
  });

  it("keeps a readable reason for every rejected candidate", async () => {
    const store = new FakeProviderStore();
    const persistence = new FakePersistence();
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items: [{}, {}, {}] }),
      batchState: new FakeBatchState(), persistence,
      processorOverrides: {
        async normalize() { return [candidate(1), candidate(2), candidate(3)]; },
        async qualify(candidates) {
          return candidates.map((entry, index) => index === 0
            ? { sourceKey: entry.sourceKey, status: "qualified" as const, reason: "Fits the search criteria." }
            : {
              sourceKey: entry.sourceKey,
              status: index === 1 ? "disqualified" as const : "insufficient_evidence" as const,
              reason: index === 1 ? "Not a manufacturer." : "Not enough evidence of defense work.",
            });
        },
      },
    }));
    expect(result.status).toBe("complete");
    expect(result.rejections).toEqual([
      { sourceKey: "source-2", reason: "Not a manufacturer." },
    ]);
    // An unsure lead is not rejected: it is held for the client's decision.
    expect(result.held).toEqual([
      { sourceKey: "source-3", reason: "Not enough evidence of defense work.", codes: [] },
    ]);
    // Every candidate's outcome is stored, rejections included, with its reason.
    expect(persistence.qualifications).toHaveLength(3);
    expect(persistence.qualifications.every((row) => row.reason.length > 0)).toBe(true);
  });

  it("records a reason for an email that does not verify safely", async () => {
    const store = new FakeProviderStore();
    const persistence = new FakePersistence();
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items: [{}, {}] }),
      batchState: new FakeBatchState(), persistence,
      processorOverrides: {
        async normalize() { return [candidate(1), candidate(2)]; },
        async normalizeVerification({ emails }) {
          return emails.map((entry, index) => ({
            sourceKey: entry.sourceKey, email: entry.email,
            classification: index === 0 ? "safe" as const : "risky" as const,
            providerStatusRaw: index === 0 ? "valid" : "risky",
            reason: index === 0 ? "Deliverable." : "The address looks risky to send to.",
          }));
        },
      },
    }));
    expect(result.counters.verifiedCount).toBe(1);
    expect(result.rejections).toContainEqual({
      sourceKey: "source-2", reason: "The address looks risky to send to.",
    });
    // Only the safe one is persisted as a usable lead.
    expect(persistence.verifications).toHaveLength(1);
  });
});

describe("what bounded sourcing cannot do", () => {
  it("never uploads, activates, or sends", async () => {
    const store = new FakeProviderStore();
    const persistence = new FakePersistence();
    const result = await runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store, items: [{}] }),
      batchState: new FakeBatchState(), persistence,
    }));
    expect(result.status).toBe("complete");
    // The persistence surface has no operation that could reach a sequencer at all.
    expect(Object.keys(persistence).filter((key) => /upload|send|activat|instantly/i.test(key))).toEqual([]);
    // Only Apify sourcing Actors were contacted.
    expect(store.starts.every((actor) => actor.includes("/"))).toBe(true);
    expect(store.starts.some((actor) => actor.toLowerCase().includes("instantly"))).toBe(false);
  });

  it("refuses to source for a stage the envelope never approved", async () => {
    const store = new FakeProviderStore();
    const withoutSource = envelopeDocument();
    (withoutSource.stages as Record<string, unknown>).source_leads = undefined;
    await expect(runBoundedSourcing(runOptions({
      store, apify: fakeApify({ store }),
      batchState: new FakeBatchState(), persistence: new FakePersistence(),
      envelopeValue: {
        ...envelope(),
        stages: { email_verification: envelope().stages.email_verification },
      } as SourcingEnvelope,
    }))).rejects.toThrow(/sourcing_stage_not_approved/);
    expect(store.starts).toEqual([]);
  });

  it("refuses when the campaign's lead search is not approved at all", async () => {
    const store = new FakeProviderStore();
    const options = runOptions({
      store, apify: fakeApify({ store }),
      batchState: new FakeBatchState(), persistence: new FakePersistence(),
    });
    await expect(runBoundedSourcing({
      ...options,
      allowance: async () => ({ approved: false, reason: "envelope_not_approved" }),
    })).rejects.toThrow(/has not been approved/);
    expect(store.starts).toEqual([]);
  });
});
