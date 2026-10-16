import { beforeEach, describe, expect, it } from "vitest";
import { makeFunctionReference } from "convex/server";
import { testDb } from "./helpers";
import { canonicalJson, sha256Hex } from "../../convex/lib/sha256";
import { PROVIDER_REGISTRY as SERVER_REGISTRY } from "../../convex/lib/providerRegistry";
import {
  verifySourcingApproval,
  verifySourcingEnvelopeDocument,
  sourcingEnvelopeFingerprint,
} from "../../convex/lib/sourcingEnvelope";

/**
 * The trust gap, closed.
 *
 * The server used to be told an envelope's fingerprint and its ceilings and believe both,
 * so a caller could invent a fingerprint, attach wider numbers to it, and be obeyed. What
 * is pinned here is that the server now computes the identity itself, validates the
 * document against its own reviewed Actor list, and reads every ceiling out of the document
 * it verified — so there is no number left for a caller to overstate.
 */

const sync = makeFunctionReference<"mutation">("pipeline:syncSourcingEnvelope");
const start = makeFunctionReference<"mutation">("pipeline:start");
const prepare = makeFunctionReference<"mutation">("pipeline:prepareProviderRequest");
const allowance = makeFunctionReference<"query">("pipeline:sourcingAllowance");

const serviceToken = "synthetic-verification-service-token";
const environment = "development" as const;
const campaignSlug = "synthetic-verified";

function envelopeDocument(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    mode: "bounded_campaign_sourcing",
    campaign_slug: campaignSlug,
    environment,
    search_description: "US defense manufacturers, owner or general manager",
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
    limits: { max_total_candidates: 40, max_total_leads: 20, max_total_usd: 2, max_provider_dispatches: 4 },
    fallbacks_allowed: false,
    safety: { lead_upload_authorized: false, campaign_activation_authorized: false, sending_authorized: false },
    stages: {
      source_leads: {
        record_limit: 10,
        preferred: {
          provider_key: "code_crafter", display_name: "Lead Finder",
          actor_id: "code_crafter/leads-finder", build_id: "0FRSVh6S4FR2DmRcR",
          max_records_per_call: 10, cost_ceiling_usd_per_call: 0.5,
        },
      },
    },
    ...overrides,
  };
}

/** The approval record the client-facing flow writes, built the same way the CLI does. */
function approvalRecord(document: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  const limits = document.limits as Record<string, number>;
  return {
    schema_version: 1,
    campaign_slug: document.campaign_slug,
    envelope_sha256: sourcingEnvelopeFingerprint(document),
    approved_at: "2026-09-15T12:00:00.000Z",
    approval_statement: "Yes, go ahead with that search.",
    max_total_candidates: limits.max_total_candidates,
    max_total_leads: limits.max_total_leads,
    max_total_usd: limits.max_total_usd,
    max_provider_dispatches: limits.max_provider_dispatches,
    fallbacks_allowed: document.fallbacks_allowed,
    ...overrides,
  };
}

async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String(error);
  }
  throw new Error("expected the request to be refused");
}

describe("the server's own hash", () => {
  // The check against node's own SHA-256 lives in tests/pipeline/sourcing-envelope.test.ts,
  // because Convex code runs without Node built-ins and this tsconfig keeps that boundary.
  it("produces known digests for known inputs", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(canonicalJson(envelopeDocument()))).toMatch(/^[a-f0-9]{64}$/);
  });

  it("canonicalizes independently of key order and formatting", () => {
    const document = envelopeDocument();
    const reordered = JSON.parse(JSON.stringify(document)) as Record<string, unknown>;
    const rebuilt = Object.fromEntries(Object.entries(reordered).reverse());
    expect(sourcingEnvelopeFingerprint(rebuilt)).toBe(sourcingEnvelopeFingerprint(document));
  });

  it("changes when any value changes", () => {
    const base = sourcingEnvelopeFingerprint(envelopeDocument());
    const variants = [
      envelopeDocument({ search_description: "Anyone anywhere" }),
      envelopeDocument({
        company_shortlist: {
          ...(envelopeDocument().company_shortlist as Record<string, unknown>),
          companies: [{
            company_name: "Different Company",
            company_domain: "different.example",
            fit_summary: "Different approved company.",
            evidence: [{
              source_name: "Different source",
              source_url: "https://example.gov/awards/different",
              observed_at: "2026-09-21T12:00:00.000Z",
            }],
          }],
        },
      }),
      envelopeDocument({ limits: { max_total_candidates: 41, max_total_leads: 20, max_total_usd: 2, max_provider_dispatches: 4 } }),
      envelopeDocument({ fallbacks_allowed: true }),
    ];
    for (const variant of variants) {
      expect(sourcingEnvelopeFingerprint(variant)).not.toBe(base);
    }
  });
});

