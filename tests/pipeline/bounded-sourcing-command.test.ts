import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertReadyToSource,
  assertDistinctFilterBatch,
  boundedBatchKey,
  fullBatchRequirement,
  loadSourcingCriteria,
  loadReviewedFilterCriteria,
  presentSourcingLaunch,
  sourcingCriteriaPath,
  BoundedSourcingCommandError,
} from "../../pipeline/src/bounded-sourcing-command";
import {
  convexDeploymentScope,
  environmentMatchesDeployment,
  type CampaignConfig,
} from "../../pipeline/src/config";
import {
  buildSourcingApprovalRecord,
  documentFingerprint,
  sourcingApprovalPath,
  sourcingEnvelopePath,
  validateSourcingEnvelope,
} from "../../pipeline/src/sourcing-envelope";

/**
 * The gates on the run command.
 *
 * Each one is checked before a credential is read or any client exists, so a refusal has
 * contacted nothing and spent nothing. These tests are the record of what "ready to source"
 * means, and of the fact that every refusal reaches a client as a sentence rather than as a
 * code, a path, or a provider identifier.
 */

/** The repository root. The suite runs from it, and this file compiles to CommonJS. */
const REPOSITORY_ROOT = process.cwd();

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function envelopeDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    mode: "bounded_campaign_sourcing",
    campaign_slug: "synthetic-run",
    environment: "development",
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
    limits: { max_total_candidates: 100, max_total_leads: 50, max_total_usd: 5, max_provider_dispatches: 10 },
    fallbacks_allowed: false,
    safety: { lead_upload_authorized: false, campaign_activation_authorized: false, sending_authorized: false },
    stages: {
      source_leads: {
        record_limit: 50,
        preferred: {
          provider_key: "code_crafter", display_name: "Lead Finder",
          actor_id: "code_crafter/leads-finder", build_id: "0FRSVh6S4FR2DmRcR",
          // At the provider's own floor. Below it, the provider refuses the run.
          max_records_per_call: 50, cost_ceiling_usd_per_call: 0.5,
        },
      },
      email_verification: {
        record_limit: 50,
        preferred: {
          provider_key: "million", display_name: "Email Verifier",
          actor_id: "account56/email-verifier", build_id: "65hd7pro94QewYDPa",
          max_records_per_call: 50, cost_ceiling_usd_per_call: 0.5,
        },
      },
    },
    ...overrides,
  };
}

const CRITERIA = {
  contact_job_title: ["owner", "president", "general manager"],
  company_keywords: ["manufacturing", "machine shop"],
};

function campaignConfig(overrides: Partial<CampaignConfig> = {}): CampaignConfig {
  return {
    campaign_slug: "synthetic-run",
    environment: "development",
    pipeline: { provider_calls_enabled: true, lock_timeout_seconds: 300, lead_cap: 100, max_cost_usd: 5 },
    instantly: { paused_only: true, activation_allowed: false, sending_authorized: false, sync_enabled: false },
    references: { apify_source_config: "scripts/campaigns/synthetic-run/leads/apify-source-config.json" },
    ...overrides,
  } as CampaignConfig;
}

async function campaignWorkspace(options: {
  document?: Record<string, unknown>;
  approve?: boolean;
  criteria?: unknown;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "techify-sourcing-run-"));
  directories.push(root);
  await mkdir(join(root, "leads"), { recursive: true });
  const document = options.document ?? envelopeDocument();
  await writeFile(sourcingEnvelopePath(root), JSON.stringify(document, null, 2), "utf8");
  if (options.approve !== false) {
    const record = buildSourcingApprovalRecord({
      envelope: validateSourcingEnvelope(document),
      approvalStatement: "Yes, up to $5.",
      approvedAt: new Date("2026-09-16T12:00:00.000Z"),
    });
    await writeFile(sourcingApprovalPath(root), JSON.stringify(record, null, 2), "utf8");
  }
  if (options.criteria !== null) {
    await writeFile(sourcingCriteriaPath(root), JSON.stringify(options.criteria ?? CRITERIA), "utf8");
  }
  return root;
}

async function refusalCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String((error as { code?: unknown }).code ?? "");
  }
  throw new Error("expected a refusal");
}

