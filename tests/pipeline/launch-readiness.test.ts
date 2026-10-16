import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateLaunchReadiness,
  evaluateLaunchReadinessForCampaign,
  renderLaunchReadiness,
  LAUNCH_READINESS_NOT_READY,
  LAUNCH_READINESS_PASS,
} from "../../pipeline/src/launch-readiness";
import {
  buildCopyApprovalRecord,
  copyApprovalPath,
  evaluateCopyApproval,
  loadCopyApproval,
} from "../../pipeline/src/copy-approval";
import { buildCanonicalCopy, type CanonicalCopyStep } from "../../pipeline/src/instantly-campaign-preparation";
import type { CampaignConfig } from "../../pipeline/src/config";
import { loadTestCampaign, TEST_CAMPAIGN_DIRECTORY, TEST_CAMPAIGN_SLUG } from "../fixtures/campaign";

const APPROVED_AT = new Date("2030-01-03T10:00:00.000Z");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/** Every operational gate satisfied, so only the copy gate can decide the verdict. */
function convexAllPass() {
  return {
    campaign: { id: "c1", slug: TEST_CAMPAIGN_SLUG, environment: "development", sequencer: "instantly", status: "paused" },
    gates: {
      infrastructureWithinBound: true,
      statsConsistent: true,
      infrastructureProvisioned: true,
      mailboxesConnected: true,
      warmupReady: true,
      hasDeployableLeads: true,
      verificationFresh: true,
      verificationBounceRateBelowThreePercent: true,
    },
    infrastructureOrder: {
      status: "completed", currentStep: null,
      observedAt: APPROVED_AT.getTime(), source: "inbox_insiders_api_v1",
    },
  };
}

/** The same campaign with its provisioning order in some other state. */
function convexWithOrderStatus(status: string) {
  const base = convexAllPass();
  return {
    ...base,
    gates: { ...base.gates, infrastructureProvisioned: false },
    infrastructureOrder: { ...base.infrastructureOrder, status },
  };
}

async function scratchCampaign() {
  const root = await mkdtemp(resolve(tmpdir(), "techify-launch-readiness-"));
  roots.push(root);
  for (const [name, source] of [
    ["sequence.md", "copy/sequence.md"],
    ["instantly-variables.json", "copy/instantly-variables.json"],
    ["ab-schema.json", "ab-testing/ab-schema.json"],
  ] as Array<[string, string]>) {
    await writeFile(resolve(root, name), await readFile(resolve(TEST_CAMPAIGN_DIRECTORY, source), "utf8"), "utf8");
  }
  const loaded = await loadTestCampaign();
  const config: CampaignConfig = {
    ...loaded,
    references: {
      ...loaded.references,
      sequence: resolve(root, "sequence.md"),
      variable_contract: resolve(root, "instantly-variables.json"),
      ab_schema: resolve(root, "ab-schema.json"),
    },
  };
  return { root, config };
}

