import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertCurrentCopyApproved,
  buildCopyApprovalRecord,
  copyApprovalPath,
  copyFingerprint,
  evaluateCopyApproval,
  loadCopyApproval,
  CopyApprovalError,
} from "../../pipeline/src/copy-approval";
import {
  buildCanonicalCopy,
  loadDesiredInstantlyCampaign,
  type CanonicalCopyStep,
} from "../../pipeline/src/instantly-campaign-preparation";
import type { CampaignConfig } from "../../pipeline/src/config";
import { loadTestCampaign, TEST_CAMPAIGN_DIRECTORY, TEST_CAMPAIGN_SLUG } from "../fixtures/campaign";

const APPROVED_AT = new Date("2030-01-03T10:00:00.000Z");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/**
 * A throwaway copy of the example campaign.
 *
 * `references` in a stored config are repository-relative by contract, so a loaded config always
 * reads the real fixture. The copy therefore overrides them with absolute paths into the scratch
 * directory, which is what keeps every mutation in these tests off the shared fixture.
 */
async function scratchCampaign() {
  const root = await mkdtemp(resolve(tmpdir(), "techify-copy-approval-"));
  roots.push(root);
  // Flat layout: only the three copy artifacts are read, and the approval record sits beside them.
  const directory = root;
  for (const [name, source] of [
    ["sequence.md", "copy/sequence.md"],
    ["instantly-variables.json", "copy/instantly-variables.json"],
    ["ab-schema.json", "ab-testing/ab-schema.json"],
  ] as Array<[string, string]>) {
    await writeFile(resolve(directory, name),
      await readFile(resolve(TEST_CAMPAIGN_DIRECTORY, source), "utf8"), "utf8");
  }
  const loaded = await loadTestCampaign();
  const config: CampaignConfig = {
    ...loaded,
    references: {
      ...loaded.references,
      sequence: resolve(directory, "sequence.md"),
      variable_contract: resolve(directory, "instantly-variables.json"),
      ab_schema: resolve(directory, "ab-schema.json"),
    },
  };
  return { directory, root, config };
}

async function canonicalFor(config: CampaignConfig): Promise<CanonicalCopyStep[]> {
  const [markdown, variables, ab] = await Promise.all([
    readFile(config.references.sequence, "utf8"),
    readFile(config.references.variable_contract, "utf8"),
    readFile(config.references.ab_schema, "utf8"),
  ]);
  return buildCanonicalCopy(config, markdown, JSON.parse(variables), JSON.parse(ab));
}

