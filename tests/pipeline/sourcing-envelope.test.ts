import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertApprovedSourcingEnvelope,
  approvedSourcingProvider,
  buildSourcingApprovalRecord,
  evaluateSourcingApproval,
  explainSourcingEnvelopeError,
  loadSourcingApproval,
  loadSourcingEnvelope,
  presentSourcingEnvelope,
  presentSourcingProgress,
  sourcingApprovalPath,
  sourcingApprovalQuestion,
  canonicalJson,
  documentFingerprint,
  sourcingEnvelopeFingerprint,
  sourcingEnvelopePath,
  sourcingEnvelopeSync,
  approvedActorBuilds,
  validateSourcingEnvelope,
  SourcingEnvelopeError,
  type SourcingEnvelope,
} from "../../pipeline/src/sourcing-envelope";
import {
  sourcingEnvelopeFingerprint as serverFingerprint,
  verifySourcingEnvelopeDocument,
} from "../../convex/lib/sourcingEnvelope";
import { canonicalJson as serverCanonicalJson, sha256Hex } from "../../convex/lib/sha256";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function campaignWorkspace() {
  const root = await mkdtemp(join(tmpdir(), "techify-sourcing-"));
  directories.push(root);
  await mkdir(join(root, "leads"), { recursive: true });
  return root;
}

function provider(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider_key: "code_crafter",
    display_name: "Lead Finder",
    actor_id: "code_crafter/leads-finder",
    build_id: "0FRSVh6S4FR2DmRcR",
    max_records_per_call: 500,
    cost_ceiling_usd_per_call: 1.5,
    ...overrides,
  };
}

function envelopeDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    mode: "bounded_campaign_sourcing",
    campaign_slug: "synthetic-sourcing",
    environment: "development",
    search_description: "US defense manufacturers, 20-300 staff, owner or general manager",
    company_shortlist: {
      research_method: "Federal award records cross-checked against company websites",
      companies: [{
        company_name: "Example Manufacturing",
        company_domain: "example-manufacturing.com",
        fit_summary: "US manufacturer with documented defense work.",
        evidence: [{
          source_name: "Example award record",
          source_url: "https://example.gov/awards/example-manufacturing",
          observed_at: "2026-09-21T12:00:00.000Z",
        }],
      }],
    },
    limits: {
      max_total_candidates: 1_000,
      max_total_leads: 200,
      max_total_usd: 25,
      max_provider_dispatches: 40,
    },
    fallbacks_allowed: false,
    safety: {
      lead_upload_authorized: false,
      campaign_activation_authorized: false,
      sending_authorized: false,
    },
    stages: {
      source_leads: { record_limit: 500, preferred: provider() },
      email_verification: {
        record_limit: 200,
        preferred: provider({
          provider_key: "million",
          display_name: "Email Verifier",
          actor_id: "account56/email-verifier",
          build_id: "65hd7pro94QewYDPa",
          max_records_per_call: 200,
          cost_ceiling_usd_per_call: 1,
        }),
      },
    },
    ...overrides,
  };
}

