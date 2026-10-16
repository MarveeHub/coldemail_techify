import { createHash } from "node:crypto";
import { assertCurrentCopyApproved, loadCopyApproval } from "./copy-approval";
import { assertConfigMatchesCopyPlan, loadCopyPlanBesideSequence } from "./copy-plan";
import { readFile } from "node:fs/promises";
import type { CampaignConfig } from "./config";
import { parseInstantlyRandomOptions } from "./lead-copy-materialization";
import type { InstantlyCampaign } from "./providers/instantly";

export type InstantlyCampaignVariantInput = {
  subject: string;
  body: string;
  v_disabled: false;
};

export type InstantlyCampaignStepInput = {
  type: "email";
  delay: number;
  delay_unit: "days";
  variants: InstantlyCampaignVariantInput[];
};

export type DesiredInstantlyCampaign = {
  name: string;
  campaign_schedule: {
    schedules: Array<{
      name: string;
      timing: { from: string; to: string };
      days: Record<"0" | "1" | "2" | "3" | "4" | "5" | "6", boolean>;
      timezone: string;
    }>;
  };
  sequences: [{ steps: InstantlyCampaignStepInput[] }];
  email_list: string[];
  text_only: true;
  first_email_text_only: true;
  stop_on_reply: true;
  link_tracking: false;
  open_tracking: false;
  auto_variant_select: null;
  allow_risky_contacts: false;
  disable_bounce_protect: false;
};

/**
 * The only configuration the copy itself depends on.
 *
 * Deliberately excludes infrastructure, schedule and provider identity, so the copy a client
 * approves can be identified before any sending infrastructure exists. `CampaignConfig`
 * structurally satisfies this, so preparation and approval share one identity.
 */
export type CopyIdentityInput = {
  campaign_slug: string;
  sequence: { steps: Array<{ position: number; role: string; delay_days: number }> };
  ab_testing: { enabled: boolean; minimum_variants_per_step: Record<string, number> };
};

/** One email as the recipient would receive it, with its active alternate wordings. */
export type CanonicalCopyStep = {
  position: number;
  role: string;
  delay_days: number;
  variants: Array<{ subject: string; body: string }>;
};

export type InstantlyCampaignReconciliation = {
  matches: boolean;
  mismatches: string[];
  desiredSha256: string;
};

const INSTANTLY_WEEKDAY_BY_KEY = {
  "0": "sunday",
  "1": "monday",
  "2": "tuesday",
  "3": "wednesday",
  "4": "thursday",
  "5": "friday",
  "6": "saturday",
} as const;

type InstantlyDayKey = keyof typeof INSTANTLY_WEEKDAY_BY_KEY;
type SemanticWeekday = (typeof INSTANTLY_WEEKDAY_BY_KEY)[InstantlyDayKey];
type InstantlyScheduleDays = Record<InstantlyDayKey, boolean>;
type SemanticScheduleDays = Record<SemanticWeekday, boolean>;

type VariableDefinition = {
  used_in_copy?: unknown;
  fallback?: { mode?: unknown; value?: unknown };
};

type VariantCandidate = {
  sequence_position?: unknown;
  role?: unknown;
  variant_id?: unknown;
  subject?: unknown;
  body?: unknown;
  enabled_for_launch?: unknown;
};

