import { access, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { validateCampaignConfig, type CampaignConfig, type Environment } from "./config";
import {
  assertCurrentCopyApproved,
  loadCopyApproval,
  type CopyApprovalRecord,
} from "./copy-approval";
import {
  campaignCopyPlanPath,
  loadCampaignCopyPlan,
  type CampaignCopyPlan,
} from "./copy-plan";
import { buildCanonicalCopy, type CanonicalCopyStep } from "./instantly-campaign-preparation";

/**
 * Generates the runtime contract `campaign.config.json` from two separate sources.
 *
 * The sequence and the A/B selection are copied from the approved copy plan, never re-authored, so
 * the runtime config cannot describe a different set of emails from the one the client approved.
 * Everything else — domains, mailboxes, order and run identifiers, provisioning and connection
 * confirmations, warmup state, the schedule and the pipeline limits — must be supplied as confirmed
 * facts. Nothing here invents, defaults or infers any of them: a fact that has not been confirmed is
 * reported as missing and no file is written.
 *
 * Generating a config grants nothing. It does not approve copy, does not change an existing copy
 * approval, and does not authorize spending, purchasing, uploading, activation or sending.
 */

export const CAMPAIGN_CONFIG_FILENAME = "campaign.config.json";
export const INFRASTRUCTURE_FACTS_FILENAME = "infrastructure-facts.json";

/** Fields the copy plan owns. Supplying them as infrastructure facts is refused, not merged. */
const COPY_OWNED_KEYS = ["campaign_slug", "sequence", "ab_testing"] as const;
const COPY_OWNED_REFERENCES = ["sequence", "variable_contract", "ab_schema"] as const;

/**
 * Instantly settings the product fixes rather than reads. Preparation is paused-only, tracking is
 * off, and activation and sending are authorized elsewhere by a person, so a facts file offering
 * any of them is refused rather than quietly ignored.
 */
const INSTANTLY_INVARIANT_KEYS = [
  "paused_only",
  "open_tracking",
  "link_tracking",
  "activation_allowed",
  "sending_authorized",
] as const;

const REQUIRED_REFERENCES = [
  "strategy",
  "apify_source_config",
  "email_enrichment_config",
  "email_verification_config",
] as const;

const OPTIONAL_INFRASTRUCTURE_KEYS = [
  "order_id",
  "request_run_id",
  "order_status",
  "sending_domains_provisioned",
  "mailboxes_provisioned",
  "instantly_visible_mailbox_count",
  "instantly_reconciliation",
  "active_account_count",
  "setup_pending_count",
  "warmup_active_count",
  "warmup_state",
  "warmup_started_at",
  "warmup_score_observed",
  "validation_source",
  "validated_at",
  "warmup_complete",
  "ready_for_sending",
] as const;

const REQUIRED_INFRASTRUCTURE_KEYS = [
  "provider",
  "state",
  "sending_domains",
  "sending_mailboxes",
  "mailboxes_per_domain",
  "mailbox_count",
  "mailbox_provisioning_confirmed",
  "instantly_connection_confirmed",
  "warmup_started",
] as const;

export class CampaignConfigGenerationError extends Error {
  /** Every reason generation could not proceed, so one run reports all of them. */
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join(" "));
    this.name = "CampaignConfigGenerationError";
    this.problems = problems;
  }
}

/**
 * The infrastructure and runtime facts generation requires, separate from the copy plan.
 *
 * These describe what has actually been ordered, provisioned, connected and configured. They are
 * supplied by whoever confirmed them; this module never fills one in.
 */
