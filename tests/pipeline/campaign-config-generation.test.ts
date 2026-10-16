import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CampaignConfigGenerationError,
  generateCampaignConfig,
  validateInfrastructureFacts,
} from "../../pipeline/src/campaign-config-generation";
import { loadCampaignConfig, type CampaignConfig } from "../../pipeline/src/config";
import {
  buildCopyApprovalRecord,
  copyApprovalPath,
  copyFingerprint,
  evaluateCopyApproval,
  loadCopyApproval,
} from "../../pipeline/src/copy-approval";
import { loadCampaignCopyPlan, type CampaignCopyPlan } from "../../pipeline/src/copy-plan";
import {
  buildCanonicalCopy,
  loadDesiredInstantlyCampaign,
  type CopyIdentityInput,
} from "../../pipeline/src/instantly-campaign-preparation";
import { loadTestCampaign, TEST_CAMPAIGN_DIRECTORY } from "../fixtures/campaign";

const SLUG = "example-campaign";
const APPROVED_AT = new Date("2030-01-03T10:00:00.000Z");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const PLAN_REFERENCES = {
  sequence: `scripts/campaigns/${SLUG}/copy/sequence.md`,
  variable_contract: `scripts/campaigns/${SLUG}/copy/instantly-variables.json`,
  ab_schema: `scripts/campaigns/${SLUG}/ab-testing/ab-schema.json`,
};

function basePlan(): Record<string, unknown> {
  return {
    schema_version: 1,
    campaign_slug: SLUG,
    sequence: { steps: [
      { position: 1, role: "pitch", delay_days: 0, active: true },
      { position: 2, role: "nudge", delay_days: 3, active: true },
    ] },
    ab_testing: { enabled: true, winner_selection: "manual", minimum_variants_per_step: { pitch: 1, nudge: 1 } },
    references: { ...PLAN_REFERENCES },
  };
}

/** The confirmed facts, taken from the fixture so they describe real provisioned infrastructure. */
async function baseFacts(): Promise<Record<string, unknown>> {
  const fixture = await loadTestCampaign();
  return {
    environment: fixture.environment,
    client: { ...fixture.client },
    infrastructure: { ...fixture.infrastructure },
    pipeline: { ...fixture.pipeline },
    references: {
      strategy: `scripts/campaigns/${SLUG}/strategy.md`,
      apify_source_config: `scripts/campaigns/${SLUG}/leads/apify-source-config.json`,
      email_enrichment_config: `scripts/campaigns/${SLUG}/leads/apify-email-enrichment-config.json`,
      email_verification_config: `scripts/campaigns/${SLUG}/leads/apify-email-verification-config.json`,
    },
    personalization: { ...fixture.personalization },
    instantly: {
      sync_enabled: fixture.instantly.sync_enabled,
      campaign_name: fixture.instantly.campaign_name,
      schedule: { ...fixture.instantly.schedule, days: { ...fixture.instantly.schedule.days } },
    },
  };
}

/**
 * A campaign directory holding approved copy and, optionally, confirmed infrastructure facts —
 * never a hand-written campaign.config.json.
 */
async function scratchCampaign(options?: {
  plan?: Record<string, unknown>;
  facts?: Record<string, unknown> | null;
  approve?: boolean;
}) {
  const root = await mkdtemp(resolve(tmpdir(), "techify-config-gen-"));
  roots.push(root);
  const campaignsDirectory = resolve(root, "scripts", "campaigns");
  const campaignDirectory = resolve(campaignsDirectory, SLUG);
  for (const directory of ["copy", "ab-testing", "leads"]) {
    await mkdir(resolve(campaignDirectory, directory), { recursive: true });
  }
  for (const [target, source] of [
    ["copy/sequence.md", "copy/sequence.md"],
    ["copy/instantly-variables.json", "copy/instantly-variables.json"],
    ["ab-testing/ab-schema.json", "ab-testing/ab-schema.json"],
    ["strategy.md", "strategy.md"],
    ["leads/apify-source-config.json", "leads/apify-source-config.json"],
    ["leads/apify-email-enrichment-config.json", "leads/apify-email-enrichment-config.json"],
    ["leads/apify-email-verification-config.json", "leads/apify-email-verification-config.json"],
  ] as Array<[string, string]>) {
    await writeFile(
      resolve(campaignDirectory, target),
      await readFile(resolve(TEST_CAMPAIGN_DIRECTORY, source), "utf8"),
      "utf8",
    );
  }
  const planPath = resolve(campaignDirectory, "copy", "copy-plan.json");
  await writeFile(planPath, `${JSON.stringify(options?.plan ?? basePlan(), null, 2)}\n`, "utf8");
  const facts = options?.facts === null ? null : options?.facts ?? await baseFacts();
  if (facts) {
    await writeFile(
      resolve(campaignDirectory, "infrastructure-facts.json"),
      `${JSON.stringify(facts, null, 2)}\n`, "utf8",
    );
  }
  const plan = await loadCampaignCopyPlan(planPath);
  if (options?.approve !== false) await approve(root, plan);
  return { root, campaignsDirectory, campaignDirectory, plan };
}