describe("the reviewed Actor list is the same on both sides", () => {
  it("names exactly the Actors the pipeline registry names", async () => {
    // Imported lazily: the pipeline registry has no Node dependency, so this one import is
    // safe here and is what stops the two allowlists drifting apart.
    const { PROVIDER_REGISTRY: PIPELINE_REGISTRY } = await import("../../pipeline/src/providers/registry");
    expect(Object.keys(SERVER_REGISTRY).sort()).toEqual(Object.keys(PIPELINE_REGISTRY).sort());
    for (const [key, entry] of Object.entries(PIPELINE_REGISTRY)) {
      expect(SERVER_REGISTRY[key]).toEqual({ stage: entry.stage, actorId: entry.actorId });
    }
  });
});

describe("document verification", () => {
  it("derives every ceiling from the document rather than from an argument", () => {
    const verified = verifySourcingEnvelopeDocument(envelopeDocument());
    expect(verified.maxTotalCostMicroUsd).toBe(2_000_000);
    expect(verified.maxTotalCandidates).toBe(40);
    expect(verified.maxTotalLeads).toBe(20);
    expect(verified.maxProviderDispatches).toBe(4);
    expect(verified.providers.map((entry) => entry.actorId)).toEqual(["code_crafter/leads-finder"]);
  });

  it("refuses company research without evidence and duplicated domains", () => {
    const base = envelopeDocument().company_shortlist as Record<string, unknown>;
    const company = (base.companies as Array<Record<string, unknown>>)[0];
    expect(() => verifySourcingEnvelopeDocument(envelopeDocument({
      company_shortlist: { ...base, companies: [{ ...company, evidence: [] }] },
    }))).toThrow(/evidence is missing/);
    expect(() => verifySourcingEnvelopeDocument(envelopeDocument({
      company_shortlist: { ...base, companies: [company, { ...company, company_name: "Duplicate" }] },
    }))).toThrow(/domains are duplicated/);
  });

  it("refuses an unreviewed Actor, a floating build, and an unauthorized backup", () => {
    const stage = (preferred: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      stages: { source_leads: { record_limit: 10, preferred, ...extra } },
    });
    const preferred = (envelopeDocument().stages as Record<string, { preferred: Record<string, unknown> }>)
      .source_leads.preferred;
    expect(() => verifySourcingEnvelopeDocument(envelopeDocument(
      stage({ ...preferred, provider_key: "unknown_vendor" }),
    ))).toThrow(/not a reviewed service/);
    expect(() => verifySourcingEnvelopeDocument(envelopeDocument(
      stage({ ...preferred, build_id: "latest" }),
    ))).toThrow(/exact fixed version/);
    expect(() => verifySourcingEnvelopeDocument(envelopeDocument({
      ...stage(preferred, {
        fallbacks: [{
          provider_key: "harvest", display_name: "Backup", actor_id: "harvestapi/linkedin-profile-search",
          build_id: "U7RnmsWk0jAlUuhc5", max_records_per_call: 10, cost_ceiling_usd_per_call: 0.5,
        }],
      }),
    }))).toThrow(/backup services are no longer supported/);
    expect(() => verifySourcingEnvelopeDocument({ ...envelopeDocument(), fallbacks_allowed: true }))
      .toThrow(/backup setting must be false/);
  });

  it("refuses a document carrying fields no rule checks", () => {
    // Otherwise unreviewed content could ride inside an approved envelope, changing its
    // fingerprint but passing no check.
    expect(() => verifySourcingEnvelopeDocument({ ...envelopeDocument(), extra_permission: true }))
      .toThrow(/unexpected fields/);
  });

  it("refuses a document claiming upload, activation or sending permission", () => {
    for (const key of ["lead_upload_authorized", "campaign_activation_authorized", "sending_authorized"]) {
      expect(() => verifySourcingEnvelopeDocument(envelopeDocument({
        safety: {
          lead_upload_authorized: false, campaign_activation_authorized: false,
          sending_authorized: false, [key]: true,
        },
      }))).toThrow(/never grants it/);
    }
  });
});