export type CampaignInfrastructureFacts = {
  environment: Environment;
  client: CampaignConfig["client"];
  infrastructure: CampaignConfig["infrastructure"];
  pipeline: CampaignConfig["pipeline"];
  references: Record<(typeof REQUIRED_REFERENCES)[number], string>;
  personalization: CampaignConfig["personalization"];
  instantly: {
    sync_enabled: boolean;
    campaign_name: string;
    schedule: CampaignConfig["instantly"]["schedule"];
  };
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks the supplied facts are present and of the right kind, naming every one that is not.
 *
 * Cross-field truth — that mailbox counts agree, that mailboxes sit on configured sending domains,
 * that post-provisioning evidence is complete — stays with `validateCampaignConfig`, which is the
 * single authority on a valid runtime contract. This pass exists so a missing fact is reported as
 * the missing fact it is rather than as a generic shape error.
 */
export function validateInfrastructureFacts(value: unknown): CampaignInfrastructureFacts {
  const problems: string[] = [];
  const root = isObject(value) ? value : {};
  if (!isObject(value)) problems.push("The infrastructure facts must be a JSON object.");

  for (const key of COPY_OWNED_KEYS) {
    if (key in root) {
      problems.push(
        `The infrastructure facts supply "${key}", but the approved copy plan owns it.`
        + " Remove it; the sequence and A/B selection are copied from the copy plan.");
    }
  }

  const section = (key: string): Record<string, unknown> => {
    const nested = root[key];
    if (!isObject(nested)) {
      problems.push(`The infrastructure facts are missing the "${key}" section.`);
      return {};
    }
    return nested;
  };

  const text = (holder: Record<string, unknown>, key: string, label: string): string => {
    const entry = holder[key];
    if (typeof entry !== "string" || !entry.trim()) {
      problems.push(`${label} has not been supplied. Record the confirmed value; it is not inferred.`);
      return "";
    }
    return entry.trim();
  };

  const bool = (holder: Record<string, unknown>, key: string, label: string): boolean => {
    const entry = holder[key];
    if (typeof entry !== "boolean") {
      problems.push(`${label} has not been confirmed as true or false.`);
      return false;
    }
    return entry;
  };

  const num = (holder: Record<string, unknown>, key: string, label: string): number => {
    const entry = holder[key];
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      problems.push(`${label} has not been supplied as a number.`);
      return 0;
    }
    return entry;
  };

  const strings = (holder: Record<string, unknown>, key: string, label: string): string[] => {
    const entry = holder[key];
    if (!Array.isArray(entry) || entry.length === 0
      || entry.some((item) => typeof item !== "string" || !item.trim())) {
      problems.push(`${label} has not been supplied. List the real values; none are generated here.`);
      return [];
    }
    return entry as string[];
  };

  const environment = root.environment;
  if (environment !== "development" && environment !== "staging" && environment !== "production") {
    problems.push('The environment has not been supplied as development, staging, or production.');
  }

  const client = section("client");
  const clientFacts = {
    brand_name: text(client, "brand_name", "The client brand name"),
    sender_name: text(client, "sender_name", "The sender name"),
    website_url: text(client, "website_url", "The client website URL"),
    main_website_domain: text(client, "main_website_domain", "The client main website domain"),
  };

  const infrastructure = section("infrastructure");
  for (const key of Object.keys(infrastructure)) {
    const known = (REQUIRED_INFRASTRUCTURE_KEYS as readonly string[]).includes(key)
      || (OPTIONAL_INFRASTRUCTURE_KEYS as readonly string[]).includes(key);
    if (!known) problems.push(`The infrastructure facts contain an unrecognised field "${key}".`);
  }
  const provider = text(infrastructure, "provider", "The infrastructure provider");
  text(infrastructure, "state", "The infrastructure state");
  strings(infrastructure, "sending_domains", "The sending domains");
  strings(infrastructure, "sending_mailboxes", "The sending mailboxes");
  num(infrastructure, "mailboxes_per_domain", "The number of mailboxes per sending domain");
  num(infrastructure, "mailbox_count", "The total mailbox count");
  // The client's own inboxes have no order. Whether an order field is wrongly present is the
  // runtime contract's call, so only its absence is reported here, and only for an order.
  if (provider !== "existing-mailboxes") {
    text(infrastructure, "order_id", "The Inbox Insiders order ID");
    text(infrastructure, "request_run_id", "The provisioning request run ID");
  }
  bool(infrastructure, "mailbox_provisioning_confirmed", "Whether mailbox provisioning is confirmed");
  bool(infrastructure, "instantly_connection_confirmed", "Whether the Instantly connection is confirmed");
  bool(infrastructure, "warmup_started", "Whether warmup has started");

  const pipeline = section("pipeline");
  const pipelineFacts = {
    provider_calls_enabled: bool(pipeline, "provider_calls_enabled", "Whether provider calls are enabled"),
    lock_timeout_seconds: num(pipeline, "lock_timeout_seconds", "The pipeline lock timeout in seconds"),
    lead_cap: num(pipeline, "lead_cap", "The pipeline lead cap"),
    max_cost_usd: num(pipeline, "max_cost_usd", "The pipeline maximum cost in USD"),
  };

  const references = section("references");
  for (const key of COPY_OWNED_REFERENCES) {
    if (key in references) {
      problems.push(
        `The infrastructure facts supply references.${key}, but the approved copy plan owns it.`);
    }
  }
  const referenceFacts = Object.fromEntries(REQUIRED_REFERENCES.map((key) => [
    key, text(references, key, `The ${key.replace(/_/g, " ")} reference path`),
  ])) as Record<(typeof REQUIRED_REFERENCES)[number], string>;

  const personalization = section("personalization");
  const personalizationFacts = {
    enabled: bool(personalization, "enabled", "Whether personalization is enabled"),
  };

  const instantly = section("instantly");
  for (const key of INSTANTLY_INVARIANT_KEYS) {
    if (key in instantly) {
      problems.push(
        `The infrastructure facts supply instantly.${key}, which generation does not accept.`
        + " Preparation stays paused with tracking off, and activation and sending are approved separately.");
    }
  }
  const schedule = isObject(instantly.schedule) ? instantly.schedule : {};
  if (!isObject(instantly.schedule)) problems.push("The Instantly sending schedule has not been supplied.");
  const days = isObject(schedule.days) ? schedule.days : null;
  if (days === null) problems.push("The Instantly sending schedule days have not been supplied.");
  const scheduleDays = Object.fromEntries((["0", "1", "2", "3", "4", "5", "6"] as const).map((day) => {
    const entry = days?.[day];
    // Only worth naming a day once the schedule itself exists; otherwise it is the same gap.
    if (days !== null && typeof entry !== "boolean") {
      problems.push(`The sending schedule does not say whether day ${day} is a sending day.`);
    }
    return [day, entry === true];
  })) as CampaignConfig["instantly"]["schedule"]["days"];
  const instantlyFacts = {
    sync_enabled: bool(instantly, "sync_enabled", "Whether Instantly sync is enabled"),
    campaign_name: text(instantly, "campaign_name", "The Instantly campaign name"),
    schedule: {
      name: text(schedule, "name", "The sending schedule name"),
      timezone: text(schedule, "timezone", "The sending schedule timezone"),
      from: text(schedule, "from", "The sending schedule start time"),
      to: text(schedule, "to", "The sending schedule end time"),
      days: scheduleDays,
    },
  };

  if (problems.length > 0) throw new CampaignConfigGenerationError(problems);

  return {
    environment: environment as Environment,
    client: clientFacts,
    // Validated in full by validateCampaignConfig, which owns the cross-field rules.
    infrastructure: infrastructure as unknown as CampaignConfig["infrastructure"],
    pipeline: pipelineFacts,
    references: referenceFacts,
    personalization: personalizationFacts,
    instantly: instantlyFacts,
  };
}