describe("the run command's gates", () => {
  it("runs reviewed filter-only criteria without injecting company domains", async () => {
    const { company_shortlist: _legacy, ...base } = envelopeDocument();
    const document = {
      ...base,
      schema_version: 2,
      source_criteria_sha256: documentFingerprint(CRITERIA),
      stages: {
        ...base.stages as Record<string, unknown>,
        email_verification: { record_limit: 50, preferred: {
          provider_key: "million", display_name: "Email Verifier",
          actor_id: "account56/email-verifier", build_id: "65hd7pro94QewYDPa",
          max_records_per_call: 50, cost_ceiling_usd_per_call: 0.5,
        } },
      },
    };
    const root = await campaignWorkspace({ document });
    const ready = await assertReadyToSource({ campaignDirectory: root, config: campaignConfig() });
    expect(ready.criteria).toEqual(CRITERIA);
    expect(ready.criteria.company_domain).toBeUndefined();
    assertDistinctFilterBatch(ready.envelope, 1);
    expect(() => assertDistinctFilterBatch(ready.envelope, 2)).toThrow(BoundedSourcingCommandError);
    expect(() => assertDistinctFilterBatch(validateSourcingEnvelope(envelopeDocument()), 2)).not.toThrow();

    await writeFile(sourcingCriteriaPath(root), JSON.stringify({ ...CRITERIA, size: ["1-10"] }), "utf8");
    expect(await refusalCode(() => loadReviewedFilterCriteria(root, ready.envelope)))
      .toBe("sourcing_criteria_approval_stale");
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("sourcing_criteria_approval_stale");
  });

  it("carries an approved slice plan, and treats a changed slice as a changed filter", async () => {
    const partitions = {
      split: [{ field: "contact_job_title", groups: [["owner"], ["president", "general manager"]] }],
    };
    const { company_shortlist: _legacy, ...base } = envelopeDocument();
    const document = {
      ...base,
      schema_version: 2,
      source_criteria_sha256: documentFingerprint({ ...CRITERIA, partitions: { ...partitions, refine: [] } }),
    };
    const root = await campaignWorkspace({ document, criteria: { ...CRITERIA, partitions } });
    const ready = await assertReadyToSource({ campaignDirectory: root, config: campaignConfig() });
    expect(ready.criteria).toEqual(CRITERIA);
    expect(ready.segmentPlan?.split[0]?.groups).toEqual([["owner"], ["president", "general manager"]]);
    expect(fullBatchRequirement(ready.envelope)).toEqual({ microUsd: 1_000_000, dispatches: 2 });

    await writeFile(sourcingCriteriaPath(root), JSON.stringify({
      ...CRITERIA,
      partitions: { split: [{ field: "contact_job_title", groups: [["owner", "president"], ["general manager"]] }] },
    }), "utf8");
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("sourcing_criteria_approval_stale");

    await writeFile(sourcingCriteriaPath(root), JSON.stringify({
      ...CRITERIA,
      partitions: { split: [{ field: "contact_job_title", groups: [["owner"], ["owner", "president", "general manager"]] }] },
    }), "utf8");
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("sourcing_segments_invalid");
  });

  it("refuses a slice plan on a researched-company search", async () => {
    const root = await campaignWorkspace({
      criteria: { ...CRITERIA, partitions: { split: [{ field: "contact_job_title", groups: [["owner"], ["president", "general manager"]] }] } },
    });
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("sourcing_segments_invalid");
  });

  it("is ready when the envelope, the approval and the criteria all hold", async () => {
    const root = await campaignWorkspace();
    const ready = await assertReadyToSource({ campaignDirectory: root, config: campaignConfig() });
    expect(ready.envelope.limits.maxTotalCandidates).toBe(100);
    expect(ready.criteria.contact_job_title).toEqual(["owner", "president", "general manager"]);
    expect(ready.criteria.company_domain).toEqual(["example-manufacturing.com"]);
  });

  it("refuses when there is no envelope", async () => {
    const root = await mkdtemp(join(tmpdir(), "techify-sourcing-empty-"));
    directories.push(root);
    await mkdir(join(root, "leads"), { recursive: true });
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("sourcing_envelope_missing");
  });

  it("refuses when the search has not been approved", async () => {
    const root = await campaignWorkspace({ approve: false });
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("sourcing_approval_missing");
  });

  it("refuses when the limits changed after the approval", async () => {
    const root = await campaignWorkspace();
    // Widened after approval, which is the case the fingerprint exists to catch.
    await writeFile(sourcingEnvelopePath(root), JSON.stringify(envelopeDocument({
      limits: { max_total_candidates: 100_000, max_total_leads: 50, max_total_usd: 5, max_provider_dispatches: 10 },
    })), "utf8");
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("sourcing_approval_stale");
  });

  it("refuses when provider calls are switched off for the campaign", async () => {
    const root = await campaignWorkspace();
    expect(await refusalCode(() => assertReadyToSource({
      campaignDirectory: root,
      config: campaignConfig({
        pipeline: { ...campaignConfig().pipeline, provider_calls_enabled: false },
      }),
    }))).toBe("provider_calls_disabled");
  });

  it("refuses when the campaign is not paused and non-sending", async () => {
    const root = await campaignWorkspace();
    for (const instantly of [
      { paused_only: false, activation_allowed: false, sending_authorized: false },
      { paused_only: true, activation_allowed: true, sending_authorized: false },
      { paused_only: true, activation_allowed: false, sending_authorized: true },
    ]) {
      expect(await refusalCode(() => assertReadyToSource({
        campaignDirectory: root,
        config: campaignConfig({ instantly: { ...instantly, sync_enabled: false } as CampaignConfig["instantly"] }),
      }))).toBe("sourcing_instantly_safety_invalid");
    }
  });

  it("refuses when the approved lead limit exceeds the campaign's own cap", async () => {
    const root = await campaignWorkspace();
    expect(await refusalCode(() => assertReadyToSource({
      campaignDirectory: root,
      config: campaignConfig({ pipeline: { ...campaignConfig().pipeline, lead_cap: 10 } }),
    }))).toBe("lead_cap_exceeded");
  });

  it("refuses when the campaign has no spending ceiling for a run", async () => {
    const root = await campaignWorkspace();
    expect(await refusalCode(() => assertReadyToSource({
      campaignDirectory: root,
      config: campaignConfig({ pipeline: { ...campaignConfig().pipeline, max_cost_usd: 0 } }),
    }))).toBe("sourcing_run_budget_unavailable");
  });

  it("refuses a per-call ceiling the provider itself would reject", async () => {
    // $0.25 is below the source Actor's own $0.50 floor, so the run would be refused at the
    // provider with an error that explains nothing. Caught here instead.
    const root = await campaignWorkspace({
      document: envelopeDocument({
        stages: {
          ...(envelopeDocument().stages as Record<string, unknown>),
          source_leads: {
            record_limit: 50,
            preferred: {
              provider_key: "code_crafter", display_name: "Lead Finder",
              actor_id: "code_crafter/leads-finder", build_id: "0FRSVh6S4FR2DmRcR",
              max_records_per_call: 50, cost_ceiling_usd_per_call: 0.25,
            },
          },
        },
      }),
    });
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("provider_minimum_charge_not_met");
  });

  it("refuses when there are no saved search criteria", async () => {
    const root = await campaignWorkspace({ criteria: null });
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("sourcing_criteria_missing");
  });

  it("refuses when no evidence-backed company shortlist was approved", async () => {
    const root = await campaignWorkspace({
      document: envelopeDocument({ company_shortlist: undefined }),
    });
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("sourcing_company_shortlist_missing");
  });

  it("refuses company domains in criteria instead of allowing a second mutable list", async () => {
    const root = await campaignWorkspace({
      criteria: { ...CRITERIA, company_domain: ["different.example"] },
    });
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("sourcing_company_domains_in_criteria");
  });

  it("refuses criteria that try to set the search volume themselves", async () => {
    const root = await campaignWorkspace({ criteria: { ...CRITERIA, fetch_count: 100_000 } });
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("source_criteria_declares_volume");
  });

  it("refuses unreadable criteria rather than searching for everyone", async () => {
    const root = await campaignWorkspace();
    await writeFile(sourcingCriteriaPath(root), "{ not json", "utf8");
    expect(await refusalCode(() => loadSourcingCriteria(root))).toBe("sourcing_criteria_unreadable");
  });

  it("refuses an envelope that claims upload, activation or sending permission", async () => {
    const root = await campaignWorkspace({
      document: envelopeDocument({
        safety: { lead_upload_authorized: true, campaign_activation_authorized: false, sending_authorized: false },
      }),
      approve: false,
    });
    expect(await refusalCode(() => assertReadyToSource({ campaignDirectory: root, config: campaignConfig() })))
      .toBe("sourcing_safety_lead_upload_invalid");
  });
});