describe("approval verification", () => {
  it("accepts an approval that covers the document exactly", () => {
    const document = envelopeDocument();
    const verified = verifySourcingEnvelopeDocument(document);
    expect(verifySourcingApproval(approvalRecord(document), verified).approvalStatement)
      .toBe("Yes, go ahead with that search.");
  });

  it("refuses an approval whose reference points at different limits", () => {
    const verified = verifySourcingEnvelopeDocument(envelopeDocument());
    const stale = approvalRecord(envelopeDocument({
      limits: { max_total_candidates: 999, max_total_leads: 20, max_total_usd: 2, max_provider_dispatches: 4 },
    }));
    expect(() => verifySourcingApproval(stale, verified)).toThrow(/they changed after it was given/);
  });

  it("refuses an approval that restates limits its own reference does not carry", () => {
    // The shape a tampered record takes: the right fingerprint, wider numbers beside it.
    const document = envelopeDocument();
    const verified = verifySourcingEnvelopeDocument(document);
    expect(() => verifySourcingApproval(
      approvalRecord(document, { max_total_usd: 500 }), verified,
    )).toThrow(/different limits/);
    expect(() => verifySourcingApproval(
      approvalRecord(document, { max_total_candidates: 100_000 }), verified,
    )).toThrow(/different limits/);
  });
});