/**
 * Composes the runtime contract: the copy plan's sequence and A/B selection, verbatim, plus the
 * confirmed infrastructure facts. The constants below are product invariants rather than choices —
 * preparation stays paused-only, tracking stays off, and no authorization is granted here.
 */
export function buildCampaignConfig(
  plan: CampaignCopyPlan,
  facts: CampaignInfrastructureFacts,
): CampaignConfig {
  const composed = {
    schema_version: 1,
    campaign_slug: plan.campaign_slug,
    environment: facts.environment,
    client: facts.client,
    infrastructure: facts.infrastructure,
    pipeline: facts.pipeline,
    references: {
      strategy: facts.references.strategy,
      // The copy artifacts the approved plan points at, so the config cannot read different copy.
      sequence: plan.references.sequence,
      variable_contract: plan.references.variable_contract,
      ab_schema: plan.references.ab_schema,
      apify_source_config: facts.references.apify_source_config,
      email_enrichment_config: facts.references.email_enrichment_config,
      email_verification_config: facts.references.email_verification_config,
    },
    personalization: facts.personalization,
    ab_testing: {
      enabled: plan.ab_testing.enabled,
      winner_selection: plan.ab_testing.winner_selection,
      minimum_variants_per_step: { ...plan.ab_testing.minimum_variants_per_step },
    },
    sequence: {
      threading: "same_thread",
      format: "plain_text",
      one_clear_cta: true,
      stop_follow_up_on_positive_reply: true,
      email_1_calendar_link_allowed: false,
      attachments_allowed: false,
      steps: plan.sequence.steps.map((step) => ({ ...step })),
    },
    instantly: {
      sync_enabled: facts.instantly.sync_enabled,
      campaign_name: facts.instantly.campaign_name,
      schedule: facts.instantly.schedule,
      paused_only: true,
      open_tracking: false,
      link_tracking: false,
      activation_allowed: false,
      sending_authorized: false,
    },
  };
  try {
    return validateCampaignConfig(composed, plan.campaign_slug);
  } catch (error) {
    throw new CampaignConfigGenerationError([
      `The confirmed facts do not make a valid campaign config: ${error instanceof Error ? error.message : "unknown reason"}.`,
    ]);
  }
}

export type GeneratedCampaignConfig = {
  configPath: string;
  config: CampaignConfig;
  /** The copy approval the generated config is bound to, quoted so success is evidenced. */
  approval: CopyApprovalRecord;
  written: boolean;
};

async function readJson(path: string, label: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new CampaignConfigGenerationError([`${label} was not found at ${path}.`]);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new CampaignConfigGenerationError([`${label} is not valid JSON.`]);
  }
}