async function approveCurrentCopy(config: CampaignConfig) {
  const [markdown, variables, ab] = await Promise.all([
    readFile(config.references.sequence, "utf8"),
    readFile(config.references.variable_contract, "utf8"),
    readFile(config.references.ab_schema, "utf8"),
  ]);
  const canonical = buildCanonicalCopy(config, markdown, JSON.parse(variables), JSON.parse(ab));
  const record = buildCopyApprovalRecord({
    config, canonical, approvalStatement: "Yes, I approve this email copy.", approvedAt: APPROVED_AT,
  });
  await writeFile(copyApprovalPath(config), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

describe("combined launch readiness", () => {
  it("refuses to pass while the current copy has no approval", async () => {
    const { config } = await scratchCampaign();
    const verdict = await evaluateLaunchReadinessForCampaign({ config, convexReadiness: convexAllPass() });
    expect(verdict.heading).toBe(LAUNCH_READINESS_NOT_READY);
    expect(verdict.ready).toBe(false);
    expect(verdict.copyApproval).toBe("missing");
    // Every operational gate passed, so the copy gate is the only reason.
    expect(Object.values(verdict.operationalGates!).every(Boolean)).toBe(true);
    expect(verdict.reasons).toEqual([
      "The current email copy has not been approved yet. Show the client the copy and ask whether they approve it.",
    ]);
    expect(renderLaunchReadiness(verdict)[0]).toBe(LAUNCH_READINESS_NOT_READY);
  });

  it("refuses to pass when the copy changed after it was approved", async () => {
    const { root, config } = await scratchCampaign();
    await approveCurrentCopy(config);
    const markdown = await readFile(resolve(root, "sequence.md"), "utf8");
    const edited = markdown.replace(/^- Subject: `[^`]+`$/m, "- Subject: `a different subject`");
    expect(edited).not.toBe(markdown);
    await writeFile(resolve(root, "sequence.md"), edited, "utf8");

    const verdict = await evaluateLaunchReadinessForCampaign({ config, convexReadiness: convexAllPass() });
    expect(verdict.heading).toBe(LAUNCH_READINESS_NOT_READY);
    expect(verdict.copyApproval).toBe("stale");
    expect(verdict.reasons.join(" ")).toContain("changed since it was approved");
  });

  it("refuses to pass when the saved approval cannot be read", async () => {
    const { config } = await scratchCampaign();
    await writeFile(copyApprovalPath(config), "{ not json", "utf8");
    const verdict = await evaluateLaunchReadinessForCampaign({ config, convexReadiness: convexAllPass() });
    expect(verdict.heading).toBe(LAUNCH_READINESS_NOT_READY);
    expect(verdict.copyApproval).toBe("ambiguous");
    expect(verdict.reasons.join(" ")).toContain("could not be read");
  });

  it("permits a pass only when both halves are satisfied", async () => {
    const { config } = await scratchCampaign();
    await approveCurrentCopy(config);
    const verdict = await evaluateLaunchReadinessForCampaign({ config, convexReadiness: convexAllPass() });
    expect(verdict.heading).toBe(LAUNCH_READINESS_PASS);
    expect(verdict.ready).toBe(true);
    expect(verdict.reasons).toEqual([]);
    expect(verdict.copyApproval).toBe("approved");
    expect(renderLaunchReadiness(verdict)).toEqual([LAUNCH_READINESS_PASS]);
  });

  it("refuses to pass when an operational gate fails even though the copy is approved", async () => {
    const { config } = await scratchCampaign();
    await approveCurrentCopy(config);
    for (const failing of [
      "infrastructureProvisioned", "mailboxesConnected", "warmupReady", "hasDeployableLeads",
      "verificationFresh", "verificationBounceRateBelowThreePercent",
      "infrastructureWithinBound", "statsConsistent",
    ]) {
      const readiness = convexAllPass();
      (readiness.gates as Record<string, boolean>)[failing] = false;
      const verdict = await evaluateLaunchReadinessForCampaign({ config, convexReadiness: readiness });
      expect(verdict.heading, failing).toBe(LAUNCH_READINESS_NOT_READY);
      // The copy half is satisfied, so the operational half is the sole reason.
      expect(verdict.copyApproval).toBe("approved");
      expect(verdict.reasons).toHaveLength(1);
    }
  });

  it("treats an unreadable or incomplete operational result as not ready", async () => {
    const { config } = await scratchCampaign();
    await approveCurrentCopy(config);
    for (const readiness of [null, undefined, {}, { gates: null }, { gates: { infrastructureProvisioned: true } }, "nope"]) {
      const verdict = await evaluateLaunchReadinessForCampaign({ config, convexReadiness: readiness });
      expect(verdict.heading).toBe(LAUNCH_READINESS_NOT_READY);
      expect(verdict.operationalGates).toBeNull();
      expect(verdict.reasons.join(" ")).toContain("operational readiness could not be read");
    }
  });

  it("reports both halves when both fail", () => {
    const readiness = convexAllPass();
    readiness.gates.infrastructureProvisioned = false;
    const verdict = evaluateLaunchReadiness({
      convexReadiness: readiness,
      copyApproval: { status: "missing", reason: "The current email copy has not been approved yet." },
    });
    expect(verdict.heading).toBe(LAUNCH_READINESS_NOT_READY);
    expect(verdict.reasons).toHaveLength(2);
  });

  it("names which provisioning state it actually saw", () => {
    // Still running, finished with warnings, and outright failed are three different problems
    // with three different next steps. One sentence covering all of them sends a client to
    // look at the wrong thing.
    const cases: Array<[string, string]> = [
      ["queued", "has not finished yet"],
      ["running", "has not finished yet"],
      ["completed_with_warnings", "finished with warnings"],
      ["failed", "did not complete"],
      ["cancelled", "did not complete"],
    ];
    for (const [status, expected] of cases) {
      const verdict = evaluateLaunchReadiness({
        convexReadiness: convexWithOrderStatus(status),
        copyApproval: { status: "missing", reason: "The current email copy has not been approved yet." },
      });
      expect(verdict.heading, status).toBe(LAUNCH_READINESS_NOT_READY);
      expect(verdict.reasons.join(" "), status).toContain(expected);
    }
  });

  it("says the infrastructure has not been checked when nothing was ever recorded", () => {
    const readiness = convexAllPass();
    const verdict = evaluateLaunchReadiness({
      convexReadiness: {
        ...readiness,
        gates: { ...readiness.gates, infrastructureProvisioned: false },
        infrastructureOrder: null,
      },
      copyApproval: { status: "missing", reason: "The current email copy has not been approved yet." },
    });
    expect(verdict.reasons.join(" ")).toContain("has not been checked with the provider yet");
  });

  it("asks nobody to check SPF, DKIM or DMARC", () => {
    const readiness = convexAllPass();
    const verdict = evaluateLaunchReadiness({
      convexReadiness: {
        ...readiness,
        gates: Object.fromEntries(Object.keys(readiness.gates).map((name) => [name, false])),
      },
      copyApproval: { status: "missing", reason: "The current email copy has not been approved yet." },
    });
    // Every gate is failing, so every reason this evaluator can produce is on show. None of
    // them may send a client to inspect a DNS record the product cannot observe.
    expect(verdict.reasons.join(" ")).not.toMatch(/SPF|DKIM|DMARC|DNS/i);
  });

  it("never authorizes activation, sending, or automatic winner selection", async () => {
    const { config } = await scratchCampaign();
    await approveCurrentCopy(config);
    const before = JSON.stringify({
      sending: config.instantly.sending_authorized,
      activation: config.instantly.activation_allowed,
      paused: config.instantly.paused_only,
      winner: config.ab_testing.winner_selection,
      providerCalls: config.pipeline.provider_calls_enabled,
      cost: config.pipeline.max_cost_usd,
    });
    const verdict = await evaluateLaunchReadinessForCampaign({ config, convexReadiness: convexAllPass() });
    expect(verdict.heading).toBe(LAUNCH_READINESS_PASS);
    // A pass is a statement about readiness, never a permission.
    expect(config.instantly.sending_authorized).toBe(false);
    expect(config.instantly.activation_allowed).toBe(false);
    expect(config.instantly.paused_only).toBe(true);
    expect(config.ab_testing.winner_selection).toBe("manual");
    expect(JSON.stringify({
      sending: config.instantly.sending_authorized,
      activation: config.instantly.activation_allowed,
      paused: config.instantly.paused_only,
      winner: config.ab_testing.winner_selection,
      providerCalls: config.pipeline.provider_calls_enabled,
      cost: config.pipeline.max_cost_usd,
    })).toBe(before);
    expect(JSON.stringify(verdict)).not.toMatch(/authoriz|activate|send now/i);
  });

  it("agrees with the copy-approval evaluator it composes", async () => {
    const { config } = await scratchCampaign();
    await approveCurrentCopy(config);
    const [markdown, variables, ab] = await Promise.all([
      readFile(config.references.sequence, "utf8"),
      readFile(config.references.variable_contract, "utf8"),
      readFile(config.references.ab_schema, "utf8"),
    ]);
    const canonical = buildCanonicalCopy(config, markdown, JSON.parse(variables), JSON.parse(ab));
    const direct = evaluateCopyApproval(canonical, await loadCopyApproval(config), config);
    const verdict = await evaluateLaunchReadinessForCampaign({ config, convexReadiness: convexAllPass() });
    expect(verdict.copyApproval).toBe(direct.status);
  });
});
