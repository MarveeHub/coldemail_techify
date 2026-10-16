import { describe, expect, it } from "vitest";
import * as leadUploadModule from "../../pipeline/src/instantly-lead-upload";
import {
  instantlyLeadPayloadSha256,
  materializeInstantlyLeadInput,
  uploadOneLead,
  type InstantlyOneLeadClient,
  type LeadUploadCandidate,
  type LeadUploadReceiptInput,
  type LeadUploadReviewReason,
  type LeadUploadStateClient,
} from "../../pipeline/src/instantly-lead-upload";
import type { LeadVariableContract } from "../../pipeline/src/lead-copy-materialization";
import {
  buildCreateInstantlyLeadPayload,
  InstantlyLeadApiError,
  type CreateInstantlyLeadInput,
  type InstantlyLeadIdentity,
  type InstantlyLeadLookupResult,
} from "../../pipeline/src/providers/instantly";

const campaignId = "019e2da1-4cac-7c45-9b07-5fe66e4e2d28";
const leadProviderId = "019e2da1-4cac-7c45-9b07-5fe66e4e2d29";
const otherCampaignId = "019e2da1-4cac-7c45-9b07-5fe66e4e2d30";
const leadId = "synthetic-lead-id";
const contract: LeadVariableContract = {
  greetingFallback: "Hello,",
  personalizationFallback: "Many growing operations teams are improving their processes without creating another internal project.",
  personalizationFallbackBasis: "category",
  personalizationFallbackProvenanceKey: "strategy:operations-team",
};

function candidate(overrides: Partial<LeadUploadCandidate> = {}): LeadUploadCandidate {
  return {
    campaignId: "synthetic-campaign-id",
    campaignSlug: "example-campaign",
    instantlyCampaignName: "Example Campaign",
    instantlyCampaignId: campaignId,
    lead: {
      leadId,
      normalizedEmail: "alex@example.com",
      firstName: "Alex",
      firstNameTrusted: true,
      lastName: "Morgan",
      currentCompanyName: "Example Works",
      currentJobTitle: "President",
      qualificationStatus: "qualified_cui_unknown",
      personalizationLine: "The company site describes a distributed production team.",
      personalizationBasis: "prospect_specific",
      personalizationProvenanceKey: "research:company-site",
      personalizationSourceUrl: "https://example.com/capabilities",
      personalizationSourcedAt: 1_800_000_000_000,
    },
    eligibility: { eligible: true, reason: null },
    upload: {
      state: "not_prepared",
      requestId: null,
      requestSha256: null,
      campaignId: null,
      instantlyLeadId: null,
      preparedAt: null,
      attemptedAt: null,
      uploadedAt: null,
      errorCode: null,
    },
    ...overrides,
  };
}

function currentSha(value: LeadUploadCandidate): string {
  return instantlyLeadPayloadSha256(buildCreateInstantlyLeadPayload(materializeInstantlyLeadInput(value, contract)));
}

class FakeState implements LeadUploadStateClient {
  events: string[] = [];
  preparedCalls = 0;
  attemptedCalls = 0;
  completed: LeadUploadReceiptInput[] = [];
  recovered: LeadUploadReceiptInput[] = [];
  reviewed: Array<{ reasonCode: LeadUploadReviewReason; requestId: string; requestSha256: string }> = [];
  changeEligibilityAtAttempt = false;

  constructor(public snapshot: LeadUploadCandidate) {}

  async getLeadUploadCandidate(requestedLeadId: string) {
    this.events.push("convex:get");
    if (requestedLeadId !== this.snapshot.lead.leadId) throw new Error("wrong lead");
    return this.snapshot;
  }

  async prepareLeadUpload(input: { leadId: string; requestSha256: string }) {
    this.events.push("convex:prepare");
    this.preparedCalls += 1;
    if (this.snapshot.upload.state === "uploaded") {
      return {
        status: "uploaded" as const,
        reused: true as const,
        requestId: this.snapshot.upload.requestId!,
        instantlyLeadId: this.snapshot.upload.instantlyLeadId!,
        instantlyUploadedAt: this.snapshot.upload.uploadedAt!,
      };
    }
    if (this.snapshot.upload.state === "prepared") {
      if (this.snapshot.upload.requestSha256 !== input.requestSha256) throw new Error("payload identity mismatch");
      return { status: "prepared" as const, reused: true, requestId: this.snapshot.upload.requestId! };
    }
    if (this.snapshot.upload.state !== "not_prepared") throw new Error("cannot prepare");
    const requestId = "instantly-lead-upload-v1:synthetic";
    this.snapshot.upload = {
      ...this.snapshot.upload,
      state: "prepared",
      requestId,
      requestSha256: input.requestSha256,
      campaignId,
      preparedAt: Date.now(),
    };
    return { status: "prepared" as const, reused: false, requestId };
  }