describe("the fabricated envelope no longer works", () => {
  beforeEach(() => {
    process.env.PIPELINE_SERVICE_TOKEN = serviceToken;
  });

  it("refuses a fabricated fingerprint with wider limits attached", async () => {
    const t = testDb();
    // Exactly the old attack: a plausible fingerprint and generous numbers. There is now
    // nowhere to put the numbers, and the fingerprint must equal the document's own hash.
    const document = envelopeDocument();
    const forged = approvalRecord(document, {
      envelope_sha256: "f".repeat(64),
      max_total_usd: 10_000,
      max_total_candidates: 999_999,
    });
    const message = await refusal(() => t.mutation(sync, {
      serviceToken, campaignSlug, environment, envelopeDocument: document, approvalRecord: forged,
    }));
    expect(message).toMatch(/does not cover these limits|different limits/);
    const campaigns = await t.run(async (ctx: any) => await ctx.db.query("campaigns").collect());
    expect(campaigns[0]?.sourcingEnvelopeSha256).toBeUndefined();
  });

  it("stores only ceilings the document itself carries", async () => {
    const t = testDb();
    const document = envelopeDocument();
    const result = await t.mutation(sync, {
      serviceToken, campaignSlug, environment,
      envelopeDocument: document, approvalRecord: approvalRecord(document),
    });
    expect(result.envelopeSha256).toBe(sourcingEnvelopeFingerprint(document));
    const campaign = await t.run(async (ctx: any) => (await ctx.db.query("campaigns").collect())[0]);
    expect(campaign.sourcingMaxTotalCostMicroUsd).toBe(2_000_000);
    expect(campaign.sourcingMaxTotalCandidates).toBe(40);
    expect(campaign.sourcingMaxProviderDispatches).toBe(4);
    expect(campaign.sourcingAllowedActors).toEqual([
      { actorId: "code_crafter/leads-finder", buildId: "0FRSVh6S4FR2DmRcR" },
    ]);
    expect(campaign.sourcingApprovalStatement).toBe("Yes, go ahead with that search.");
  });

  it("is idempotent, so a duplicate firing changes nothing", async () => {
    const t = testDb();
    const document = envelopeDocument();
    const args = {
      serviceToken, campaignSlug, environment,
      envelopeDocument: document, approvalRecord: approvalRecord(document),
    };
    expect((await t.mutation(sync, args)).recorded).toBe(true);
    expect((await t.mutation(sync, args)).recorded).toBe(false);
    const events = await t.run(async (ctx: any) => await ctx.db.query("leadEvents").collect());
    expect(events.filter((row: any) => row.eventType === "sourcing_envelope_recorded")).toHaveLength(1);
  });

  it("refuses an envelope for another campaign or environment", async () => {
    const t = testDb();
    const other = envelopeDocument({ campaign_slug: "different-campaign" });
    expect(await refusal(() => t.mutation(sync, {
      serviceToken, campaignSlug, environment,
      envelopeDocument: other, approvalRecord: approvalRecord(other),
    }))).toContain("different campaign");
    const staging = envelopeDocument({ environment: "staging" });
    expect(await refusal(() => t.mutation(sync, {
      serviceToken, campaignSlug, environment,
      envelopeDocument: staging, approvalRecord: approvalRecord(staging),
    }))).toContain("different environment");
  });

  it("refuses a run that names an envelope the server has not verified", async () => {
    const t = testDb();
    const document = envelopeDocument();
    await t.mutation(sync, {
      serviceToken, campaignSlug, environment,
      envelopeDocument: document, approvalRecord: approvalRecord(document),
    });
    const message = await refusal(() => t.mutation(start, {
      serviceToken, campaignSlug, environment,
      runKey: `${environment}:${campaignSlug}:invented`, lockToken: "lock-invented",
      lockDurationMs: 60_000, budgetMicroUsd: 2_000_000,
      sourcingEnvelopeSha256: "a".repeat(64),
    }));
    expect(message).toContain("has not been recorded");
  });

  it("refuses a run budget wider than the verified envelope", async () => {
    const t = testDb();
    const document = envelopeDocument();
    const synced = await t.mutation(sync, {
      serviceToken, campaignSlug, environment,
      envelopeDocument: document, approvalRecord: approvalRecord(document),
    });
    const message = await refusal(() => t.mutation(start, {
      serviceToken, campaignSlug, environment,
      runKey: `${environment}:${campaignSlug}:wide`, lockToken: "lock-wide",
      lockDurationMs: 60_000, budgetMicroUsd: 2_000_001,
      sourcingEnvelopeSha256: synced.envelopeSha256,
    }));
    expect(message).toContain("exceeds the approved campaign sourcing budget");
  });

  it("reports the remaining allowance from the verified ceilings", async () => {
    const t = testDb();
    const document = envelopeDocument();
    const synced = await t.mutation(sync, {
      serviceToken, campaignSlug, environment,
      envelopeDocument: document, approvalRecord: approvalRecord(document),
    });
    const run = await t.mutation(start, {
      serviceToken, campaignSlug, environment,
      runKey: `${environment}:${campaignSlug}:one`, lockToken: "lock-one",
      lockDurationMs: 60_000, budgetMicroUsd: 2_000_000,
      sourcingEnvelopeSha256: synced.envelopeSha256,
    });
    const before = await t.query(allowance, { serviceToken, campaignSlug, environment });
    expect(before).toMatchObject({
      approved: true, remainingCandidates: 40, remainingMicroUsd: 2_000_000, remainingDispatches: 4,
    });
    await t.mutation(prepare, {
      serviceToken, environment, runId: run.runId, lockToken: "lock-one",
      provider: "apify", operation: "source_leads",
      requestId: "bounded-sourcing-v1:one", requestSha256: "b".repeat(64),
      actorId: "code_crafter/leads-finder", buildId: "0FRSVh6S4FR2DmRcR",
      recordCap: 10, costCapMicroUsd: 500_000, requestedCount: 10, estimatedCostMicroUsd: 500_000,
    });
    const after = await t.query(allowance, { serviceToken, campaignSlug, environment });
    // The unresolved call is counted at its full ceiling, so the allowance never overstates.
    expect(after).toMatchObject({
      approved: true, remainingCandidates: 30, remainingMicroUsd: 1_500_000, remainingDispatches: 3,
    });
  });

  it("says a campaign with no approved search is not approved", async () => {
    const t = testDb();
    expect(await t.query(allowance, { serviceToken, campaignSlug, environment }))
      .toEqual({ approved: false, reason: "campaign_not_found" });
  });
});