/**
 * Generates `campaign.config.json` for one campaign, or explains why it cannot.
 *
 * Order matters and every step fails closed: the copy plan must be valid, the copy artifacts it
 * names must still match it, the client must have durably approved that exact copy, the
 * infrastructure facts must be complete, and the composed config must pass the runtime contract's
 * own validation. Only then is anything written, so a failure never leaves a partial config behind.
 */
export async function generateCampaignConfig(options: {
  campaignSlug: string;
  repositoryRoot?: string;
  campaignsDirectory?: string;
  /** False checks everything and reports the result without writing. */
  write?: boolean;
}): Promise<GeneratedCampaignConfig> {
  const repositoryRoot = options.repositoryRoot ?? process.cwd();
  const campaignsDirectory = options.campaignsDirectory ?? resolve(repositoryRoot, "scripts", "campaigns");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(options.campaignSlug)) {
    throw new CampaignConfigGenerationError(["The requested campaign slug is invalid."]);
  }
  const campaignDirectory = resolve(campaignsDirectory, options.campaignSlug);
  const configPath = resolve(campaignDirectory, CAMPAIGN_CONFIG_FILENAME);

  const plan = await loadCampaignCopyPlan(campaignCopyPlanPath(campaignDirectory));
  if (plan.campaign_slug !== options.campaignSlug) {
    throw new CampaignConfigGenerationError([
      `The copy plan in this directory is for campaign "${plan.campaign_slug}", not "${options.campaignSlug}".`,
    ]);
  }

  // The copy as it stands now. A plan that no longer matches its artifacts fails here, before any
  // runtime contract is produced from it.
  const [markdown, variableJson, abJson] = await Promise.all([
    readFile(resolve(repositoryRoot, plan.references.sequence), "utf8").catch(() => {
      throw new CampaignConfigGenerationError([`The approved sequence copy was not found at ${plan.references.sequence}.`]);
    }),
    readFile(resolve(repositoryRoot, plan.references.variable_contract), "utf8").catch(() => {
      throw new CampaignConfigGenerationError([`The variable contract was not found at ${plan.references.variable_contract}.`]);
    }),
    readFile(resolve(repositoryRoot, plan.references.ab_schema), "utf8").catch(() => {
      throw new CampaignConfigGenerationError([`The A/B schema was not found at ${plan.references.ab_schema}.`]);
    }),
  ]);
  let variableContract: unknown;
  let abSchema: unknown;
  try { variableContract = JSON.parse(variableJson); }
  catch { throw new CampaignConfigGenerationError(["The variable contract is not valid JSON."]); }
  try { abSchema = JSON.parse(abJson); }
  catch { throw new CampaignConfigGenerationError(["The A/B schema is not valid JSON."]); }

  let canonical: CanonicalCopyStep[];
  try {
    canonical = buildCanonicalCopy(plan, markdown, variableContract, abSchema);
  } catch (error) {
    throw new CampaignConfigGenerationError([
      "The approved copy plan no longer matches the copy artifacts, so no runtime config can be generated from it:"
      + ` ${error instanceof Error ? error.message : "unknown reason"}.`,
    ]);
  }

  // Reading approval never changes it. Generating a runtime contract is not an approval step.
  const approvalSource = { references: { sequence: resolve(repositoryRoot, plan.references.sequence) } };
  let approval: CopyApprovalRecord;
  try {
    approval = assertCurrentCopyApproved(canonical, await loadCopyApproval(approvalSource), plan);
  } catch (error) {
    throw new CampaignConfigGenerationError([
      `The current copy is not durably approved, so no launchable runtime config may be generated: ${error instanceof Error ? error.message : "unknown reason"}`,
    ]);
  }

  const facts = validateInfrastructureFacts(
    await readJson(resolve(campaignDirectory, INFRASTRUCTURE_FACTS_FILENAME), "The confirmed infrastructure facts"),
  );
  const config = buildCampaignConfig(plan, facts);

  // Every referenced artifact must exist before anything is written, so a generated config is never
  // valid on paper and broken on disk.
  const missingReferences: string[] = [];
  for (const path of Object.values(config.references)) {
    try {
      await access(resolve(repositoryRoot, path));
    } catch {
      missingReferences.push(`The referenced file ${path} does not exist.`);
    }
  }
  if (missingReferences.length > 0) throw new CampaignConfigGenerationError(missingReferences);

  if (options.write === false) return { configPath, config, approval, written: false };

  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  // Re-read from disk so a reported success proves a usable file, not merely a computed one.
  let confirmed: unknown;
  try {
    confirmed = JSON.parse(await readFile(configPath, "utf8"));
    validateCampaignConfig(confirmed, plan.campaign_slug);
  } catch {
    await rm(configPath, { recursive: false, force: true });
    throw new CampaignConfigGenerationError([
      "The generated campaign config could not be confirmed after writing, so it was removed. Nothing was generated.",
    ]);
  }
  return { configPath, config, approval, written: true };
}