function splitSentencesForColdEmail(value: string): string[] {
  const sentences = value.match(/[^.!?]+[.!?]+(?:["')\]]+)?|[^.!?]+$/g) ?? [value];
  return sentences.map((sentence) => sentence.trim()).filter(Boolean);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function normalizeInstantlyMergeVariables(value: string): string {
  return value
    .replaceAll("{{company}}", "{{companyName}}")
    .replaceAll("{{first_name}}", "{{firstName}}");
}

// Instantly's editor preserves blank lines when content divs have an empty div between them.
// Plain-text newlines collapse in the editor, so provider payloads use this exact HTML shape.
function paragraphsToInstantlyHtml(paragraphs: string[]): string {
  return paragraphs
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph, index) => {
      const div = `<div>${escapeHtml(normalizeInstantlyMergeVariables(paragraph))}</div>`;
      return index === 0 ? div : `<div><br /></div>${div}`;
    })
    .join("\n");
}

export function formatInstantlyEmailBody(body: string): string {
  const trimmed = body.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return "";

  const existingParagraphs = trimmed
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.replace(/\n+/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);

  if (existingParagraphs.length > 1) return paragraphsToInstantlyHtml(existingParagraphs);

  const singleParagraph = existingParagraphs[0] ?? trimmed.replace(/\n+/g, " ").replace(/\s+/g, " ");
  const paragraphs: string[] = [];
  const icebreakerMatch = singleParagraph.match(/^(\{\{icebreaker\}\})\s+(.+)$/i);
  const bodyWithoutIcebreaker = icebreakerMatch?.[2] ?? singleParagraph;

  if (icebreakerMatch) {
    paragraphs.push(icebreakerMatch[1] ?? "{{icebreaker}}");
    paragraphs.push(...splitSentencesForColdEmail(bodyWithoutIcebreaker));
    return paragraphsToInstantlyHtml(paragraphs);
  }

  paragraphs.push(normalizeInstantlyMergeVariables(bodyWithoutIcebreaker));
  return paragraphsToInstantlyHtml(paragraphs);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

/**
 * A link destination in copy: a scheme, a www host, or a bare host with a path.
 *
 * It matches the shape of a destination, never a word. "Check your calendar" and "calendar invite"
 * are ordinary English and stay legal; "calendly.com/steph" is a place to click and does not. An
 * earlier version also matched the bare words "calendar" and "calendly", which rejected sentences
 * containing no link at all.
 *
 * `skills/cold-email-copywriting/scripts/lint-sequence.py` applies the same rule at the linting
 * stage. The two are deliberately kept identical; neither may be relaxed on its own.
 */
const LINK_DESTINATION = /https?:\/\/|www\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/\S/i;

function parseCanonicalSteps(markdown: string, config: CopyIdentityInput): Array<{ subject: string; body: string }> {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const headings = [...normalized.matchAll(/^## Email (\d+):\s*([^\n]+)$/gm)];
  if (headings.length !== config.sequence.steps.length) throw new Error("canonical sequence step count does not match campaign config");
  return headings.map((match, index) => {
    const start = (match.index ?? 0) + match[0].length;
    const end = headings[index + 1]?.index ?? normalized.length;
    const section = normalized.slice(start, end);
    const configured = config.sequence.steps[index];
    if (Number(match[1]) !== configured.position || match[2].trim().toLowerCase() !== configured.role) {
      throw new Error("canonical sequence ordering does not match campaign config");
    }
    const subject = section.match(/^- Subject: `([^`\n]+)`$/m)?.[1]?.trim();
    const bodyMarker = "### Body\n\n";
    const bodyStart = section.indexOf(bodyMarker);
    if (!subject || bodyStart < 0) throw new Error("canonical sequence subject or body is missing");
    const body = section.slice(bodyStart + bodyMarker.length).trim();
    if (!body) throw new Error("canonical sequence body is blank");
    if (/<\/?[a-z][^>]*>/i.test(body)) throw new Error("canonical sequence must remain plain text");
    if (index === 0 && LINK_DESTINATION.test(body)) throw new Error("Email 1 cannot contain a URL or scheduling link");
    return { subject, body };
  });
}

function validateVariables(steps: Array<{ subject: string; body: string }>, value: unknown): void {
  const root = record(value, "variable contract");
  const variables = record(root.variables, "variable contract variables") as Record<string, VariableDefinition>;
  for (const step of steps) {
    const source = `${step.subject}\n${step.body}`;
    const expressions = [...source.matchAll(/{{([^{}]+)}}/g)].map((match) => match[1].trim());
    const tokens: string[] = [];
    for (const expression of expressions) {
      const token = expression.match(/^([A-Za-z][A-Za-z0-9]*)$/)?.[1];
      if (token) {
        tokens.push(token);
        continue;
      }
      // One spintax rule, shared with the local renderer, so copy that validates here is copy
      // the render QA path can actually materialize.
      if (!parseInstantlyRandomOptions(expression)) throw new Error("campaign copy contains an unsupported merge expression");
    }
    for (const token of new Set(tokens)) {
      const definition = variables[token];
      if (!definition || definition.used_in_copy !== true) throw new Error(`merge variable ${token} is not declared for copy use`);
      if (definition.fallback?.mode !== "literal" || typeof definition.fallback.value !== "string" || !definition.fallback.value.trim()) {
        throw new Error(`merge variable ${token} requires a nonblank literal fallback`);
      }
    }
  }
}

function selectedVariants(value: unknown, config: CopyIdentityInput): Map<string, { subject: string; body: string }> {
  const root = record(value, "A/B schema");
  if (root.schema_version !== 1 || root.platform !== "instantly" || root.campaign_slug !== config.campaign_slug) {
    throw new Error("A/B schema identity does not match campaign config");
  }
  if (!Array.isArray(root.variants)) throw new Error("A/B schema variants must be an array");
  const configured = new Map(config.sequence.steps.map((step) => [step.role, step]));
  const selected = new Map<string, { subject: string; body: string }>();
  for (const raw of root.variants) {
    const variant = record(raw, "A/B variant") as VariantCandidate;
    if (typeof variant.enabled_for_launch !== "boolean") throw new Error("A/B variant enabled_for_launch must be boolean");
    if (!variant.enabled_for_launch) continue;
    if (typeof variant.role !== "string" || typeof variant.sequence_position !== "number") throw new Error("selected A/B variant identity is invalid");
    const step = configured.get(variant.role);
    if (!step || step.position !== variant.sequence_position) throw new Error("selected A/B variant is not configured for this sequence");
    if (selected.has(variant.role)) throw new Error(`exactly one selected B variant is allowed for ${variant.role}`);
    if (typeof variant.variant_id !== "string" || !variant.variant_id.trim() ||
        typeof variant.subject !== "string" || !variant.subject.trim() ||
        typeof variant.body !== "string" || !variant.body.trim()) {
      throw new Error("selected A/B variant copy is invalid");
    }
    selected.set(variant.role, { subject: variant.subject.trim(), body: variant.body.trim() });
  }
  for (const step of config.sequence.steps) {
    const expected = config.ab_testing.enabled && config.ab_testing.minimum_variants_per_step[step.role] > 0;
    if (expected !== selected.has(step.role)) throw new Error(`selected B variant requirement is not satisfied for ${step.role}`);
  }
  return selected;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, stable(child)]));
}

export function instantlyDaysToSemanticWeekdays(days: InstantlyScheduleDays): SemanticScheduleDays {
  return Object.fromEntries(
    Object.entries(INSTANTLY_WEEKDAY_BY_KEY).map(([key, weekday]) => [weekday, days[key as InstantlyDayKey]]),
  ) as SemanticScheduleDays;
}

function semanticSchedules(schedules: DesiredInstantlyCampaign["campaign_schedule"]["schedules"]): unknown[] {
  return schedules.map((schedule) => ({
    ...schedule,
    days: instantlyDaysToSemanticWeekdays(schedule.days),
  }));
}

export function desiredCampaignSha256(desired: DesiredInstantlyCampaign): string {
  return createHash("sha256").update(JSON.stringify(stable(desired))).digest("hex");
}

/** Instantly strips formatting whitespace between our divs and decodes basic HTML entities. */
function canonicalInstantlyBody(body: string): string {
  return body.replace(/>\s+</g, "><")
    .replaceAll("&#39;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function canonicalInstantlySequence(sequences: DesiredInstantlyCampaign["sequences"] | InstantlyCampaign["sequences"]): unknown {
  return sequences.map((sequence) => ({
    steps: sequence.steps.map((step) => ({
      ...step,
      variants: step.variants.map((variant) => ({ ...variant, body: canonicalInstantlyBody(variant.body) })),
    })),
  }));
}

/**
 * Builds the campaign that would be prepared, and refuses unless the client has approved this exact
 * copy. Structural validity is not approval: the wording a recipient reads is the client's decision,
 * and it is checked here because this is the last point before copy is written to Instantly.
 */
export async function loadDesiredInstantlyCampaign(config: CampaignConfig): Promise<DesiredInstantlyCampaign> {
  const [markdown, variableJson, abJson] = await Promise.all([
    readFile(config.references.sequence, "utf8"),
    readFile(config.references.variable_contract, "utf8"),
    readFile(config.references.ab_schema, "utf8"),
  ]);
  let variableContract: unknown;
  let abSchema: unknown;
  try { variableContract = JSON.parse(variableJson); } catch { throw new Error("variable contract is invalid JSON"); }
  try { abSchema = JSON.parse(abJson); } catch { throw new Error("A/B schema is invalid JSON"); }
  const desired = buildDesiredInstantlyCampaign(config, markdown, variableContract, abSchema);
  // The same canonical copy the client approved, so preparation and approval never disagree.
  const canonical = buildCanonicalCopy(config, markdown, variableContract, abSchema);
  const plan = await loadCopyPlanBesideSequence(config.references.sequence);
  if (plan) assertConfigMatchesCopyPlan(config, plan);
  assertCurrentCopyApproved(canonical, await loadCopyApproval(config), config);
  return desired;
}

/**
 * The exact copy that would be sent, in order: each step with its delay and every active wording.
 *
 * This is the one place canonical copy is derived. Approval fingerprints it and preparation wraps
 * it with infrastructure, so the two can never disagree about what "the copy" is.
 */
export function buildCanonicalCopy(
  config: CopyIdentityInput,
  markdown: string,
  variableContract: unknown,
  abSchema: unknown,
): CanonicalCopyStep[] {
  const canonicalSteps = parseCanonicalSteps(markdown, config);
  const selected = selectedVariants(abSchema, config);
  validateVariables([...canonicalSteps, ...[...selected.values()]], variableContract);
  return canonicalSteps.map((copy, index) => {
    const step = config.sequence.steps[index];
    const alternate = selected.get(step.role);
    return {
      position: step.position,
      role: step.role,
      delay_days: step.delay_days,
      variants: [copy, ...(alternate ? [alternate] : [])],
    };
  });
}

export function buildDesiredInstantlyCampaign(
  config: CampaignConfig,
  markdown: string,
  variableContract: unknown,
  abSchema: unknown,
): DesiredInstantlyCampaign {
  if (!config.instantly.paused_only || config.instantly.activation_allowed || config.instantly.sending_authorized) {
    throw new Error("campaign preparation requires paused-only configuration without sending authorization");
  }
  const canonical = buildCanonicalCopy(config, markdown, variableContract, abSchema);
  const steps = canonical.map((step, index): InstantlyCampaignStepInput => ({
    type: "email",
    // Instantly carries the wait before the NEXT email on the current step.
    delay: config.sequence.steps[index + 1]?.delay_days ?? 0,
    delay_unit: "days",
    variants: step.variants.map((variant) => ({
      subject: variant.subject,
      body: formatInstantlyEmailBody(variant.body),
      v_disabled: false as const,
    })),
  }));
  return {
    name: config.instantly.campaign_name,
    campaign_schedule: { schedules: [{
      name: config.instantly.schedule.name,
      timing: { from: config.instantly.schedule.from, to: config.instantly.schedule.to },
      days: config.instantly.schedule.days,
      timezone: config.instantly.schedule.timezone,
    }] },
    sequences: [{ steps }],
    email_list: [...config.infrastructure.sending_mailboxes].sort(),
    text_only: true,
    first_email_text_only: true,
    stop_on_reply: true,
    link_tracking: false,
    open_tracking: false,
    auto_variant_select: null,
    allow_risky_contacts: false,
    disable_bounce_protect: false,
  };
}

export function reconcileInstantlyCampaign(
  desired: DesiredInstantlyCampaign,
  remote: InstantlyCampaign,
): InstantlyCampaignReconciliation {
  const mismatches: string[] = [];
  if (remote.name !== desired.name) mismatches.push("campaign_name");
  if (remote.status.code !== 2) mismatches.push("campaign_not_paused");
  const remoteSchedule = remote.campaignSchedule.schedules;
  if (JSON.stringify(stable(semanticSchedules(remoteSchedule))) !== JSON.stringify(stable(semanticSchedules(desired.campaign_schedule.schedules)))) {
    mismatches.push("campaign_schedule");
  }
  if (JSON.stringify(stable(canonicalInstantlySequence(remote.sequences)))
    !== JSON.stringify(stable(canonicalInstantlySequence(desired.sequences)))) mismatches.push("sequence");
  if (JSON.stringify([...remote.emailList].sort()) !== JSON.stringify(desired.email_list)) mismatches.push("sender_accounts");
  if (remote.textOnly !== true || remote.firstEmailTextOnly !== true) mismatches.push("plain_text");
  if (remote.stopOnReply !== true) mismatches.push("stop_on_reply");
  if (remote.linkTracking !== false || remote.openTracking !== false) mismatches.push("tracking");
  if (remote.autoVariantSelect !== null) mismatches.push("automatic_variant_selection");
  if (remote.allowRiskyContacts !== false) mismatches.push("risky_contacts");
  if (remote.disableBounceProtect !== false) mismatches.push("bounce_protection");
  return { matches: mismatches.length === 0, mismatches, desiredSha256: desiredCampaignSha256(desired) };
}