  async markLeadUploadAttempted() {
    this.events.push("convex:attempted");
    this.attemptedCalls += 1;
    if (this.changeEligibilityAtAttempt) {
      this.snapshot.eligibility = { eligible: false, reason: "lead_suppressed" };
      this.snapshot.upload.state = "needs_review";
      this.snapshot.upload.errorCode = "eligibility_changed_before_attempt";
      return { attempted: false as const, status: "needs_review" as const, reason: "eligibility_changed_before_attempt" as const };
    }
    this.snapshot.upload.state = "attempted";
    this.snapshot.upload.attemptedAt = Date.now();
    return { attempted: true as const, status: "attempted" as const, attemptedAt: this.snapshot.upload.attemptedAt };
  }

  async completeLeadUpload(input: LeadUploadReceiptInput) {
    this.events.push("convex:complete");
    this.completed.push(input);
    this.snapshot.upload.state = "uploaded";
    this.snapshot.upload.instantlyLeadId = input.instantlyLeadId;
    this.snapshot.upload.uploadedAt = Date.now();
    return { status: "uploaded" as const, reused: false, instantlyLeadId: input.instantlyLeadId, instantlyUploadedAt: this.snapshot.upload.uploadedAt };
  }

  async recoverLeadUpload(input: LeadUploadReceiptInput) {
    this.events.push("convex:recover");
    this.recovered.push(input);
    this.snapshot.upload.state = "uploaded";
    this.snapshot.upload.instantlyLeadId = input.instantlyLeadId;
    this.snapshot.upload.uploadedAt = Date.now();
    return { status: "uploaded" as const, reused: false, instantlyLeadId: input.instantlyLeadId, instantlyUploadedAt: this.snapshot.upload.uploadedAt };
  }

  async markLeadUploadNeedsReview(input: {
    requestId: string; requestSha256: string; reasonCode: LeadUploadReviewReason;
  }) {
    this.events.push("convex:review");
    this.reviewed.push(input);
    this.snapshot.upload.state = "needs_review";
    this.snapshot.upload.errorCode = input.reasonCode;
    return { status: "needs_review" as const, reused: false };
  }
}

class FakeInstantly implements InstantlyOneLeadClient {
  events: string[] = [];
  lookupCalls = 0;
  campaignCalls = 0;
  createCalls = 0;
  createdInputs: CreateInstantlyLeadInput[] = [];
  matches: InstantlyLeadLookupResult = { items: [], nextStartingAfter: null, truncated: false };
  campaign = { id: campaignId, name: "Example Campaign", status: { code: 2 } };
  createError?: unknown;
  lookupError?: unknown;

  async lookupLeadsByEmail() {
    this.events.push("instantly:lookup");
    this.lookupCalls += 1;
    if (this.lookupError) throw this.lookupError;
    return this.matches;
  }

  async getCampaign() {
    this.events.push("instantly:campaign");
    this.campaignCalls += 1;
    return this.campaign;
  }

  async createOneLead(input: CreateInstantlyLeadInput) {
    this.events.push("instantly:create");
    this.createCalls += 1;
    this.createdInputs.push(input);
    if (this.createError) throw this.createError;
    return { id: leadProviderId, email: input.email, campaignId: input.campaignId };
  }
}

async function run(snapshot = candidate(), configure?: (state: FakeState, instantly: FakeInstantly) => void) {
  const state = new FakeState(snapshot);
  const instantly = new FakeInstantly();
  configure?.(state, instantly);
  const result = await uploadOneLead({ leadId, state, instantly, variableContract: contract });
  return { result, state, instantly };
}