async function approveCurrentCopy(config: CampaignConfig) {
  const record = buildCopyApprovalRecord({
    config, canonical: await canonicalFor(config),
    approvalStatement: "Yes, I approve this email copy.", approvedAt: APPROVED_AT,
  });
  await writeFile(copyApprovalPath(config), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return record;
}

describe("durable copy approval", () => {
  it("treats generated copy as unapproved until the client decides", async () => {
    const { config } = await scratchCampaign();
    await rm(copyApprovalPath(config), { recursive: false, force: true });
    const canonical = await canonicalFor(config);
    expect(evaluateCopyApproval(canonical, await loadCopyApproval(config), config)).toMatchObject({
      status: "missing",
    });
    // Preparation refuses rather than writing unapproved wording to Instantly.
    await expect(loadDesiredInstantlyCampaign(config)).rejects.toBeInstanceOf(CopyApprovalError);
    await expect(loadDesiredInstantlyCampaign(config)).rejects.toThrow("has not been approved yet");
  });

  it("records approval for the exact current copy and survives a reload from disk", async () => {
    const { config } = await scratchCampaign();
    const record = await approveCurrentCopy(config);
    const canonical = await canonicalFor(config);
    expect(record.copy_sha256).toBe(copyFingerprint(canonical));
    expect(record.approval_statement).toBe("Yes, I approve this email copy.");
    // Read back through the real loader, exactly as a later process would.
    expect(evaluateCopyApproval(canonical, await loadCopyApproval(config), config)).toMatchObject({
      status: "approved",
    });
    await expect(loadDesiredInstantlyCampaign(config)).resolves.toMatchObject({ stop_on_reply: true });
  });

  it("goes stale when any active wording, step or variant changes", async () => {
    for (const change of [
      // A materially edited email.
      async (directory: string) => {
        const path = resolve(directory, "sequence.md");
        const markdown = await readFile(path, "utf8");
        const edited = markdown.replace(/^- Subject: `[^`]+`$/m, "- Subject: `completely different subject`");
        expect(edited).not.toBe(markdown);
        await writeFile(path, edited, "utf8");
      },
      // A regenerated active variant.
      async (directory: string) => {
        const path = resolve(directory, "ab-schema.json");
        const schema = JSON.parse(await readFile(path, "utf8")) as { variants: Array<Record<string, unknown>> };
        // Only a variant actually selected for launch is part of the copy that would be sent.
        const active = schema.variants.find((variant) => variant.enabled_for_launch === true);
        expect(active).toBeDefined();
        active!.subject = "rewritten variant subject";
        await writeFile(path, JSON.stringify(schema, null, 2), "utf8");
      },
    ]) {
      const { directory, config } = await scratchCampaign();
      await approveCurrentCopy(config);
      await change(directory);
      const changed = await canonicalFor(config);
      expect(evaluateCopyApproval(changed, await loadCopyApproval(config), config)).toMatchObject({
        status: "stale",
      });
      await expect(loadDesiredInstantlyCampaign(config)).rejects.toThrow("changed since it was approved");
    }
  });

  it("does not carry approval across a changed sequence structure", async () => {
    const { config } = await scratchCampaign();
    const approved = await canonicalFor(config);
    const record = buildCopyApprovalRecord({
      config, canonical: approved, approvalStatement: "Approved.", approvedAt: APPROVED_AT,
    });
    // An added step, a removed step and a changed delay each change what is actually sent.
    const withExtraStep: CanonicalCopyStep[] = [...approved, { ...approved[0], position: approved.length + 1 }];
    const withFewerSteps: CanonicalCopyStep[] = approved.slice(0, 1);
    const withChangedDelay: CanonicalCopyStep[] = approved.map((step, index) =>
      index === 1 ? { ...step, delay_days: step.delay_days + 4 } : step);
    const withChangedRole: CanonicalCopyStep[] = approved.map((step, index) =>
      index === 1 ? { ...step, role: "renamed-role" } : step);
    for (const variation of [withExtraStep, withFewerSteps, withChangedDelay, withChangedRole]) {
      expect(evaluateCopyApproval(variation, record, config)).toMatchObject({ status: "stale" });
    }
    // The identity contains no infrastructure at all, so nothing outside the copy can disturb it.
    expect(JSON.stringify(approved)).not.toMatch(/email_list|mailbox|order_id|request_run_id|timezone/i);
    expect(evaluateCopyApproval([...approved], record, config)).toMatchObject({ status: "approved" });
  });

  it("covers every active variant while A/B is on, and refuses a switched A/B set", async () => {
    const { config } = await scratchCampaign();
    expect(config.ab_testing.enabled).toBe(true);
    expect(config.ab_testing.winner_selection).toBe("manual");
    const approved = await canonicalFor(config);
    const record = await approveCurrentCopy(config);
    // Every step's alternate wording is inside the approval, not just the first.
    expect(record.variant_count).toBeGreaterThan(0);
    expect(record.ab_testing_enabled).toBe(true);
    // Turning the alternate wording off changes what is sent, so approval no longer covers it.
    const withoutVariants: CanonicalCopyStep[] = approved.map((step) => ({ ...step, variants: [step.variants[0]] }));
    expect(evaluateCopyApproval(withoutVariants, record, config)).toMatchObject({ status: "stale" });
    // Editing an alternate wording is equally material.
    const editedVariant: CanonicalCopyStep[] = approved.map((step, index) => index !== 0 ? step : {
      ...step,
      variants: step.variants.map((variant, at) => at === 1 ? { ...variant, subject: "edited alternate" } : variant),
    });
    expect(evaluateCopyApproval(editedVariant, record, config)).toMatchObject({ status: "stale" });
    // No automatic winner selection is introduced anywhere in the prepared campaign.
    expect((await loadDesiredInstantlyCampaign(config)).auto_variant_select).toBeNull();
  });

  it("refuses an unreadable or foreign approval instead of assuming it is absent", async () => {
    const { config } = await scratchCampaign();
    await writeFile(copyApprovalPath(config), "{ not json", "utf8");
    const canonical = await canonicalFor(config);
    expect(evaluateCopyApproval(canonical, await loadCopyApproval(config), config)).toMatchObject({
      status: "ambiguous",
    });
    await expect(loadDesiredInstantlyCampaign(config)).rejects.toThrow("could not be read");

    const foreign = buildCopyApprovalRecord({
      config, canonical, approvalStatement: "Approved.", approvedAt: APPROVED_AT,
    });
    expect(evaluateCopyApproval(canonical, { ...foreign, campaign_slug: "another-campaign" }, config))
      .toMatchObject({ status: "ambiguous" });
    // A record missing its statement is not a decision.
    expect(evaluateCopyApproval(canonical, { ...foreign, approval_statement: "  " }, config))
      .toMatchObject({ status: "ambiguous" });
    expect(() => assertCurrentCopyApproved(canonical, null, config)).toThrow(CopyApprovalError);
  });

  it("approves copy without authorizing any provider action", async () => {
    const { config } = await scratchCampaign();
    await approveCurrentCopy(config);
    // Copy approval never widens activation, sending, or spend.
    expect(config.instantly.paused_only).toBe(true);
    expect(config.instantly.activation_allowed).toBe(false);
    expect(config.instantly.sending_authorized).toBe(false);
    expect(config.pipeline.provider_calls_enabled).toBe(false);
    expect(config.pipeline.max_cost_usd).toBe(0);
    const desired = await loadDesiredInstantlyCampaign(config);
    expect(desired.stop_on_reply).toBe(true);
    expect(desired.auto_variant_select).toBeNull();
  });
});