describe("batch identity", () => {
  it("is the same for the same campaign, envelope and batch number", () => {
    const first = boundedBatchKey({
      environment: "development", campaignSlug: "synthetic-run",
      envelopeSha256: "a".repeat(64), batchNumber: 1,
    });
    const second = boundedBatchKey({
      environment: "development", campaignSlug: "synthetic-run",
      envelopeSha256: "a".repeat(64), batchNumber: 1,
    });
    // A duplicate firing must land on the same batch, so there is deliberately no clock here.
    expect(first).toBe(second);
    expect(first).not.toMatch(/\d{10,}/);
  });

  it("differs by batch number, campaign, environment and envelope", () => {
    const base = {
      environment: "development", campaignSlug: "synthetic-run",
      envelopeSha256: "a".repeat(64), batchNumber: 1,
    };
    const keys = new Set([
      boundedBatchKey(base),
      boundedBatchKey({ ...base, batchNumber: 2 }),
      boundedBatchKey({ ...base, campaignSlug: "other" }),
      boundedBatchKey({ ...base, environment: "staging" }),
      boundedBatchKey({ ...base, envelopeSha256: "b".repeat(64) }),
    ]);
    expect(keys.size).toBe(5);
  });

  it("refuses a batch number that is not a positive whole number", () => {
    for (const batchNumber of [0, -1, 1.5]) {
      expect(() => boundedBatchKey({
        environment: "development", campaignSlug: "synthetic-run",
        envelopeSha256: "a".repeat(64), batchNumber,
      })).toThrow(BoundedSourcingCommandError);
    }
  });
});

