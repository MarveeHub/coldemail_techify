import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertConfigMatchesCopyPlan,
  loadCampaignCopyPlan,
  validateCampaignCopyPlan,
  CopyPlanError,
  type CampaignCopyPlan,
} from "../../pipeline/src/copy-plan";
import {
  buildCopyApprovalRecord,
  copyApprovalPath,
  copyFingerprint,
  evaluateCopyApproval,
  loadCopyApproval,
} from "../../pipeline/src/copy-approval";
import { buildCanonicalCopy } from "../../pipeline/src/instantly-campaign-preparation";
import { evaluateLaunchReadinessForCampaign, LAUNCH_READINESS_NOT_READY } from "../../pipeline/src/launch-readiness";
import { loadTestCampaign, TEST_CAMPAIGN_DIRECTORY } from "../fixtures/campaign";

const APPROVED_AT = new Date("2030-01-03T10:00:00.000Z");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/** A campaign with copy but no infrastructure and no campaign.config.json at all. */
async function campaignWithoutInfrastructure() {
  const root = await mkdtemp(resolve(tmpdir(), "techify-copy-plan-"));
  roots.push(root);
  for (const [name, source] of [
    ["sequence.md", "copy/sequence.md"],
    ["instantly-variables.json", "copy/instantly-variables.json"],
    ["ab-schema.json", "ab-testing/ab-schema.json"],
  ] as Array<[string, string]>) {
    await writeFile(resolve(root, name), await readFile(resolve(TEST_CAMPAIGN_DIRECTORY, source), "utf8"), "utf8");
  }
  const plan: CampaignCopyPlan = validateCampaignCopyPlan({
    schema_version: 1,
    campaign_slug: "example-campaign",
    sequence: { steps: [
      { position: 1, role: "pitch", delay_days: 0, active: true },
      { position: 2, role: "nudge", delay_days: 3, active: true },
    ] },
    ab_testing: { enabled: true, winner_selection: "manual", minimum_variants_per_step: { pitch: 1, nudge: 1 } },
    references: {
      sequence: resolve(root, "sequence.md"),
      variable_contract: resolve(root, "instantly-variables.json"),
      ab_schema: resolve(root, "ab-schema.json"),
    },
  });
  return { root, plan };
}

async function canonicalFrom(plan: CampaignCopyPlan) {
  const [markdown, variables, ab] = await Promise.all([
    readFile(plan.references.sequence, "utf8"),
    readFile(plan.references.variable_contract, "utf8"),
    readFile(plan.references.ab_schema, "utf8"),
  ]);
  return buildCanonicalCopy(plan, markdown, JSON.parse(variables), JSON.parse(ab));
}