type CopySource = CopyIdentityInput & { references: CampaignCopyPlan["references"] };

async function canonicalFrom(root: string, source: CopySource) {
  const [markdown, variables, ab] = await Promise.all([
    readFile(resolve(root, source.references.sequence), "utf8"),
    readFile(resolve(root, source.references.variable_contract), "utf8"),
    readFile(resolve(root, source.references.ab_schema), "utf8"),
  ]);
  return buildCanonicalCopy(source, markdown, JSON.parse(variables), JSON.parse(ab));
}

async function approve(root: string, plan: CampaignCopyPlan) {
  const record = buildCopyApprovalRecord({
    config: plan,
    canonical: await canonicalFrom(root, plan),
    approvalStatement: "Yes, I approve this email copy.",
    approvedAt: APPROVED_AT,
  });
  const path = copyApprovalPath({ references: { sequence: resolve(root, plan.references.sequence) } });
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return { record, path };
}

function generate(root: string, campaignsDirectory: string, write = true) {
  return generateCampaignConfig({ campaignSlug: SLUG, repositoryRoot: root, campaignsDirectory, write });
}

async function configOnDisk(campaignDirectory: string): Promise<string | null> {
  return readFile(resolve(campaignDirectory, "campaign.config.json"), "utf8").catch(() => null);
}

