import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";

export type Environment = "development" | "staging" | "production";

/**
 * Where a campaign's sending domains and inboxes came from. `inbox-insiders` is an order this
 * product placed or recovered. `existing-mailboxes` is inboxes the client already owns and has
 * connected to Instantly, on domains bought anywhere.
 */
export const INFRASTRUCTURE_PROVIDERS = ["inbox-insiders", "existing-mailboxes"] as const;
export type InfrastructureProvider = typeof INFRASTRUCTURE_PROVIDERS[number];

export type CampaignConfig = {
  schema_version: 1;
  campaign_slug: string;
  environment: Environment;
  client: {
    brand_name: string;
    sender_name: string;
    website_url: string;
    main_website_domain: string;
  };
  infrastructure: {
    provider: InfrastructureProvider;
    state: "pending_setup" | "provisioning" | "warmup_in_progress" | "ready";
    sending_domains: string[];
    sending_mailboxes: string[];
    /** The highest inbox count on one domain. Inbox Insiders domains all hold exactly this many. */
    mailboxes_per_domain: number;
    mailbox_count: number;
    /** Inbox Insiders only. */
    order_id?: string;
    /** Inbox Insiders only. */
    request_run_id?: string;
    mailbox_provisioning_confirmed: boolean;
    instantly_connection_confirmed: boolean;
    warmup_started: boolean;
    order_status?: "completed";
    sending_domains_provisioned?: number;
    mailboxes_provisioned?: number;
    instantly_visible_mailbox_count?: number;
    instantly_reconciliation?: "passed";
    active_account_count?: number;
    setup_pending_count?: number;
    warmup_active_count?: number;
    warmup_state?: "in_progress" | "complete";
    warmup_started_at?: string;
    warmup_score_observed?: number;
    validation_source?: "instantly_v2_api";
    validated_at?: string;
    warmup_complete?: boolean;
    ready_for_sending?: boolean;
  };
  pipeline: {
    provider_calls_enabled: boolean;
    lock_timeout_seconds: number;
    lead_cap: number;
    max_cost_usd: number;
  };
  references: {
    strategy: string;
    sequence: string;
    variable_contract: string;
    ab_schema: string;
    apify_source_config: string;
    email_enrichment_config: string;
    email_verification_config: string;
  };
  personalization: { enabled: boolean };
  ab_testing: {
    enabled: boolean;
    winner_selection: "manual";
    minimum_variants_per_step: Record<string, number>;
  };
  sequence: {
    threading: "same_thread";
    format: "plain_text";
    one_clear_cta: true;
    stop_follow_up_on_positive_reply: true;
    email_1_calendar_link_allowed: false;
    attachments_allowed: false;
    steps: Array<{ position: number; role: string; delay_days: number; active: true }>;
  };
  instantly: {
    sync_enabled: boolean;
    campaign_name: string;
    schedule: {
      name: string;
      timezone: string;
      from: string;
      to: string;
      days: Record<"0" | "1" | "2" | "3" | "4" | "5" | "6", boolean>;
    };
    paused_only: true;
    open_tracking: false;
    link_tracking: false;
    activation_allowed: false;
    sending_authorized: false;
  };
};

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function integer(value: unknown, label: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }
  return value as number;
}

function nonnegativeNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a nonnegative number`);
  }
  return value;
}

function relativePath(value: unknown, label: string): string {
  const path = text(value, label);
  if (path.startsWith("/") || path.split("/").includes("..")) {
    throw new Error(`${label} must be a repository-relative path`);
  }
  return path;
}

function domain(value: unknown, label: string): string {
  const normalized = text(value, label).toLowerCase().replace(/\.$/, "");
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(normalized)) {
    throw new Error(`${label} must be a valid domain`);
  }
  return normalized;
}

function email(value: unknown, label: string): string {
  const normalized = text(value, label).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(normalized)) throw new Error(`${label} must be a valid email`);
  return normalized;
}

function exactBoolean(value: unknown, expected: boolean, label: string): boolean {
  const result = boolean(value, label);
  if (result !== expected) throw new Error(`${label} must be ${expected}`);
  return result;
}

function isoTimestamp(value: unknown, label: string): string {
  const result = text(value, label);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(result) || Number.isNaN(Date.parse(result))) {
    throw new Error(`${label} must be an ISO-8601 UTC timestamp`);
  }
  return result;
}

export function validateCampaignConfig(value: unknown, expectedSlug?: string): CampaignConfig {
  const root = object(value, "campaign config");
  if (root.schema_version !== 1) throw new Error("campaign config schema_version must be 1");
  const campaignSlug = text(root.campaign_slug, "campaign_slug").toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(campaignSlug)) throw new Error("campaign_slug is invalid");
  if (expectedSlug !== undefined && campaignSlug !== expectedSlug) throw new Error("campaign_slug does not match requested campaign");
  if (!new Set(["development", "staging", "production"]).has(String(root.environment))) {
    throw new Error("environment must be development, staging, or production");
  }
  const client = object(root.client, "client");
  const infrastructure = object(root.infrastructure, "infrastructure");
  const pipeline = object(root.pipeline, "pipeline");
  const references = object(root.references, "references");
  const personalization = object(root.personalization, "personalization");
  const abTesting = object(root.ab_testing, "ab_testing");
  const sequence = object(root.sequence, "sequence");
  const instantly = object(root.instantly, "instantly");
  const instantlySchedule = object(instantly.schedule, "instantly.schedule");
  const instantlyScheduleDays = object(instantlySchedule.days, "instantly.schedule.days");
  const pausedOnly = boolean(instantly.paused_only, "instantly.paused_only");
  if (!pausedOnly) throw new Error("instantly.paused_only must be true");
  const scheduleFrom = text(instantlySchedule.from, "instantly.schedule.from");
  const scheduleTo = text(instantlySchedule.to, "instantly.schedule.to");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(scheduleFrom) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(scheduleTo)) {
    throw new Error("instantly schedule times must use HH:MM");
  }
  if (scheduleFrom >= scheduleTo) throw new Error("instantly schedule from must be before to");
  const scheduleDays = Object.fromEntries(
    ["0", "1", "2", "3", "4", "5", "6"].map((day) => [day, boolean(instantlyScheduleDays[day], `instantly.schedule.days.${day}`)]),
  ) as Record<"0" | "1" | "2" | "3" | "4" | "5" | "6", boolean>;
  if (Object.keys(instantlyScheduleDays).some((day) => !/^[0-6]$/.test(day))) throw new Error("instantly.schedule.days has an invalid day");
  if (!Object.values(scheduleDays).some(Boolean)) throw new Error("instantly schedule must enable at least one day");
  const websiteUrl = text(client.website_url, "client.website_url");
  let websiteDomain: string;
  try {
    const parsed = new URL(websiteUrl);
    if (parsed.protocol !== "https:" || parsed.pathname !== "/" || parsed.search || parsed.hash) throw new Error();
    websiteDomain = parsed.hostname.toLowerCase();
  } catch {
    throw new Error("client.website_url must be a root HTTPS URL");
  }
  const mainWebsiteDomain = domain(client.main_website_domain, "client.main_website_domain");
  if (websiteDomain !== mainWebsiteDomain) throw new Error("client website URL and main domain do not match");

  if (!(INFRASTRUCTURE_PROVIDERS as readonly unknown[]).includes(infrastructure.provider)) {
    throw new Error(`infrastructure.provider must be one of ${INFRASTRUCTURE_PROVIDERS.join(", ")}`);
  }
  const provider = infrastructure.provider as InfrastructureProvider;
  const fromOrder = provider === "inbox-insiders";
  if (!fromOrder) {
    // The client's own inboxes have no Inbox Insiders order behind them, so an order field here
    // would be an invented fact rather than a missing one.
    for (const key of ["order_id", "request_run_id", "order_status", "sending_domains_provisioned", "mailboxes_provisioned"]) {
      if (infrastructure[key] !== undefined) throw new Error(`infrastructure.${key} applies only to Inbox Insiders orders`);
    }
  }
  if (!new Set(["pending_setup", "provisioning", "warmup_in_progress", "ready"]).has(String(infrastructure.state))) {
    throw new Error("infrastructure.state is invalid");
  }
  if (!Array.isArray(infrastructure.sending_domains) || infrastructure.sending_domains.length === 0) {
    throw new Error("infrastructure.sending_domains must be a non-empty array");
  }
  const sendingDomains = infrastructure.sending_domains.map((value, index) => domain(value, `infrastructure.sending_domains[${index}]`));
  if (new Set(sendingDomains).size !== sendingDomains.length) throw new Error("sending domains must be unique");
  if (sendingDomains.includes(mainWebsiteDomain)) throw new Error("main website domain cannot be a sending domain");
  if (!Array.isArray(infrastructure.sending_mailboxes) || infrastructure.sending_mailboxes.length === 0) {
    throw new Error("infrastructure.sending_mailboxes must be a non-empty array");
  }
  const sendingMailboxes = infrastructure.sending_mailboxes.map((value, index) => email(value, `infrastructure.sending_mailboxes[${index}]`));
  if (new Set(sendingMailboxes).size !== sendingMailboxes.length) throw new Error("sending mailboxes must be unique");
  const mailboxDomains = sendingMailboxes.map((value) => value.slice(value.lastIndexOf("@") + 1));
  if (mailboxDomains.includes(mainWebsiteDomain)) throw new Error("main website domain cannot be a sending mailbox domain");
  if (mailboxDomains.some((value) => !sendingDomains.includes(value))) throw new Error("every sending mailbox must use a configured sending domain");
  const mailboxesPerDomain = integer(infrastructure.mailboxes_per_domain, "infrastructure.mailboxes_per_domain", 1, 100);
  const mailboxCount = integer(infrastructure.mailbox_count, "infrastructure.mailbox_count", 1, 10_000);
  if (sendingMailboxes.length !== mailboxCount) throw new Error("sending_mailboxes length must equal mailbox_count");
  const perDomainCounts = sendingDomains.map((sendingDomain) => mailboxDomains.filter((value) => value === sendingDomain).length);
  if (fromOrder) {
    // An Inbox Insiders order puts the same number of inboxes on every domain.
    if (mailboxCount !== sendingDomains.length * mailboxesPerDomain) {
      throw new Error("mailbox_count must equal sending domains times mailboxes_per_domain");
    }
    if (perDomainCounts.some((count) => count !== mailboxesPerDomain)) {
      throw new Error("each sending domain must have mailboxes_per_domain configured mailboxes");
    }
  } else {
    // A client's own domains can hold different numbers of inboxes.
    if (perDomainCounts.some((count) => count === 0)) throw new Error("each sending domain must have at least one configured mailbox");
    if (Math.max(...perDomainCounts) !== mailboxesPerDomain) {
      throw new Error("mailboxes_per_domain must equal the highest number of mailboxes on one sending domain");
    }
  }

  const postProvisioning = infrastructure.state === "warmup_in_progress" || infrastructure.state === "ready";
  const orderObservation = postProvisioning && fromOrder ? {
    order_status: text(infrastructure.order_status, "infrastructure.order_status") as "completed",
    sending_domains_provisioned: integer(infrastructure.sending_domains_provisioned, "infrastructure.sending_domains_provisioned", 1, 10_000),
    mailboxes_provisioned: integer(infrastructure.mailboxes_provisioned, "infrastructure.mailboxes_provisioned", 1, 10_000),
  } : {};
  const observedInfrastructure: Partial<CampaignConfig["infrastructure"]> = postProvisioning ? {
    ...orderObservation,
    instantly_visible_mailbox_count: integer(infrastructure.instantly_visible_mailbox_count, "infrastructure.instantly_visible_mailbox_count", 1, 10_000),
    instantly_reconciliation: text(infrastructure.instantly_reconciliation, "infrastructure.instantly_reconciliation") as "passed",
    active_account_count: integer(infrastructure.active_account_count, "infrastructure.active_account_count", 0, 10_000),
    setup_pending_count: integer(infrastructure.setup_pending_count, "infrastructure.setup_pending_count", 0, 10_000),
    warmup_active_count: integer(infrastructure.warmup_active_count, "infrastructure.warmup_active_count", 0, 10_000),
    warmup_state: text(infrastructure.warmup_state, "infrastructure.warmup_state") as "in_progress" | "complete",
    warmup_started_at: isoTimestamp(infrastructure.warmup_started_at, "infrastructure.warmup_started_at"),
    warmup_score_observed: integer(infrastructure.warmup_score_observed, "infrastructure.warmup_score_observed", 0, 100),
    validation_source: text(infrastructure.validation_source, "infrastructure.validation_source") as "instantly_v2_api",
    validated_at: isoTimestamp(infrastructure.validated_at, "infrastructure.validated_at"),
    warmup_complete: boolean(infrastructure.warmup_complete, "infrastructure.warmup_complete"),
    ready_for_sending: boolean(infrastructure.ready_for_sending, "infrastructure.ready_for_sending"),
  } : {};
  if (postProvisioning) {
    if (fromOrder) {
      if (observedInfrastructure.order_status !== "completed") throw new Error("infrastructure.order_status must be completed");
      if (observedInfrastructure.sending_domains_provisioned !== sendingDomains.length) throw new Error("sending_domains_provisioned must match sending domains");
      if (observedInfrastructure.mailboxes_provisioned !== mailboxCount) throw new Error("infrastructure.mailboxes_provisioned must match mailbox_count");
    }
    for (const [label, count] of [
      ["instantly_visible_mailbox_count", observedInfrastructure.instantly_visible_mailbox_count],
      ["active_account_count", observedInfrastructure.active_account_count],
      ["warmup_active_count", observedInfrastructure.warmup_active_count],
    ] as const) {
      if (count !== mailboxCount) throw new Error(`infrastructure.${label} must match mailbox_count`);
    }
    if (observedInfrastructure.instantly_reconciliation !== "passed") throw new Error("infrastructure.instantly_reconciliation must be passed");
    if (observedInfrastructure.setup_pending_count !== 0) throw new Error("infrastructure.setup_pending_count must be zero");
    if (observedInfrastructure.validation_source !== "instantly_v2_api") throw new Error("infrastructure.validation_source must be instantly_v2_api");
    if (!boolean(infrastructure.mailbox_provisioning_confirmed, "infrastructure.mailbox_provisioning_confirmed")) throw new Error("mailbox provisioning must be confirmed after provisioning");
    if (!boolean(infrastructure.instantly_connection_confirmed, "infrastructure.instantly_connection_confirmed")) throw new Error("Instantly connection must be confirmed after provisioning");
    if (!boolean(infrastructure.warmup_started, "infrastructure.warmup_started")) throw new Error("warmup must be started after provisioning");
    if (infrastructure.state === "warmup_in_progress") {
      if (observedInfrastructure.warmup_state !== "in_progress") throw new Error("warmup state must be in_progress");
      if (observedInfrastructure.warmup_complete) throw new Error("warmup_complete must be false while warmup is in progress");
      if (observedInfrastructure.ready_for_sending) throw new Error("ready_for_sending must be false while warmup is in progress");
    }
  }

  if (sequence.threading !== "same_thread") throw new Error("sequence.threading must be same_thread");
  if (sequence.format !== "plain_text") throw new Error("sequence.format must be plain_text");
  if (!Array.isArray(sequence.steps) || sequence.steps.length === 0) throw new Error("sequence.steps must be non-empty");
  const steps = sequence.steps.map((value, index) => {
    const step = object(value, `sequence.steps[${index}]`);
    const position = integer(step.position, `sequence.steps[${index}].position`, 1, 20);
    const role = text(step.role, `sequence.steps[${index}].role`).toLowerCase();
    if (!/^[a-z][a-z0-9_]*$/.test(role)) throw new Error(`sequence.steps[${index}].role is invalid`);
    return {
      position,
      role,
      delay_days: integer(step.delay_days, `sequence.steps[${index}].delay_days`, 0, 365),
      active: exactBoolean(step.active, true, `sequence.steps[${index}].active`) as true,
    };
  });
  if (steps.some((step, index) => step.position !== index + 1)) throw new Error("sequence positions must be contiguous and ordered");
  if (new Set(steps.map((step) => step.role)).size !== steps.length) throw new Error("sequence roles must be unique");
  if (steps[0].delay_days !== 0) throw new Error("the first sequence step must start on day 0");
  if (abTesting.winner_selection !== "manual") throw new Error("ab_testing.winner_selection must be manual");
  const minimumsValue = object(abTesting.minimum_variants_per_step, "ab_testing.minimum_variants_per_step");
  const minimumVariantsPerStep: Record<string, number> = {};
  for (const step of steps) {
    if (!(step.role in minimumsValue)) throw new Error(`ab_testing minimum is missing for ${step.role}`);
    minimumVariantsPerStep[step.role] = integer(
      minimumsValue[step.role], `ab_testing.minimum_variants_per_step.${step.role}`, 0, 100,
    );
  }
  const unexpectedMinimums = Object.keys(minimumsValue).filter((role) => !steps.some((step) => step.role === role));
  if (unexpectedMinimums.length > 0) throw new Error("ab_testing minimums contain an unconfigured sequence role");

  return {
    schema_version: 1,
    campaign_slug: campaignSlug,
    environment: root.environment as Environment,
    client: {
      brand_name: text(client.brand_name, "client.brand_name"),
      sender_name: text(client.sender_name, "client.sender_name"),
      website_url: websiteUrl,
      main_website_domain: mainWebsiteDomain,
    },
    infrastructure: {
      provider,
      state: infrastructure.state as "pending_setup" | "provisioning" | "warmup_in_progress" | "ready",
      sending_domains: sendingDomains,
      sending_mailboxes: sendingMailboxes,
      mailboxes_per_domain: mailboxesPerDomain,
      mailbox_count: mailboxCount,
      ...(fromOrder ? {
        order_id: text(infrastructure.order_id, "infrastructure.order_id"),
        request_run_id: text(infrastructure.request_run_id, "infrastructure.request_run_id"),
      } : {}),
      mailbox_provisioning_confirmed: boolean(infrastructure.mailbox_provisioning_confirmed, "infrastructure.mailbox_provisioning_confirmed"),
      instantly_connection_confirmed: boolean(infrastructure.instantly_connection_confirmed, "infrastructure.instantly_connection_confirmed"),
      warmup_started: boolean(infrastructure.warmup_started, "infrastructure.warmup_started"),
      ...observedInfrastructure,
    },
    pipeline: {
      provider_calls_enabled: boolean(pipeline.provider_calls_enabled, "pipeline.provider_calls_enabled"),
      lock_timeout_seconds: integer(pipeline.lock_timeout_seconds, "pipeline.lock_timeout_seconds", 60, 14_400),
      lead_cap: integer(pipeline.lead_cap, "pipeline.lead_cap", 1, 50_000),
      max_cost_usd: nonnegativeNumber(pipeline.max_cost_usd, "pipeline.max_cost_usd"),
    },
    references: {
      strategy: relativePath(references.strategy, "references.strategy"),
      sequence: relativePath(references.sequence, "references.sequence"),
      variable_contract: relativePath(references.variable_contract, "references.variable_contract"),
      ab_schema: relativePath(references.ab_schema, "references.ab_schema"),
      apify_source_config: relativePath(references.apify_source_config, "references.apify_source_config"),
      email_enrichment_config: relativePath(references.email_enrichment_config, "references.email_enrichment_config"),
      email_verification_config: relativePath(references.email_verification_config, "references.email_verification_config"),
    },
    personalization: { enabled: boolean(personalization.enabled, "personalization.enabled") },
    ab_testing: {
      enabled: boolean(abTesting.enabled, "ab_testing.enabled"),
      winner_selection: "manual",
      minimum_variants_per_step: minimumVariantsPerStep,
    },
    sequence: {
      threading: "same_thread",
      format: "plain_text",
      one_clear_cta: exactBoolean(sequence.one_clear_cta, true, "sequence.one_clear_cta") as true,
      stop_follow_up_on_positive_reply: exactBoolean(sequence.stop_follow_up_on_positive_reply, true, "sequence.stop_follow_up_on_positive_reply") as true,
      email_1_calendar_link_allowed: exactBoolean(sequence.email_1_calendar_link_allowed, false, "sequence.email_1_calendar_link_allowed") as false,
      attachments_allowed: exactBoolean(sequence.attachments_allowed, false, "sequence.attachments_allowed") as false,
      steps,
    },
    instantly: {
      sync_enabled: boolean(instantly.sync_enabled, "instantly.sync_enabled"),
      campaign_name: text(instantly.campaign_name, "instantly.campaign_name"),
      schedule: {
        name: text(instantlySchedule.name, "instantly.schedule.name"),
        timezone: text(instantlySchedule.timezone, "instantly.schedule.timezone"),
        from: scheduleFrom,
        to: scheduleTo,
        days: scheduleDays,
      },
      paused_only: true,
      open_tracking: exactBoolean(instantly.open_tracking, false, "instantly.open_tracking") as false,
      link_tracking: exactBoolean(instantly.link_tracking, false, "instantly.link_tracking") as false,
      activation_allowed: exactBoolean(instantly.activation_allowed, false, "instantly.activation_allowed") as false,
      sending_authorized: exactBoolean(instantly.sending_authorized, false, "instantly.sending_authorized") as false,
    },
  };
}

/**
 * Whether a campaign's environment and its Convex deployment agree.
 *
 * These are two separate settings that have to describe the same thing. A real client's
 * campaign runs in `production` against their project's production Convex deployment; an
 * internal test campaign runs in `development` against a development one. Crossing them is
 * always a mistake, and a quiet one: the work would run, write to the wrong database, and
 * look fine until somebody went looking for the data.
 *
 * The deployment type is read from the deploy key's own scope, which Convex fixes at issue
 * time, so this compares two facts rather than two intentions. A key whose scope cannot be
 * read is not treated as agreement.
 */
export function convexDeploymentScope(deployKey: unknown): "prod" | "dev" | null {
  const key = typeof deployKey === "string" ? deployKey.trim() : "";
  const match = /^(prod|dev):[a-z0-9-]+\|(.+)$/i.exec(key);
  if (!match || /\s/.test(key)) return null;
  return match[1]!.toLowerCase() as "prod" | "dev";
}

export function environmentMatchesDeployment(
  environment: Environment,
  deployKey: unknown,
): { ok: true } | { ok: false; reason: string } {
  const scope = convexDeploymentScope(deployKey);
  if (scope === null) {
    return { ok: false, reason: "convex_deploy_key_unreadable" };
  }
  if (environment === "production" && scope !== "prod") {
    return { ok: false, reason: "campaign_production_on_development_database" };
  }
  if (environment === "development" && scope !== "dev") {
    return { ok: false, reason: "campaign_development_on_production_database" };
  }
  // `staging` is not constrained: nothing in this product provisions one, so there is no
  // established pairing to enforce and inventing one would refuse a valid setup.
  return { ok: true };
}

export async function loadCampaignConfig(
  campaignSlug: string,
  repositoryRoot = process.cwd(),
  campaignsDirectory = resolve(repositoryRoot, "scripts", "campaigns"),
): Promise<CampaignConfig> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(campaignSlug)) throw new Error("requested campaign slug is invalid");
  const configPath = resolve(campaignsDirectory, campaignSlug, "campaign.config.json");
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch {
    throw new Error(`campaign config not found: ${configPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`campaign config is not valid JSON: ${configPath}`);
  }
  const config = validateCampaignConfig(parsed, campaignSlug);
  for (const path of Object.values(config.references)) {
    try {
      await access(resolve(repositoryRoot, path));
    } catch {
      throw new Error(`campaign reference not found: ${path}`);
    }
  }
  return config;
}