async function approve(plan: CampaignCopyPlan) {
  const record = buildCopyApprovalRecord({
    config: plan, canonical: await canonicalFrom(plan),
    approvalStatement: "Yes, I approve this email copy.", approvedAt: APPROVED_AT,
  });
  await writeFile(copyApprovalPath(plan), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return record;
}

describe("copy approval before any sending infrastructure", () => {
  it("(a) approves generated copy with no infrastructure and no campaign config", async () => {
    const { root, plan } = await campaignWithoutInfrastructure();
    // Nothing infrastructural exists to depend on.
    await expect(readFile(resolve(root, "campaign.config.json"), "utf8")).rejects.toThrow();
    const canonical = await canonicalFrom(plan);
    expect(evaluateCopyApproval(canonical, await loadCopyApproval(plan), plan)).toMatchObject({ status: "missing" });
    const record = await approve(plan);
    expect(record.copy_sha256).toBe(copyFingerprint(canonical));
    expect(record.step_count).toBe(2);
    expect(record.variant_count).toBe(2);
  });

  it("(b) a later read from disk still reports the same approval", async () => {
    const { plan } = await campaignWithoutInfrastructure();
    const record = await approve(plan);
    const reread = evaluateCopyApproval(await canonicalFrom(plan), await loadCopyApproval(plan), plan);
    expect(reread).toMatchObject({ status: "approved" });
    expect(reread.status === "approved" && reread.record.copy_sha256).toBe(record.copy_sha256);
  });

  it("(c) infrastructure arriving later does not disturb the approval", async () => {
    const { plan } = await campaignWithoutInfrastructure();
    const record = await approve(plan);
    const before = copyFingerprint(await canonicalFrom(plan));
    // A full campaign config now exists, carrying everything the copy plan deliberately omits.
    const config = {
      ...await loadTestCampaign(),
      campaign_slug: plan.campaign_slug,
      sequence: { ...(await loadTestCampaign()).sequence, steps: plan.sequence.steps },
      ab_testing: plan.ab_testing,
      references: { ...(await loadTestCampaign()).references, ...plan.references },
      infrastructure: {
        ...(await loadTestCampaign()).infrastructure,
        sending_mailboxes: ["later@send-example-one.test"],
        order_id: "order-arrived-later",
        request_run_id: "run-arrived-later",
      },
    };
    const after = copyFingerprint(await canonicalFrom(config as unknown as CampaignCopyPlan));
    expect(after).toBe(before);
    expect(evaluateCopyApproval(await canonicalFrom(plan), record, config)).toMatchObject({ status: "approved" });
    // The identity mentions no infrastructure at all.
    expect(JSON.stringify(await canonicalFrom(plan)))
      .not.toMatch(/mailbox|order_id|request_run_id|timezone|send-example/i);
  });

  it("(d,e,f) a copy, sequence or active-variant change stales the approval", async () => {
    for (const change of [
      (markdown: string) => markdown.replace(/^- Subject: `[^`\n]+`$/m, "- Subject: `a different subject`"),
      (markdown: string) => markdown.replace(/### Body\n\n/, "### Body\n\nRewritten opening. "),
    ]) {
      const { plan } = await campaignWithoutInfrastructure();
      const record = await approve(plan);
      const markdown = (await readFile(plan.references.sequence, "utf8")).replace(/\r\n?/g, "\n");
      const edited = change(markdown);
      expect(edited).not.toBe(markdown);
      await writeFile(plan.references.sequence, edited, "utf8");
      expect(evaluateCopyApproval(await canonicalFrom(plan), record, plan)).toMatchObject({ status: "stale" });
    }

    // A changed delay is a sequence change, even with identical wording.
    const delayed = await campaignWithoutInfrastructure();
    const delayedRecord = await approve(delayed.plan);
    const shifted: CampaignCopyPlan = validateCampaignCopyPlan({
      ...delayed.plan,
      sequence: { steps: delayed.plan.sequence.steps.map((step, index) =>
        index === 1 ? { ...step, delay_days: step.delay_days + 4 } : step) },
    });
    expect(evaluateCopyApproval(await canonicalFrom(shifted), delayedRecord, shifted))
      .toMatchObject({ status: "stale" });

    // An edited active alternate wording is equally material.
    const varied = await campaignWithoutInfrastructure();
    const variedRecord = await approve(varied.plan);
    const schema = JSON.parse(await readFile(varied.plan.references.ab_schema, "utf8")) as
      { variants: Array<Record<string, unknown>> };
    const active = schema.variants.find((variant) => variant.enabled_for_launch === true);
    expect(active).toBeDefined();
    active!.subject = "rewritten alternate subject";
    await writeFile(varied.plan.references.ab_schema, JSON.stringify(schema, null, 2), "utf8");
    expect(evaluateCopyApproval(await canonicalFrom(varied.plan), variedRecord, varied.plan))
      .toMatchObject({ status: "stale" });
  });

  it("(i) readiness accepts a pre-infrastructure approval while its own gates still fail", async () => {
    const { plan } = await campaignWithoutInfrastructure();
    const unapproved = await evaluateLaunchReadinessForCampaign({ config: plan, convexReadiness: null });
    expect(unapproved.copyApproval).toBe("missing");
    await approve(plan);
    const approved = await evaluateLaunchReadinessForCampaign({ config: plan, convexReadiness: null });
    // The copy half passes on the copy plan alone; the operational half independently fails.
    expect(approved.copyApproval).toBe("approved");
    expect(approved.heading).toBe(LAUNCH_READINESS_NOT_READY);
    expect(approved.reasons.join(" ")).toContain("operational readiness could not be read");
    expect(approved.reasons.join(" ")).not.toContain("email copy");
  });

  it("(j) nothing here authorizes purchase, deployment or sending", async () => {
    const { plan } = await campaignWithoutInfrastructure();
    await approve(plan);
    const config = await loadTestCampaign();
    expect(config.instantly.paused_only).toBe(true);
    expect(config.instantly.activation_allowed).toBe(false);
    expect(config.instantly.sending_authorized).toBe(false);
    expect(config.pipeline.provider_calls_enabled).toBe(false);
    expect(config.pipeline.max_cost_usd).toBe(0);
    expect(plan.ab_testing.winner_selection).toBe("manual");
    // The plan itself carries no authorization vocabulary at all.
    expect(JSON.stringify(plan)).not.toMatch(/authoriz|purchase|spend|activate|send/i);
  });

  it("refuses a copy plan that could not be trusted", async () => {
    const { plan } = await campaignWithoutInfrastructure();
    for (const broken of [
      { ...plan, schema_version: 2 },
      { ...plan, sequence: { steps: [{ position: 2, role: "pitch", delay_days: 0, active: true }] } },
      { ...plan, sequence: { steps: [{ position: 1, role: "pitch", delay_days: 5, active: true }] } },
      { ...plan, ab_testing: { ...plan.ab_testing, winner_selection: "automatic" } },
      { ...plan, ab_testing: { ...plan.ab_testing, enabled: false } },
      { ...plan, ab_testing: { ...plan.ab_testing, minimum_variants_per_step: { unknown: 1 } } },
    ]) {
      expect(() => validateCampaignCopyPlan(broken)).toThrow(CopyPlanError);
    }
    await expect(loadCampaignCopyPlan(resolve(plan.references.sequence, "..", "absent.json")))
      .rejects.toBeInstanceOf(CopyPlanError);
  });

  it("refuses a campaign config whose sequence drifted from the approved plan", async () => {
    const { plan } = await campaignWithoutInfrastructure();
    expect(() => assertConfigMatchesCopyPlan(plan, plan)).not.toThrow();
    const drifted = {
      campaign_slug: plan.campaign_slug,
      sequence: { steps: plan.sequence.steps.map((step, index) =>
        index === 1 ? { ...step, delay_days: 9 } : step) },
      ab_testing: plan.ab_testing,
    };
    expect(() => assertConfigMatchesCopyPlan(drifted, plan)).toThrow(/no longer matches the approved copy plan/);
    const foreign = { ...plan, campaign_slug: "another-campaign" };
    expect(() => assertConfigMatchesCopyPlan(foreign, plan)).toThrow(/copy plan is for/);
  });
});