describe("generating campaign.config.json from the approved copy plan", () => {
  it("refuses to generate when the infrastructure facts are absent, and writes nothing", async () => {
    const { root, campaignsDirectory, campaignDirectory } = await scratchCampaign({ facts: null });
    await expect(generate(root, campaignsDirectory)).rejects.toThrow(/infrastructure facts/i);
    expect(await configOnDisk(campaignDirectory)).toBeNull();
  });

  it("names every missing infrastructure fact rather than inventing one", async () => {
    const facts = await baseFacts();
    const infrastructure = facts.infrastructure as Record<string, unknown>;
    delete infrastructure.order_id;
    delete infrastructure.request_run_id;
    delete infrastructure.sending_mailboxes;
    delete (facts.instantly as Record<string, unknown>).schedule;
    const { root, campaignsDirectory, campaignDirectory } = await scratchCampaign({ facts });
    const error = await generate(root, campaignsDirectory).catch((caught) => caught);
    expect(error).toBeInstanceOf(CampaignConfigGenerationError);
    const problems = (error as CampaignConfigGenerationError).problems.join("\n");
    expect(problems).toMatch(/order ID/i);
    expect(problems).toMatch(/request run ID/i);
    expect(problems).toMatch(/sending mailboxes/i);
    expect(problems).toMatch(/schedule/i);
    // Nothing plausible was substituted for any of them.
    expect(problems).not.toMatch(/example\.com|order-\d|run-\d/);
    expect(await configOnDisk(campaignDirectory)).toBeNull();
  });

  it("writes no partial config when the facts are complete but inconsistent", async () => {
    const facts = await baseFacts();
    (facts.infrastructure as Record<string, unknown>).mailbox_count = 9;
    const { root, campaignsDirectory, campaignDirectory } = await scratchCampaign({ facts });
    await expect(generate(root, campaignsDirectory)).rejects.toThrow(/mailbox_count/);
    expect(await configOnDisk(campaignDirectory)).toBeNull();
  });

  it("refuses infrastructure facts that try to supply the copy plan's own fields", async () => {
    const facts = await baseFacts();
    facts.sequence = { steps: [{ position: 1, role: "pitch", delay_days: 0, active: true }] };
    facts.ab_testing = { enabled: false, winner_selection: "manual", minimum_variants_per_step: {} };
    const { root, campaignsDirectory, campaignDirectory } = await scratchCampaign({ facts });
    const error = await generate(root, campaignsDirectory).catch((caught) => caught);
    expect((error as CampaignConfigGenerationError).problems.join("\n")).toMatch(/copy plan owns it/);
    expect(await configOnDisk(campaignDirectory)).toBeNull();
  });

  it("takes the sequence and A/B contract from the copy plan, not from anywhere else", async () => {
    const plan = basePlan();
    (plan.sequence as { steps: unknown[] }).steps = [
      { position: 1, role: "pitch", delay_days: 0, active: true },
      { position: 2, role: "nudge", delay_days: 5, active: true },
    ];
    const { root, campaignsDirectory } = await scratchCampaign({ plan });
    const generated = await generate(root, campaignsDirectory);
    expect(generated.config.sequence.steps).toEqual([
      { position: 1, role: "pitch", delay_days: 0, active: true },
      { position: 2, role: "nudge", delay_days: 5, active: true },
    ]);
    expect(generated.config.ab_testing).toEqual({
      enabled: true, winner_selection: "manual", minimum_variants_per_step: { pitch: 1, nudge: 1 },
    });
    expect(generated.config.campaign_slug).toBe(generated.approval.campaign_slug);
    expect(generated.config.references.sequence).toBe(PLAN_REFERENCES.sequence);
    expect(generated.config.references.ab_schema).toBe(PLAN_REFERENCES.ab_schema);
  });

  it("produces a config the existing campaign loader accepts", async () => {
    const { root, campaignsDirectory } = await scratchCampaign();
    const generated = await generate(root, campaignsDirectory);
    expect(generated.written).toBe(true);
    const loaded = await loadCampaignConfig(SLUG, root, campaignsDirectory);
    expect(loaded).toEqual(generated.config);
  });

  it("gives the copy plan and the generated config the same copy fingerprint", async () => {
    const { root, campaignsDirectory, plan } = await scratchCampaign();
    const generated = await generate(root, campaignsDirectory);
    const fromPlan = copyFingerprint(await canonicalFrom(root, plan));
    const fromConfig = copyFingerprint(await canonicalFrom(root, generated.config));
    expect(fromConfig).toBe(fromPlan);
    expect(fromPlan).toBe(generated.approval.copy_sha256);
  });

  it("leaves the copy plan and the copy approval untouched, before and after infrastructure changes", async () => {
    const { root, campaignsDirectory, campaignDirectory, plan } = await scratchCampaign();
    const planPath = resolve(campaignDirectory, "copy", "copy-plan.json");
    const approvalFile = copyApprovalPath({ references: { sequence: resolve(root, plan.references.sequence) } });
    const planBefore = await readFile(planPath, "utf8");
    const approvalBefore = await readFile(approvalFile, "utf8");

    await generate(root, campaignsDirectory);
    expect(await readFile(planPath, "utf8")).toBe(planBefore);
    expect(await readFile(approvalFile, "utf8")).toBe(approvalBefore);

    // Different mailboxes, a different order, a different schedule: copy approval is unaffected.
    const facts = await baseFacts();
    const infrastructure = facts.infrastructure as Record<string, unknown>;
    infrastructure.order_id = "a-different-order";
    infrastructure.request_run_id = "a-different-run";
    (facts.instantly as { schedule: Record<string, unknown> }).schedule.timezone = "Europe/London";
    await writeFile(resolve(campaignDirectory, "infrastructure-facts.json"), `${JSON.stringify(facts, null, 2)}\n`, "utf8");
    const regenerated = await generate(root, campaignsDirectory);

    expect(regenerated.config.infrastructure.order_id).toBe("a-different-order");
    expect(await readFile(planPath, "utf8")).toBe(planBefore);
    expect(await readFile(approvalFile, "utf8")).toBe(approvalBefore);
    expect(regenerated.approval.copy_sha256).toBe(JSON.parse(approvalBefore).copy_sha256);
    const canonical = await canonicalFrom(root, regenerated.config);
    expect(evaluateCopyApproval(
      canonical,
      await loadCopyApproval({ references: { sequence: resolve(root, plan.references.sequence) } }),
      regenerated.config,
    )).toMatchObject({ status: "approved" });
  });

  it("refuses when the copy plan is stale relative to the copy artifacts", async () => {
    const { root, campaignsDirectory, campaignDirectory, plan } = await scratchCampaign();
    const sequencePath = resolve(root, plan.references.sequence);
    const markdown = await readFile(sequencePath, "utf8");
    // The plan still declares two emails; the copy now holds only one.
    const truncated = markdown.slice(0, markdown.indexOf("## Email 2"));
    expect(truncated).not.toBe(markdown);
    await writeFile(sequencePath, truncated, "utf8");
    await expect(generate(root, campaignsDirectory)).rejects.toThrow(/no longer matches the copy artifacts/);
    expect(await configOnDisk(campaignDirectory)).toBeNull();
  });

  it("refuses when the current copy has never been approved", async () => {
    const { root, campaignsDirectory, campaignDirectory } = await scratchCampaign({ approve: false });
    await expect(generate(root, campaignsDirectory)).rejects.toThrow(/not durably approved/);
    expect(await configOnDisk(campaignDirectory)).toBeNull();
  });

  it("refuses when the copy changed after it was approved", async () => {
    const { root, campaignsDirectory, campaignDirectory, plan } = await scratchCampaign();
    const sequencePath = resolve(root, plan.references.sequence);
    const markdown = await readFile(sequencePath, "utf8");
    // Still structurally valid copy: only the wording the client read has changed.
    const edited = markdown.replace("Would it be useful if I sent the questions over?", "Shall I send the questions over?");
    expect(edited).not.toBe(markdown);
    await writeFile(sequencePath, edited, "utf8");
    await expect(generate(root, campaignsDirectory)).rejects.toThrow(/changed since it was approved/);
    expect(await configOnDisk(campaignDirectory)).toBeNull();
  });

  it("leaves an already generated config in place when a later run fails", async () => {
    const { root, campaignsDirectory, campaignDirectory, plan } = await scratchCampaign();
    await generate(root, campaignsDirectory);
    const written = await configOnDisk(campaignDirectory);
    expect(written).not.toBeNull();
    const approvalFile = copyApprovalPath({ references: { sequence: resolve(root, plan.references.sequence) } });
    await rm(approvalFile, { recursive: false, force: true });
    await expect(generate(root, campaignsDirectory)).rejects.toThrow(/not durably approved/);
    // Untouched, not half-rewritten.
    expect(await configOnDisk(campaignDirectory)).toBe(written);
  });

  it("still rejects a hand-edited runtime sequence that drifts from the copy plan", async () => {
    const { root, campaignsDirectory, plan } = await scratchCampaign();
    const generated = await generate(root, campaignsDirectory);
    // A copy of the plan beside the sequence is what the drift check reads.
    await writeFile(
      resolve(root, plan.references.sequence, "..", "copy-plan.json"),
      `${JSON.stringify({ ...basePlan(), references: {
        sequence: resolve(root, plan.references.sequence),
        variable_contract: resolve(root, plan.references.variable_contract),
        ab_schema: resolve(root, plan.references.ab_schema),
      } }, null, 2)}\n`,
      "utf8",
    );
    const tampered: CampaignConfig = {
      ...generated.config,
      references: {
        ...generated.config.references,
        sequence: resolve(root, plan.references.sequence),
        variable_contract: resolve(root, plan.references.variable_contract),
        ab_schema: resolve(root, plan.references.ab_schema),
      },
      sequence: {
        ...generated.config.sequence,
        steps: generated.config.sequence.steps.map((step) => (
          step.position === 2 ? { ...step, delay_days: 11 } : step)),
      },
    };
    await expect(loadDesiredInstantlyCampaign(tampered)).rejects.toThrow(/no longer matches the approved copy plan/);
  });

  it("grants no authorization and makes no provider call", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (() => { throw new Error("generating a campaign config must not call a provider"); }) as typeof fetch;
    try {
      const { root, campaignsDirectory } = await scratchCampaign();
      const generated = await generate(root, campaignsDirectory);
      expect(generated.config.instantly.paused_only).toBe(true);
      expect(generated.config.instantly.activation_allowed).toBe(false);
      expect(generated.config.instantly.sending_authorized).toBe(false);
      expect(generated.config.instantly.open_tracking).toBe(false);
      expect(generated.config.instantly.link_tracking).toBe(false);
      expect(generated.config.ab_testing.winner_selection).toBe("manual");
      expect(generated.config.pipeline.provider_calls_enabled).toBe(false);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("refuses infrastructure facts that try to authorize activation or sending", async () => {
    const facts = await baseFacts();
    Object.assign(facts.instantly as Record<string, unknown>, {
      sending_authorized: true, activation_allowed: true, paused_only: false,
    });
    const error = (() => { try { validateInfrastructureFacts(facts); return null; } catch (caught) { return caught; } })();
    expect(error).toBeInstanceOf(CampaignConfigGenerationError);
    const problems = (error as CampaignConfigGenerationError).problems.join("\n");
    expect(problems).toMatch(/instantly\.sending_authorized/);
    expect(problems).toMatch(/instantly\.activation_allowed/);
    expect(problems).toMatch(/instantly\.paused_only/);
  });

  it("checks without writing when asked only to check", async () => {
    const { root, campaignsDirectory, campaignDirectory } = await scratchCampaign();
    const checked = await generate(root, campaignsDirectory, false);
    expect(checked.written).toBe(false);
    expect(checked.config.campaign_slug).toBe(SLUG);
    expect(await configOnDisk(campaignDirectory)).toBeNull();
  });
});
