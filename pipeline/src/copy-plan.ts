import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CopyIdentityInput } from "./instantly-campaign-preparation";

/**
 * The copy contract as it exists before any sending infrastructure.
 *
 * Written when copy is generated, so the client can be shown and can approve exactly what they
 * will send before a quote, a purchase, domains, mailboxes, warmup, or an Instantly campaign.
 * It carries only what the copy depends on: which emails there are, in what order, how long the
 * wait is before each later one, and whether an alternate wording is active for a step.
 *
 * It deliberately holds no mailbox, domain, order, run, schedule or provider identity. Adding any
 * of those later cannot change the approved copy.
 */
export type CampaignCopyPlan = CopyIdentityInput & {
  schema_version: 1;
  sequence: { steps: Array<{ position: number; role: string; delay_days: number; active: true }> };
  ab_testing: {
    enabled: boolean;
    winner_selection: "manual";
    minimum_variants_per_step: Record<string, number>;
  };
  references: { sequence: string; variable_contract: string; ab_schema: string };
};

export const COPY_PLAN_FILENAME = "copy-plan.json";

export class CopyPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CopyPlanError";
  }
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CopyPlanError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new CopyPlanError(`${label} must be a nonempty string`);
  return value.trim();
}

function wholeNumber(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new CopyPlanError(`${label} must be a non-negative whole number`);
  }
  return value as number;
}

export function validateCampaignCopyPlan(value: unknown): CampaignCopyPlan {
  const root = object(value, "copy plan");
  if (root.schema_version !== 1) throw new CopyPlanError("copy plan schema_version must be 1");
  const campaignSlug = text(root.campaign_slug, "copy plan campaign_slug");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(campaignSlug)) throw new CopyPlanError("copy plan campaign_slug is invalid");

  const sequence = object(root.sequence, "copy plan sequence");
  if (!Array.isArray(sequence.steps) || sequence.steps.length < 1 || sequence.steps.length > 10) {
    throw new CopyPlanError("copy plan sequence must declare between 1 and 10 steps");
  }
  const roles = new Set<string>();
  const steps = sequence.steps.map((raw, index) => {
    const step = object(raw, `copy plan sequence step ${index + 1}`);
    const position = wholeNumber(step.position, `copy plan step ${index + 1} position`);
    if (position !== index + 1) throw new CopyPlanError("copy plan sequence steps must be numbered in order from 1");
    const role = text(step.role, `copy plan step ${index + 1} role`).toLowerCase();
    if (roles.has(role)) throw new CopyPlanError(`copy plan repeats the step role ${role}`);
    roles.add(role);
    const delayDays = wholeNumber(step.delay_days, `copy plan step ${index + 1} delay_days`);
    if (index === 0 && delayDays !== 0) throw new CopyPlanError("the first copy plan step must start on day 0");
    if (step.active !== true) throw new CopyPlanError(`copy plan step ${index + 1} must be active`);
    return { position, role, delay_days: delayDays, active: true as const };
  });

  const abTesting = object(root.ab_testing, "copy plan ab_testing");
  if (typeof abTesting.enabled !== "boolean") throw new CopyPlanError("copy plan ab_testing.enabled must be boolean");
  // A winner is always a person's decision; the plan may not express anything else.
  if (abTesting.winner_selection !== "manual") throw new CopyPlanError("copy plan ab_testing.winner_selection must be manual");
  const minimums = object(abTesting.minimum_variants_per_step, "copy plan ab_testing.minimum_variants_per_step");
  const minimumVariantsPerStep: Record<string, number> = {};
  for (const [role, count] of Object.entries(minimums)) {
    if (!roles.has(role.toLowerCase())) throw new CopyPlanError(`copy plan declares variants for unknown step role ${role}`);
    minimumVariantsPerStep[role.toLowerCase()] = wholeNumber(count, `copy plan minimum variants for ${role}`);
  }
  if (!abTesting.enabled && Object.values(minimumVariantsPerStep).some((count) => count > 0)) {
    throw new CopyPlanError("copy plan requires variants while A/B testing is disabled");
  }

  const references = object(root.references, "copy plan references");
  return {
    schema_version: 1,
    campaign_slug: campaignSlug,
    sequence: { steps },
    ab_testing: {
      enabled: abTesting.enabled,
      winner_selection: "manual",
      minimum_variants_per_step: minimumVariantsPerStep,
    },
    references: {
      sequence: text(references.sequence, "copy plan references.sequence"),
      variable_contract: text(references.variable_contract, "copy plan references.variable_contract"),
      ab_schema: text(references.ab_schema, "copy plan references.ab_schema"),
    },
  };
}

export function campaignCopyPlanPath(campaignDirectory: string): string {
  return resolve(campaignDirectory, "copy", COPY_PLAN_FILENAME);
}

export async function loadCampaignCopyPlan(path: string): Promise<CampaignCopyPlan> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new CopyPlanError(`copy plan not found: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CopyPlanError("copy plan is not valid JSON");
  }
  return validateCampaignCopyPlan(parsed);
}

/** The copy plan that sits beside a sequence artifact, or null when none has been written yet. */
export async function loadCopyPlanBesideSequence(sequencePath: string): Promise<CampaignCopyPlan | null> {
  const path = resolve(sequencePath, "..", COPY_PLAN_FILENAME);
  try {
    await readFile(path, "utf8");
  } catch {
    return null;
  }
  return loadCampaignCopyPlan(path);
}

/**
 * Confirms a later campaign config still describes the copy the client approved. A config whose
 * sequence or A/B selection has drifted from the plan is refused rather than silently preferred.
 */
export function assertConfigMatchesCopyPlan(config: CopyIdentityInput, plan: CampaignCopyPlan): void {
  if (config.campaign_slug !== plan.campaign_slug) {
    throw new CopyPlanError(`campaign config is for ${config.campaign_slug}, but the copy plan is for ${plan.campaign_slug}`);
  }
  const asText = (input: CopyIdentityInput) => JSON.stringify({
    steps: input.sequence.steps.map((step) => ({
      position: step.position, role: step.role.toLowerCase(), delay_days: step.delay_days,
    })),
    enabled: input.ab_testing.enabled,
    minimums: Object.fromEntries(Object.entries(input.ab_testing.minimum_variants_per_step)
      .map(([role, count]): [string, number] => [role.toLowerCase(), count])
      .sort((left, right) => left[0].localeCompare(right[0]))),
  });
  if (asText(config) !== asText(plan)) {
    throw new CopyPlanError(
      "the campaign config's sequence or A/B selection no longer matches the approved copy plan."
      + " Regenerate the config from the copy plan, or have the client approve the new copy.");
  }
}