function expectCode(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SourcingEnvelopeError);
    expect((error as SourcingEnvelopeError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code} to be thrown`);
}

function envelope(overrides: Record<string, unknown> = {}): SourcingEnvelope {
  return validateSourcingEnvelope(envelopeDocument(overrides));
}

async function approve(root: string, value: SourcingEnvelope, statement = "Yes, go ahead with that search."): Promise<void> {
  const record = buildSourcingApprovalRecord({
    envelope: value,
    approvalStatement: statement,
    approvedAt: new Date("2026-09-15T12:00:00.000Z"),
  });
  await writeFile(sourcingApprovalPath(root), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

describe("sourcing envelope validation", () => {
  it("accepts a filter-only v2 contract on both sides and binds its query to the approval", () => {
    const { company_shortlist: _legacy, ...base } = envelopeDocument();
    const document = {
      ...base,
      schema_version: 2,
      source_criteria_sha256: documentFingerprint({
        contact_location: ["united states"],
        company_industry: ["marketing & advertising"],
      }),
      stages: {
        ...base.stages as Record<string, unknown>,
        email_verification: {
          record_limit: 200,
          preferred: provider({
            provider_key: "million", display_name: "Email Verifier", actor_id: "account56/email-verifier",
            build_id: "65hd7pro94QewYDPa", max_records_per_call: 200,
            cost_ceiling_usd_per_call: 1,
          }),
        },
      },
    };
    const local = validateSourcingEnvelope(document);
    const server = verifySourcingEnvelopeDocument(document);
    expect(local.schemaVersion).toBe(2);
    expect(local.companyShortlist).toBeUndefined();
    expect(local.sourceCriteriaSha256).toBe(document.source_criteria_sha256);
    expect(server.fingerprint).toBe(sourcingEnvelopeFingerprint(local));
    const withObsoleteTier = structuredClone(document);
    (withObsoleteTier.stages.email_verification as { preferred: Record<string, unknown> }).preferred.pricing_tier = "BRONZE";
    expectCode(() => validateSourcingEnvelope(withObsoleteTier), "sourcing_provider_invalid");
    expect(() => verifySourcingEnvelopeDocument(withObsoleteTier)).toThrow();

    const approval = buildSourcingApprovalRecord({
      envelope: local, approvalStatement: "Use these filters only.",
      approvedAt: new Date("2026-09-23T12:00:00.000Z"),
    });
    expect(evaluateSourcingApproval(local, approval).status).toBe("approved");
    expect(() => verifySourcingEnvelopeDocument({ ...document, company_shortlist: _legacy })).toThrow();
    expectCode(() => validateSourcingEnvelope({ ...document, company_shortlist: _legacy }),
      "sourcing_filter_contract_invalid");
    expectCode(() => validateSourcingEnvelope({ ...document, source_criteria_sha256: undefined }),
      "sourcing_filter_contract_invalid");
    expectCode(() => validateSourcingEnvelope({ ...envelopeDocument(), source_criteria_sha256: document.source_criteria_sha256 }),
      "sourcing_filter_contract_invalid");
  });

  it("accepts a complete bounded envelope and exposes its approved ceilings", () => {
    const parsed = envelope();
    expect(parsed.limits).toEqual({
      maxTotalCandidates: 1_000, maxTotalLeads: 200, maxTotalUsd: 25, maxProviderDispatches: 40,
    });
    expect(approvedActorBuilds(parsed)).toEqual([
      { actorId: "account56/email-verifier", buildId: "65hd7pro94QewYDPa" },
      { actorId: "code_crafter/leads-finder", buildId: "0FRSVh6S4FR2DmRcR" },
    ]);
  });

  it("hashes and canonicalizes exactly as node does", () => {
    // The server carries its own SHA-256 because a Convex transaction cannot depend on
    // platform crypto. This is what makes relying on it safe: over a wide spread of
    // shapes it agrees with node, byte for byte.
    const shapes: unknown[] = [
      "", "a", "hello world", "£ and 😀 and \u0000", "\ud83d\ude00",
      0, -1, 1.5, true, false, null, [],
      { a: 1 }, { b: [1, 2, { c: "d" }] },
      envelopeDocument(),
      envelopeDocument({ search_description: "x".repeat(900) }),
      Array.from({ length: 300 }, (_, index) => ({ index, name: `name-${index}` })),
    ];
    for (const shape of shapes) {
      expect(serverCanonicalJson(shape)).toBe(canonicalJson(shape));
      const text = canonicalJson(shape);
      expect(sha256Hex(text)).toBe(createHash("sha256").update(text).digest("hex"));
    }
  });

  it("computes the same identity the server computes", () => {
    // The whole trust fix rests on this: the pipeline and the server must agree on an
    // envelope's identity from the same document, without sharing an implementation.
    for (const document of [
      envelopeDocument(),
      envelopeDocument({ search_description: "Something else entirely" }),
      envelopeDocument({ stages: {
        source_leads: { record_limit: 500, preferred: provider(), fallbacks: [] },
      } }),
    ]) {
      expect(documentFingerprint(document)).toBe(serverFingerprint(document));
    }
  });

  it("agrees with the server on which documents are valid at all", () => {
    // Both sides must accept and refuse the same documents, or an envelope could be
    // approved locally and then refused when it reached the server.
    expect(() => verifySourcingEnvelopeDocument(envelopeDocument())).not.toThrow();
    const bad: Array<Record<string, unknown>> = [
      envelopeDocument({ stages: { source_leads: { record_limit: 10, preferred: provider({ build_id: "latest", max_records_per_call: 10 }) } } }),
      envelopeDocument({ safety: { lead_upload_authorized: true, campaign_activation_authorized: false, sending_authorized: false } }),
      { ...envelopeDocument(), unexpected_field: 1 },
    ];
    for (const document of bad) {
      expect(() => validateSourcingEnvelope(document)).toThrow();
      expect(() => verifySourcingEnvelopeDocument(document)).toThrow();
    }
  });

  it("sends the server evidence rather than ceilings", () => {
    // The sync payload is deliberately just the document and the approval. Sending a
    // number would be sending something the server would have to believe.
    const parsed = envelope();
    const approval = buildSourcingApprovalRecord({
      envelope: parsed, approvalStatement: "Yes.", approvedAt: new Date("2026-09-15T12:00:00.000Z"),
    });
    const sync = sourcingEnvelopeSync(parsed, approval);
    expect(Object.keys(sync).sort()).toEqual(["approvalRecord", "envelopeDocument"]);
    expect(sync.envelopeDocument).toEqual(envelopeDocument());
  });

  it("refuses to synchronize an approval that does not cover the envelope", () => {
    const approval = buildSourcingApprovalRecord({
      envelope: envelope(), approvalStatement: "Yes.", approvedAt: new Date("2026-09-15T12:00:00.000Z"),
    });
    const widened = envelope({
      limits: { max_total_candidates: 9_000, max_total_leads: 200, max_total_usd: 25, max_provider_dispatches: 40 },
    });
    expectCode(() => sourcingEnvelopeSync(widened, approval), "sourcing_approval_stale");
  });

  it("refuses an Actor that is not in the reviewed provider registry", () => {
    expectCode(
      () => envelope({
        stages: {
          source_leads: { record_limit: 10, preferred: provider({ provider_key: "not_reviewed" }) },
        },
      }),
      "sourcing_provider_not_allowlisted",
    );
  });

  it("refuses a provider placed on a stage it does not serve", () => {
    expectCode(
      () => envelope({
        stages: {
          source_leads: {
            record_limit: 10,
            preferred: provider({
              provider_key: "million", actor_id: "account56/email-verifier", build_id: "65hd7pro94QewYDPa",
              max_records_per_call: 10,
            }),
          },
        },
      }),
      "sourcing_provider_stage_mismatch",
    );
  });

  it("refuses an Actor identifier that disagrees with the registry", () => {
    expectCode(
      () => envelope({ stages: { source_leads: { record_limit: 10, preferred: provider({ actor_id: "someone/else", max_records_per_call: 10 }) } } }),
      "sourcing_provider_actor_mismatch",
    );
  });

  it("refuses a floating build tag so an approved envelope cannot drift to latest", () => {
    for (const tag of ["latest", "beta", "LATEST"]) {
      expectCode(
        () => envelope({ stages: { source_leads: { record_limit: 10, preferred: provider({ build_id: tag, max_records_per_call: 10 }) } } }),
        "sourcing_provider_build_not_pinned",
      );
    }
  });

  it("accepts the inert backup fields older approvals carry and refuses any backup service", () => {
    // Backup services were removed. Approved envelopes written before then still load.
    expect(() => validateSourcingEnvelope(envelopeDocument({ stages: {
      source_leads: { record_limit: 500, preferred: provider({ substitution_authorized: false }), fallbacks: [] },
    } }))).not.toThrow();
    for (const document of [
      envelopeDocument({ fallbacks_allowed: true }),
      envelopeDocument({ stages: { source_leads: { record_limit: 500, preferred: provider({ substitution_authorized: true }) } } }),
      envelopeDocument({ stages: { source_leads: { record_limit: 500, preferred: provider(), fallbacks: [provider()] } } }),
    ]) {
      expectCode(() => validateSourcingEnvelope(document), "sourcing_backup_services_removed");
    }
    // A new envelope still has to carry the setting, so say what is missing.
    expectCode(() => validateSourcingEnvelope(envelopeDocument({ fallbacks_allowed: undefined })),
      "sourcing_backup_setting_missing");
  });

  it("refuses an envelope that claims upload, activation or sending permission", () => {
    expectCode(
      () => envelope({ safety: { lead_upload_authorized: true, campaign_activation_authorized: false, sending_authorized: false } }),
      "sourcing_safety_lead_upload_invalid",
    );
    expectCode(
      () => envelope({ safety: { lead_upload_authorized: false, campaign_activation_authorized: true, sending_authorized: false } }),
      "sourcing_safety_activation_invalid",
    );
    expectCode(
      () => envelope({ safety: { lead_upload_authorized: false, campaign_activation_authorized: false, sending_authorized: true } }),
      "sourcing_safety_sending_invalid",
    );
  });

  it("refuses a per-call ceiling larger than the whole envelope", () => {
    expectCode(
      () => envelope({
        limits: { max_total_candidates: 10, max_total_leads: 5, max_total_usd: 1, max_provider_dispatches: 3 },
        stages: { source_leads: { record_limit: 10, preferred: provider({ max_records_per_call: 10, cost_ceiling_usd_per_call: 2 }) } },
      }),
      "sourcing_provider_ceiling_exceeds_envelope",
    );
  });

  it("refuses an envelope with no sourcing stage at all", () => {
    expectCode(
      () => envelope({ stages: { email_verification: { record_limit: 5, preferred: provider({ provider_key: "million", actor_id: "account56/email-verifier", build_id: "65hd7pro94QewYDPa", max_records_per_call: 5, cost_ceiling_usd_per_call: 1 }) } } }),
      "sourcing_source_stage_missing",
    );
  });
});

describe("approved provider gating", () => {
  it("permits only a provider the envelope actually approved for that stage", () => {
    const parsed = envelope();
    expect(approvedSourcingProvider(parsed, "source_leads", "code_crafter").buildId).toBe("0FRSVh6S4FR2DmRcR");
    expectCode(() => approvedSourcingProvider(parsed, "source_leads", "harvest"), "sourcing_provider_not_approved");
  });

  it("refuses every provider for a stage the envelope omitted", () => {
    const parsed = envelope();
    expect(parsed.stages.employment_validation).toBeUndefined();
    expectCode(() => approvedSourcingProvider(parsed, "employment_validation", "harvest"), "sourcing_stage_not_approved");
  });

  it("persists an approval that is read back from disk as approved", async () => {
    const root = await campaignWorkspace();
    await writeFile(sourcingEnvelopePath(root), JSON.stringify(envelopeDocument()), "utf8");
    const parsed = await loadSourcingEnvelope(sourcingEnvelopePath(root));
    await approve(root, parsed);

    const evaluated = evaluateSourcingApproval(parsed, await loadSourcingApproval(sourcingApprovalPath(root)));
    expect(evaluated.status).toBe("approved");
    expect(evaluated.status === "approved" && evaluated.record.approval_statement)
      .toBe("Yes, go ahead with that search.");
    expect(evaluated.status === "approved" && evaluated.record.max_total_usd).toBe(25);
  });

  it("treats a missing approval as unapproved rather than as permission", async () => {
    const root = await campaignWorkspace();
    const parsed = envelope();
    const evaluated = evaluateSourcingApproval(parsed, await loadSourcingApproval(sourcingApprovalPath(root)));
    expect(evaluated.status).toBe("missing");
    expect(() => assertApprovedSourcingEnvelope(parsed, null)).toThrow(SourcingEnvelopeError);
  });

  it("treats an unreadable approval record as ambiguous, never as absent", async () => {
    const root = await campaignWorkspace();
    await writeFile(sourcingApprovalPath(root), "{ not json", "utf8");
    const evaluated = evaluateSourcingApproval(envelope(), await loadSourcingApproval(sourcingApprovalPath(root)));
    expect(evaluated.status).toBe("ambiguous");
  });

  it("refuses an approval recorded for a different campaign", async () => {
    const root = await campaignWorkspace();
    await approve(root, envelope({ campaign_slug: "other-campaign" }));
    const evaluated = evaluateSourcingApproval(envelope(), await loadSourcingApproval(sourcingApprovalPath(root)));
    expect(evaluated.status).toBe("ambiguous");
  });
});

describe("approval invalidation", () => {
  const widenings: Array<[string, Record<string, unknown>]> = [
    ["a larger candidate ceiling", { limits: { max_total_candidates: 5_000, max_total_leads: 200, max_total_usd: 25, max_provider_dispatches: 40 } }],
    ["a larger money ceiling", { limits: { max_total_candidates: 1_000, max_total_leads: 200, max_total_usd: 50, max_provider_dispatches: 40 } }],
    ["a larger lead ceiling", { limits: { max_total_candidates: 1_000, max_total_leads: 900, max_total_usd: 25, max_provider_dispatches: 40 } }],
    ["more provider calls", { limits: { max_total_candidates: 1_000, max_total_leads: 200, max_total_usd: 25, max_provider_dispatches: 400 } }],
    ["a different search description", { search_description: "Anyone at any company anywhere" }],
    ["a different environment", { environment: "production" }],
  ];

  for (const [label, overrides] of widenings) {
    it(`invalidates the approval after ${label}`, async () => {
      const root = await campaignWorkspace();
      const approved = envelope();
      await approve(root, approved);
      const changed = envelope(overrides);
      expect(sourcingEnvelopeFingerprint(changed)).not.toBe(sourcingEnvelopeFingerprint(approved));
      const evaluated = evaluateSourcingApproval(changed, await loadSourcingApproval(sourcingApprovalPath(root)));
      expect(evaluated.status).toBe("stale");
    });
  }

  it("invalidates the approval when an Actor build is moved", async () => {
    const root = await campaignWorkspace();
    await approve(root, envelope());
    const moved = envelope({
      stages: {
        source_leads: { record_limit: 500, preferred: provider({ build_id: "AAAAAAAAAAAAAAAAA" }) },
        email_verification: {
          record_limit: 200,
          preferred: provider({
            provider_key: "million", display_name: "Email Verifier", actor_id: "account56/email-verifier",
            build_id: "65hd7pro94QewYDPa", max_records_per_call: 200, cost_ceiling_usd_per_call: 1,
          }),
        },
      },
    });
    const evaluated = evaluateSourcingApproval(moved, await loadSourcingApproval(sourcingApprovalPath(root)));
    expect(evaluated.status).toBe("stale");
  });

  it("invalidates the approval when a per-call cost ceiling is raised", async () => {
    const root = await campaignWorkspace();
    await approve(root, envelope());
    const raised = envelope({
      stages: {
        source_leads: { record_limit: 500, preferred: provider({ cost_ceiling_usd_per_call: 5 }) },
        email_verification: {
          record_limit: 200,
          preferred: provider({
            provider_key: "million", display_name: "Email Verifier", actor_id: "account56/email-verifier",
            build_id: "65hd7pro94QewYDPa", max_records_per_call: 200, cost_ceiling_usd_per_call: 1,
          }),
        },
      },
    });
    expect(evaluateSourcingApproval(raised, await loadSourcingApproval(sourcingApprovalPath(root))).status).toBe("stale");
  });

  it("refuses to build an approval record without the client's own wording", () => {
    expectCode(
      () => buildSourcingApprovalRecord({ envelope: envelope(), approvalStatement: "   ", approvedAt: new Date() }),
      "sourcing_approval_statement_missing",
    );
  });
});

describe("client-facing presentation", () => {
  it("shows the bounds and the separation of decisions without exposing any internals", () => {
    const lines = presentSourcingEnvelope(envelope()).join("\n");
    expect(lines).toContain("Most leads we will look at: 1,000");
    expect(lines).toContain("Most this can cost in total: $25.00");
    expect(lines).toContain("Lead search service: Lead Finder");
    expect(lines).toContain("Researched companies approved for this search: 1");
    expect(lines).toContain("Federal award records cross-checked against company websites");
    expect(lines).toContain("no email will be sent");
    // Nothing a client would have to be technical to read.
    for (const leak of [
      "code_crafter", "million", "0FRSVh6S4FR2DmRcR", "65hd7pro94QewYDPa", "sha256",
      "source_leads", "email_verification", "json", "schema_version", "actor",
    ]) {
      expect(lines.toLowerCase()).not.toContain(leak.toLowerCase());
    }
  });

  it("names both money and volume in the approval question", () => {
    expect(sourcingApprovalQuestion(envelope())).toBe(
      "Do you approve this lead search, up to 1,000 leads and $25.00 total?",
    );
  });

  it("reports batch progress in money and counts, with no internals", () => {
    const lines = presentSourcingProgress({
      status: "stopped",
      reason: "The approved number of leads for this campaign has been reached.",
      candidatesFound: 412, duplicatesRemoved: 19, usableLeads: 87, safeCompanies: 61, rejectedCount: 306,
      approvedTotalUsd: 25, usedUsd: 4.37,
    }).join("\n");
    expect(lines).toContain("Leads looked at: 412");
    expect(lines).toContain("People with a safe work email: 87");
    expect(lines).toContain("Distinct companies with a safe contact in this batch: 61");
    expect(lines).toContain("Spent so far: $4.37 of the $25.00 you approved");
    expect(lines).toContain("Still available: $20.63");
    expect(lines).toContain("The approved number of leads for this campaign has been reached.");
    expect(lines).toContain("no email has been sent");
    for (const leak of [
      "sha", "fingerprint", "actor", "build", "json", "schema", "source_leads",
      "code_crafter", "million", "providerRun", "dataset", "convex", "batchKey",
    ]) {
      expect(lines.toLowerCase()).not.toContain(leak.toLowerCase());
    }
  });

  it("says plainly when a batch is still running", () => {
    const lines = presentSourcingProgress({
      status: "in_progress", candidatesFound: 0, duplicatesRemoved: 0, usableLeads: 0,
      rejectedCount: 0, approvedTotalUsd: 25, usedUsd: 2,
    }).join("\n");
    expect(lines).toContain("still running");
    expect(lines).toContain("Still available: $23.00");
    expect(lines).toContain("Nothing has been uploaded");
  });

  it("translates every refusal into plain wording rather than a code", () => {
    expect(explainSourcingEnvelopeError("sourcing_envelope_missing"))
      .toBe("The limits for this campaign's lead search haven't been set up yet.");
    // An unmapped code still never leaks the code itself.
    const unmapped = explainSourcingEnvelopeError("sourcing_some_future_code");
    expect(unmapped).not.toContain("sourcing_");
    expect(unmapped.length).toBeGreaterThan(20);
  });
});

describe("approving a smaller search first, then more later", () => {
  /**
   * Clients do not have to approve the whole campaign's sourcing in one go. They can say
   * "start with 50 leads" or "no more than $5", let that run, and decide later whether to go
   * further. What must never happen is an earlier, smaller approval quietly covering a larger
   * envelope, so these are the tests that a staged approval stays staged.
   */
  const small = { limits: { max_total_candidates: 100, max_total_leads: 50, max_total_usd: 5, max_provider_dispatches: 10 } };

  it("accepts a deliberately small first envelope", async () => {
    const root = await campaignWorkspace();
    const first = envelope(small);
    await approve(root, first);

    const evaluated = evaluateSourcingApproval(first, await loadSourcingApproval(sourcingApprovalPath(root)));
    expect(evaluated.status).toBe("approved");
  });

  it("refuses to let that approval cover a later, larger search", async () => {
    const root = await campaignWorkspace();
    await approve(root, envelope(small));

    // The client now wants more leads and more budget. That is a new decision.
    const larger = envelope({ limits: { max_total_candidates: 500, max_total_leads: 250, max_total_usd: 40, max_provider_dispatches: 40 } });
    const evaluated = evaluateSourcingApproval(larger, await loadSourcingApproval(sourcingApprovalPath(root)));

    expect(evaluated.status).toBe("stale");
    if (evaluated.status === "stale") {
      expect(evaluated.reason).toMatch(/no longer covers|changed/i);
    }
  });

  it("requires a fresh approval even when the client asks for less", async () => {
    const root = await campaignWorkspace();
    await approve(root, envelope());

    // Narrowing is still a different envelope, and is still the client's decision to restate.
    const narrowed = envelope(small);
    expect(evaluateSourcingApproval(narrowed, await loadSourcingApproval(sourcingApprovalPath(root))).status)
      .toBe("stale");
  });

  it("lets the client approve the new limits and carry on", async () => {
    const root = await campaignWorkspace();
    await approve(root, envelope(small));
    const larger = envelope({ limits: { max_total_candidates: 500, max_total_leads: 250, max_total_usd: 40, max_provider_dispatches: 40 } });

    // A second, explicit approval of the revised limits replaces the first.
    await approve(root, larger);

    expect(evaluateSourcingApproval(larger, await loadSourcingApproval(sourcingApprovalPath(root))).status)
      .toBe("approved");
    // And the superseded envelope is no longer the approved one.
    expect(evaluateSourcingApproval(envelope(small), await loadSourcingApproval(sourcingApprovalPath(root))).status)
      .toBe("stale");
  });
});

describe("weekly spending limit", () => {
  const weeklyLimits = (weekly: number) => ({
    limits: { max_total_candidates: 1_000, max_total_leads: 200, max_total_usd: 25, max_provider_dispatches: 40, max_usd_per_7_days: weekly },
  });

  it("accepts a weekly limit inside the total, on both sides, and shows it to the client", () => {
    const value = envelope(weeklyLimits(10));
    expect(value.limits.maxUsdPer7Days).toBe(10);
    expect(verifySourcingEnvelopeDocument(envelopeDocument(weeklyLimits(10))).maxCostPer7DaysMicroUsd).toBe(10_000_000);
    expect(presentSourcingEnvelope(value).join("\n")).toContain("Most this can cost in any 7 days: $10.00");
    expect(sourcingApprovalQuestion(value)).toContain("at most $10.00 in any 7 days");
  });

  it("restates the weekly limit in the approval and reads it back", async () => {
    const root = await campaignWorkspace();
    const value = envelope(weeklyLimits(10));
    await approve(root, value);
    const record = assertApprovedSourcingEnvelope(value, await loadSourcingApproval(sourcingApprovalPath(root)));
    expect(record.max_usd_per_7_days).toBe(10);
  });

  it("refuses a weekly limit above the total or too small for one full batch", () => {
    expectCode(() => envelope(weeklyLimits(30)), "sourcing_weekly_limit_invalid");
    // The two stages cost at most $1.50 + $1.00 per batch.
    expectCode(() => envelope(weeklyLimits(2)), "sourcing_weekly_limit_invalid");
    expect(() => verifySourcingEnvelopeDocument(envelopeDocument(weeklyLimits(2)))).toThrow(/weekly cost limit/);
  });

  it("keeps an envelope without a weekly limit exactly as it was", () => {
    const value = envelope();
    expect(value.limits.maxUsdPer7Days).toBeUndefined();
    expect(buildSourcingApprovalRecord({ envelope: value, approvalStatement: "yes", approvedAt: new Date() }))
      .not.toHaveProperty("max_usd_per_7_days");
  });

  it("reports the last 7 days' spending when the search has a weekly limit", () => {
    const lines = presentSourcingProgress({
      status: "complete", candidatesFound: 100, duplicatesRemoved: 0, usableLeads: 29, rejectedCount: 70,
      approvedTotalUsd: 180, usedUsd: 3, weeklyLimitUsd: 45, weeklyUsedUsd: 3,
    }).join("\n");
    expect(lines).toContain("Spent in the last 7 days: $3.00 of the $45.00 weekly limit");
  });
});