describe("what the client is told when a run starts", () => {
  it("names the limits and the money, and nothing internal", () => {
    const lines = presentSourcingLaunch({
      campaignSlug: "synthetic-run",
      batchKey: "sourcing:development:synthetic-run:abc123456789:batch-1",
      maxCandidates: 100, approvedTotalUsd: 5, usedUsd: 0.37, remainingUsd: 4.63,
    }).join("\n");
    expect(lines).toContain("Lead sourcing has started.");
    expect(lines).toContain("Maximum leads this run: 100");
    expect(lines).toContain("Maximum approved cost: $5.00");
    expect(lines).toContain("Nothing will be uploaded or emailed.");
    for (const leak of [
      "batch-1", "sourcing:", "abc123456789", "code_crafter", "million",
      "actor", "build", "sha", "json", "convex", "apify",
    ]) {
      expect(lines.toLowerCase()).not.toContain(leak.toLowerCase());
    }
  });
});

describe("what the run command cannot do", () => {
  it("has no upload, activation or sending path anywhere in its module", async () => {
    const source = await readFile(resolve(REPOSITORY_ROOT, "pipeline/src/bounded-sourcing-command.ts"), "utf8");
    // Not a naming convention check: the sequencer client and every upload helper are simply
    // not imported, so there is nothing here that could reach one.
    expect(source).not.toMatch(/instantly-lead-upload|InstantlyLeadClient|uploadOneLead/);
    expect(source).not.toMatch(/activation|sending_authorized\s*[:=]\s*true/);
    expect(source).not.toMatch(/from "\.\/providers\/instantly"/);
  });

  it("imports no sequencer client into the batch runtime either", async () => {
    for (const file of [
      "pipeline/src/bounded-sourcing-run.ts",
      "pipeline/src/bounded-sourcing-processors.ts",
      "pipeline/src/bounded-sourcing-provider.ts",
    ]) {
      const source = await readFile(resolve(REPOSITORY_ROOT, file), "utf8");
      expect(source).not.toMatch(/providers\/instantly|instantly-lead-upload|uploadOneLead/);
    }
  });
});

describe("a campaign and its database must describe the same thing", () => {
  /**
   * Two separate settings have to agree: the campaign's own environment, and the Convex
   * deployment it is connected to. Crossed, a run would work and quietly write a real
   * client's leads into a test database, or a test's into theirs.
   */
  const prodKey = "prod:brave-otter-412|synthetic-material";
  const devKey = "dev:quiet-heron-118|synthetic-material";

  it("reads the deployment type from the key's own scope", () => {
    expect(convexDeploymentScope(prodKey)).toBe("prod");
    expect(convexDeploymentScope(devKey)).toBe("dev");
    // A key that authorizes more than one deployment, or is malformed, states nothing.
    for (const unusable of ["", "project:team:proj|x", "preview:a-b-1|x", "prod:a-b-1", "not a key"]) {
      expect(convexDeploymentScope(unusable), unusable).toBeNull();
    }
  });

  it("accepts a real client campaign on their production database", () => {
    expect(environmentMatchesDeployment("production", prodKey)).toEqual({ ok: true });
  });

  it("accepts an internal test campaign on a development database", () => {
    expect(environmentMatchesDeployment("development", devKey)).toEqual({ ok: true });
  });

  it("refuses a production campaign pointed at a development database", () => {
    expect(environmentMatchesDeployment("production", devKey)).toEqual({
      ok: false, reason: "campaign_production_on_development_database",
    });
  });

  it("refuses a test campaign pointed at a production database", () => {
    // This is the direction that would put synthetic data into a client's real database.
    expect(environmentMatchesDeployment("development", prodKey)).toEqual({
      ok: false, reason: "campaign_development_on_production_database",
    });
  });

  it("treats an unreadable key as disagreement rather than as agreement", () => {
    for (const unusable of ["", undefined, "project:team:proj|x"]) {
      expect(environmentMatchesDeployment("production", unusable)).toEqual({
        ok: false, reason: "convex_deploy_key_unreadable",
      });
    }
  });

  it("leaves staging unconstrained, since nothing provisions one", () => {
    expect(environmentMatchesDeployment("staging", prodKey)).toEqual({ ok: true });
    expect(environmentMatchesDeployment("staging", devKey)).toEqual({ ok: true });
  });
});