describe("one-lead Instantly upload orchestration", () => {
  it("uploads one canonically eligible lead and persists the exact receipt in safe order", async () => {
    const { result, state, instantly } = await run();
    expect(result).toMatchObject({ status: "uploaded", source: "created", instantlyLeadId: leadProviderId });
    expect(instantly.createCalls).toBe(1);
    expect(state.completed).toEqual([expect.objectContaining({
      leadId,
      instantlyLeadId: leadProviderId,
      remoteCampaignId: campaignId,
      remoteEmail: "alex@example.com",
    })]);
    expect(state.completed[0].requestSha256).toBe((result as { requestSha256: string }).requestSha256);
    expect([...state.events, ...instantly.events]).toEqual(expect.arrayContaining([
      "convex:get", "convex:prepare", "convex:attempted", "convex:complete",
      "instantly:lookup", "instantly:campaign", "instantly:create",
    ]));
    expect(state.events.indexOf("convex:attempted")).toBeLessThan(state.events.indexOf("convex:complete"));
  });

  it("materializes trusted identity, safe personalization, primitive variables, and persisted campaign ID", async () => {
    const { instantly } = await run();
    const input = instantly.createdInputs[0];
    expect(input).toMatchObject({
      campaignId,
      email: "alex@example.com",
      firstName: "Alex",
      firstNameTrusted: true,
      companyName: "Example Works",
      jobTitle: "President",
      personalization: "The company site describes a distributed production team.",
      customVariables: { greeting: "Hi Alex,", personalizationBasis: "prospect_specific" },
    });
    expect(JSON.stringify(buildCreateInstantlyLeadPayload(input))).not.toMatch(/{{[^{}]+}}/);
  });

  it("omits an untrusted or missing first name and uses both approved fallbacks", async () => {
    for (const firstName of ["Untrusted", null]) {
      const snapshot = candidate({
        lead: {
          ...candidate().lead,
          firstName,
          firstNameTrusted: false,
          personalizationLine: null,
          personalizationBasis: null,
          personalizationProvenanceKey: null,
          personalizationSourceUrl: null,
          personalizationSourcedAt: null,
        },
      });
      const { instantly } = await run(snapshot);
      const payload = buildCreateInstantlyLeadPayload(instantly.createdInputs[0]);
      expect(payload).not.toHaveProperty("first_name");
      expect(payload.personalization).toBe(contract.personalizationFallback);
      expect(payload.custom_variables).toEqual({ greeting: "Hello,", personalizationBasis: "category" });
      expect(JSON.stringify(payload)).not.toMatch(/{{[^{}]+}}/);
    }
  });

  it("returns an existing uploaded receipt with zero Instantly calls", async () => {
    const snapshot = candidate({ upload: {
      ...candidate().upload,
      state: "uploaded",
      requestId: "request-1",
      requestSha256: "a".repeat(64),
      campaignId,
      instantlyLeadId: leadProviderId,
      uploadedAt: 12345,
    } });
    const { result, instantly } = await run(snapshot);
    expect(result).toEqual({ status: "already_uploaded", instantlyLeadId: leadProviderId, uploadedAt: 12345 });
    expect(instantly.lookupCalls + instantly.campaignCalls + instantly.createCalls).toBe(0);
  });

  it("resumes the same prepared payload but fails closed and records review when its SHA changes", async () => {
    const resumable = candidate();
    const sha = currentSha(resumable);
    resumable.upload = { ...resumable.upload, state: "prepared", requestId: "request-1", requestSha256: sha, campaignId };
    const resumed = await run(resumable);
    expect(resumed.state.preparedCalls).toBe(1);
    expect(resumed.instantly.createCalls).toBe(1);

    const changed = candidate();
    changed.upload = { ...changed.upload, state: "prepared", requestId: "request-2", requestSha256: "f".repeat(64), campaignId };
    const blocked = await run(changed);
    expect(blocked.result).toEqual({ status: "needs_review", reason: "payload_identity_changed" });
    expect(blocked.state.reviewed).toEqual([expect.objectContaining({ reasonCode: "manual_review_required" })]);
    expect(blocked.instantly.createCalls).toBe(0);
  });

  it("recovers one exact target-campaign duplicate without marking attempted or creating", async () => {
    const { result, state, instantly } = await run(candidate(), (_state, provider) => {
      provider.matches = {
        items: [{ id: leadProviderId, email: "alex@example.com", campaignId }],
        nextStartingAfter: null,
        truncated: false,
      };
    });
    expect(result).toMatchObject({ status: "uploaded", source: "duplicate_recovery", instantlyLeadId: leadProviderId });
    expect(state.recovered).toHaveLength(1);
    expect(state.attemptedCalls).toBe(0);
    expect(instantly.createCalls).toBe(0);
  });

  it.each([
    ["another campaign", [{ id: leadProviderId, email: "alex@example.com", campaignId: otherCampaignId }], "duplicate_in_other_campaign"],
    ["multiple matches", [
      { id: leadProviderId, email: "alex@example.com", campaignId },
      { id: "019e2da1-4cac-7c45-9b07-5fe66e4e2d31", email: "alex@example.com", campaignId: otherCampaignId },
    ], "multiple_duplicate_matches"],
  ])("routes %s to durable duplicate review", async (_label, items, reason) => {
    const { result, state, instantly } = await run(candidate(), (_state, provider) => {
      provider.matches = { items, nextStartingAfter: null, truncated: false };
    });
    expect(result).toEqual({ status: "needs_review", reason });
    expect(state.reviewed[0].reasonCode).toBe("duplicate_conflict");
    expect(instantly.createCalls).toBe(0);
  });

  it("routes a malformed duplicate response to review without creation", async () => {
    const error = new InstantlyLeadApiError("malformed_response", false, "instantly_response_invalid");
    const { result, state, instantly } = await run(candidate(), (_state, provider) => { provider.lookupError = error; });
    expect(result).toEqual({ status: "needs_review", reason: "malformed_provider_response" });
    expect(state.reviewed[0].reasonCode).toBe("malformed_provider_response");
    expect(instantly.createCalls).toBe(0);
  });

  it("requires the persisted campaign identity to be PAUSED before marking attempted", async () => {
    const { result, state, instantly } = await run(candidate(), (_state, provider) => {
      provider.campaign = { id: campaignId, name: "Example Campaign", status: { code: 1 } };
    });
    expect(result).toEqual({ status: "needs_review", reason: "campaign_not_paused" });
    expect(state.attemptedCalls).toBe(0);
    expect(instantly.createCalls).toBe(0);
  });

  it("lets Convex recheck eligibility immediately before creation", async () => {
    const { result, state, instantly } = await run(candidate(), (control) => { control.changeEligibilityAtAttempt = true; });
    expect(result).toEqual({ status: "needs_review", reason: "eligibility_changed_before_attempt" });
    expect(state.attemptedCalls).toBe(1);
    expect(instantly.createCalls).toBe(0);
  });

  it("records attempted as the immediately preceding operation before create", async () => {
    const chronology: string[] = [];
    const state = new FakeState(candidate());
    const instantly = new FakeInstantly();
    const originalAttempt = state.markLeadUploadAttempted.bind(state);
    state.markLeadUploadAttempted = async (...args) => { chronology.push("attempted"); return await originalAttempt(...args); };
    const originalCreate = instantly.createOneLead.bind(instantly);
    instantly.createOneLead = async (...args) => { chronology.push("create"); return await originalCreate(...args); };
    await uploadOneLead({ leadId, state, instantly, variableContract: contract });
    expect(chronology).toEqual(["attempted", "create"]);
  });

  it.each([
    ["malformed response", new InstantlyLeadApiError("malformed_response", true, "instantly_response_invalid"), "malformed_provider_response"],
    ["timeout", new InstantlyLeadApiError("timeout", true, "instantly_timeout"), "provider_outcome_ambiguous"],
    ["connection failure", new InstantlyLeadApiError("connection_failure", true, "instantly_provider_unavailable"), "provider_outcome_ambiguous"],
    ["5xx", new InstantlyLeadApiError("provider_failure", true, "instantly_provider_unavailable", 500), "provider_outcome_ambiguous"],
    ["known rejection", new InstantlyLeadApiError("known_provider_rejection", false, "instantly_invalid_request", 422), "provider_rejected"],
  ])("routes %s after attempted to review without automatic retry", async (_label, error, reasonCode) => {
    const snapshot = candidate();
    const first = await run(snapshot, (_state, provider) => { provider.createError = error; });
    expect(first.result.status).toBe("needs_review");
    expect(first.state.reviewed[0].reasonCode).toBe(reasonCode);
    expect(first.instantly.createCalls).toBe(1);
    const secondProvider = new FakeInstantly();
    const second = await uploadOneLead({ leadId, state: first.state, instantly: secondProvider, variableContract: contract });
    expect(second.status).toBe("needs_review");
    expect(secondProvider.createCalls).toBe(0);
    expect(secondProvider.lookupCalls).toBe(0);
  });

  it("an interrupted attempted state performs lookup-only recovery and never creates again", async () => {
    const snapshot = candidate();
    const sha = currentSha(snapshot);
    snapshot.upload = {
      ...snapshot.upload,
      state: "attempted",
      requestId: "request-after-contact",
      requestSha256: sha,
      campaignId,
      attemptedAt: Date.now(),
    };
    const recovered = await run(snapshot, (_state, provider) => {
      provider.matches = { items: [{ id: leadProviderId, email: "alex@example.com", campaignId }], nextStartingAfter: null, truncated: false };
    });
    expect(recovered.result).toMatchObject({ status: "uploaded", source: "duplicate_recovery" });
    expect(recovered.instantly.createCalls).toBe(0);

    const unresolved = candidate();
    unresolved.upload = { ...snapshot.upload, state: "attempted", instantlyLeadId: null, uploadedAt: null };
    const stopped = await run(unresolved);
    expect(stopped.result).toEqual({ status: "needs_review", reason: "attempted_receipt_not_recoverable" });
    expect(stopped.instantly.createCalls).toBe(0);
  });

  it("exposes no bulk, activation, resume, send, or test-send orchestration capability", () => {
    for (const method of ["bulkUpload", "uploadMany", "activateCampaign", "resumeCampaign", "send", "sendEmail", "sendTest", "testSend"]) {
      expect((leadUploadModule as Record<string, unknown>)[method]).toBeUndefined();
    }
  });
});
