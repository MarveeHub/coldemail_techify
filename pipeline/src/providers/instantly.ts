import { reconcileInstantlyCampaign, type DesiredInstantlyCampaign } from "../instantly-campaign-preparation";
import type { InstantlyMailboxReconciliation } from "../instantly-reconciliation";

export const INSTANTLY_V2_BASE_URL = "https://api.instantly.ai/api/v2";

export type InstantlyWorkspaceContext =
  | { mode: "direct" }
  | { mode: "admin_subworkspace"; workspaceId: string };

export type InstantlyAccountStatus =
  | { code: 1; label: "active" }
  | { code: 2; label: "paused" }
  | { code: 3; label: "maintenance" }
  | { code: -1; label: "connection_error" }
  | { code: -2; label: "soft_bounce_error" }
  | { code: -3; label: "sending_error" };

export type InstantlyWarmupStatus =
  | { code: 0; label: "paused" }
  | { code: 1; label: "active" }
  | { code: -1; label: "banned" }
  | { code: -2; label: "spam_folder_unknown" }
  | { code: -3; label: "permanently_suspended" };

export type InstantlyStatusMessage = {
  code?: string;
  command?: string;
  response?: string;
  eMessage?: string;
  responseCode?: number;
};

export type InstantlyAccount = {
  email: string;
  status: InstantlyAccountStatus;
  warmupStatus: InstantlyWarmupStatus;
  setupPending: boolean;
  timestampWarmupStart: string | null;
  statWarmupScore: number | null;
  statusMessage: InstantlyStatusMessage | null;
};

export type CreateInstantlySmtpAccountInput = {
  email: string;
  firstName: string;
  lastName: string;
  password: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
};

export type WarmupCounts = {
  sent?: number;
  landedInbox?: number;
  landedSpam?: number;
  received?: number;
};

export type WarmupAggregate = WarmupCounts & {
  healthScore?: number;
  healthScoreLabel?: string;
};

export type WarmupAnalytics = {
  emailDateData: Record<string, Record<string, WarmupCounts>>;
  aggregateData: Record<string, WarmupAggregate>;
};

/**
 * Instantly's own reading of a sending domain's DNS, from `POST /accounts/test/vitals`.
 *
 * `indeterminate` names records whose lookup failed. Instantly says such a record may exist
 * and the test should be re-run, so it is kept rather than folded into a plain fail.
 */
export type InstantlyDomainVitals = {
  domain: string;
  allPass: boolean;
  mx: boolean;
  spf: boolean;
  dkim: boolean;
  dmarc: boolean;
  indeterminate: Array<"mx" | "spf" | "dkim" | "dmarc">;
};

export type InstantlyWarmupJob = {
  id: string;
  type: "update-warmup-accounts";
  status: "pending" | "in-progress" | "success" | "failed" | "draining" | "paused" | "cancelled";
  progress: number;
};

export type InstantlyCampaignStatus =
  | { code: -99; label: "account_suspended" }
  | { code: -1; label: "accounts_unhealthy" }
  | { code: -2; label: "bounce_protect" }
  | { code: 0; label: "draft" }
  | { code: 1; label: "active" }
  | { code: 2; label: "paused" }
  | { code: 3; label: "completed" }
  | { code: 4; label: "running_subsequences" };

export type InstantlyCampaign = {
  id: string;
  name: string;
  status: InstantlyCampaignStatus;
  campaignSchedule: DesiredInstantlyCampaign["campaign_schedule"];
  sequences: Array<{ steps: Array<{
    type: "email";
    delay: number;
    delay_unit: "days";
    variants: Array<{ subject: string; body: string; v_disabled: boolean }>;
  }> }>;
  emailList: string[];
  textOnly: boolean | null;
  firstEmailTextOnly: boolean | null;
  stopOnReply: boolean | null;
  linkTracking: boolean | null;
  openTracking: boolean | null;
  autoVariantSelect: Record<string, unknown> | null;
  allowRiskyContacts: boolean | null;
  disableBounceProtect: boolean | null;
};

export type InstantlyCampaignPreparationResult =
  | { status: "created_and_prepared" | "updated_and_prepared" | "already_prepared"; campaign: InstantlyCampaign; desiredSha256: string }
  | { status: "needs_review"; reason: string; campaign?: InstantlyCampaign };

export type InstantlyLeadIdentity = {
  id: string;
  email: string;
  campaignId: string | null;
};

export type InstantlyLeadLookupResult = {
  items: InstantlyLeadIdentity[];
  nextStartingAfter: string | null;
  truncated: boolean;
};

export type InstantlyPrimitive = string | number | boolean | null;

export type CreateInstantlyLeadInput = {
  campaignId: string;
  email: string;
  firstName?: string;
  firstNameTrusted: boolean;
  lastName?: string;
  companyName: string;
  jobTitle?: string;
  personalization: string;
  customVariables: Record<string, InstantlyPrimitive>;
};

export type CreateInstantlyLeadPayload = {
  campaign: string;
  email: string;
  first_name?: string;
  last_name?: string;
  company_name: string;
  job_title?: string;
  personalization: string;
  custom_variables: Record<string, InstantlyPrimitive>;
  skip_if_in_campaign: true;
  skip_if_in_workspace: true;
  verify_leads_on_import: false;
};

export type InstantlyErrorCode =
  | "instantly_invalid_request"
  | "instantly_unauthorized"
  | "instantly_plan_required"
  | "instantly_forbidden"
  | "instantly_edge_forbidden"
  | "instantly_not_found"
  | "instantly_rate_limited"
  | "instantly_timeout"
  | "instantly_provider_unavailable"
  | "instantly_response_invalid";

export class InstantlyProviderError extends Error {
  constructor(
    public readonly code: InstantlyErrorCode,
    public readonly status?: number,
    public readonly responseLayer: "instantly" | "edge" | "transport" = "instantly",
  ) {
    super(code);
    this.name = "InstantlyProviderError";
  }
}

export type InstantlyLeadFailureCategory =
  | "known_provider_rejection"
  | "timeout"
  | "connection_failure"
  | "provider_failure"
  | "malformed_response";

export class InstantlyLeadApiError extends Error {
  constructor(
    public readonly category: InstantlyLeadFailureCategory,
    public readonly outcomeUnknown: boolean,
    public readonly providerCode: InstantlyErrorCode,
    public readonly status?: number,
  ) {
    super(`instantly_lead_${category}`);
    this.name = "InstantlyLeadApiError";
  }
}

export type InstantlyTransport = (input: string, init: RequestInit) => Promise<Response>;

type ClientOptions = {
  apiKey: string;
  workspace?: InstantlyWorkspaceContext;
  timeoutMs?: number;
  transport?: InstantlyTransport;
};

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidResponse();
  return value as Record<string, unknown>;
}

function invalidResponse(): InstantlyProviderError {
  return new InstantlyProviderError("instantly_response_invalid");
}

function boundedString(value: unknown, maximum = 2_000): string {
  if (typeof value !== "string" || value.length > maximum) throw invalidResponse();
  return value;
}

function optionalString(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : boundedString(value);
}

function optionalNonnegativeNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw invalidResponse();
  return value;
}

function normalizedEmail(value: unknown): string {
  const email = boundedString(value, 320).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw invalidResponse();
  return email;
}

function uuid(value: unknown): string {
  const result = boundedString(value, 100).trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(result)) throw invalidResponse();
  return result;
}

function inputText(value: string, label: string, maximum: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > maximum || /[\r\n{}]/.test(normalized)) {
    throw new Error(`${label} is invalid`);
  }
  return normalized;
}

function optionalInputText(value: string | undefined, label: string, maximum: number): string | undefined {
  return value === undefined ? undefined : inputText(value, label, maximum);
}

function inputEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("lead email is invalid");
  return email;
}

function inputUuid(value: string, label: string): string {
  const id = value.trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    throw new Error(`${label} is invalid`);
  }
  return id;
}

function inputCustomVariables(value: Record<string, InstantlyPrimitive>): Record<string, InstantlyPrimitive> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Instantly custom variables must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > 50) throw new Error("Instantly custom variables exceed the supported bound");
  const result: Record<string, InstantlyPrimitive> = {};
  for (const [key, field] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(key)) throw new Error("Instantly custom variable name is invalid");
    if (field === null || typeof field === "boolean") {
      result[key] = field;
    } else if (typeof field === "number") {
      if (!Number.isFinite(field)) throw new Error("Instantly custom variable number is invalid");
      result[key] = field;
    } else if (typeof field === "string") {
      if (field.length > 2_000 || /[\r\n{}]/.test(field)) throw new Error("Instantly custom variable string is invalid");
      result[key] = field;
    } else {
      throw new Error("Instantly custom variable must be primitive");
    }
  }
  return result;
}

export function buildCreateInstantlyLeadPayload(input: CreateInstantlyLeadInput): CreateInstantlyLeadPayload {
  const campaign = inputUuid(input.campaignId, "Instantly campaign ID");
  const email = inputEmail(input.email);
  if (typeof input.firstNameTrusted !== "boolean") throw new Error("lead first-name trust must be explicit");
  const firstName = input.firstNameTrusted
    ? optionalInputText(input.firstName, "lead first name", 200)
    : undefined;
  const lastName = optionalInputText(input.lastName, "lead last name", 200);
  const companyName = inputText(input.companyName, "lead company name", 300);
  const jobTitle = optionalInputText(input.jobTitle, "lead job title", 300);
  const personalization = inputText(input.personalization, "lead personalization", 2_000);
  const customVariables = inputCustomVariables(input.customVariables);
  return {
    campaign,
    email,
    ...(firstName === undefined ? {} : { first_name: firstName }),
    ...(lastName === undefined ? {} : { last_name: lastName }),
    company_name: companyName,
    ...(jobTitle === undefined ? {} : { job_title: jobTitle }),
    personalization,
    custom_variables: customVariables,
    skip_if_in_campaign: true,
    skip_if_in_workspace: true,
    verify_leads_on_import: false,
  };
}

function parseLeadIdentity(value: unknown): InstantlyLeadIdentity {
  const lead = object(value);
  const campaignId = lead.campaign === undefined || lead.campaign === null ? null : uuid(lead.campaign);
  return { id: uuid(lead.id), email: normalizedEmail(lead.email), campaignId };
}

function parseLeadPage(value: unknown): { items: InstantlyLeadIdentity[]; nextStartingAfter?: string } {
  const page = object(value);
  if (!Array.isArray(page.items) || page.items.length > 100) throw invalidResponse();
  const nextStartingAfter = optionalString(page.next_starting_after);
  if (nextStartingAfter !== undefined && !nextStartingAfter.trim()) throw invalidResponse();
  return { items: page.items.map(parseLeadIdentity), nextStartingAfter };
}

function classifyLeadApiError(error: unknown, writeAttempt: boolean): InstantlyLeadApiError {
  const provider = error instanceof InstantlyProviderError ? error : invalidResponse();
  let category: InstantlyLeadFailureCategory;
  if (provider.code === "instantly_timeout") category = "timeout";
  else if (provider.code === "instantly_response_invalid") category = "malformed_response";
  else if (provider.code === "instantly_provider_unavailable") {
    category = provider.status === undefined ? "connection_failure" : "provider_failure";
  } else category = "known_provider_rejection";
  const outcomeUnknown = writeAttempt && (
    category === "timeout" || category === "connection_failure" ||
    category === "provider_failure" || category === "malformed_response"
  );
  return new InstantlyLeadApiError(category, outcomeUnknown, provider.code, provider.status);
}

export function mapAccountStatus(value: unknown): InstantlyAccountStatus {
  switch (value) {
    case 1: return { code: 1, label: "active" };
    case 2: return { code: 2, label: "paused" };
    case 3: return { code: 3, label: "maintenance" };
    case -1: return { code: -1, label: "connection_error" };
    case -2: return { code: -2, label: "soft_bounce_error" };
    case -3: return { code: -3, label: "sending_error" };
    default: throw invalidResponse();
  }
}

export function mapWarmupStatus(value: unknown): InstantlyWarmupStatus {
  switch (value) {
    case 0: return { code: 0, label: "paused" };
    case 1: return { code: 1, label: "active" };
    case -1: return { code: -1, label: "banned" };
    case -2: return { code: -2, label: "spam_folder_unknown" };
    case -3: return { code: -3, label: "permanently_suspended" };
    default: throw invalidResponse();
  }
}

export function mapCampaignStatus(value: unknown): InstantlyCampaignStatus {
  switch (value) {
    case -99: return { code: -99, label: "account_suspended" };
    case -1: return { code: -1, label: "accounts_unhealthy" };
    case -2: return { code: -2, label: "bounce_protect" };
    case 0: return { code: 0, label: "draft" };
    case 1: return { code: 1, label: "active" };
    case 2: return { code: 2, label: "paused" };
    case 3: return { code: 3, label: "completed" };
    case 4: return { code: 4, label: "running_subsequences" };
    default: throw invalidResponse();
  }
}

function parseStatusMessage(value: unknown): InstantlyStatusMessage | null {
  if (value === undefined || value === null) return null;
  const record = object(value);
  const responseCode = optionalNonnegativeNumber(record.responseCode);
  return {
    code: optionalString(record.code),
    command: optionalString(record.command),
    response: optionalString(record.response),
    eMessage: optionalString(record.e_message),
    responseCode,
  };
}

function parseAccount(value: unknown): InstantlyAccount {
  const record = object(value);
  if (typeof record.setup_pending !== "boolean") throw invalidResponse();
  let timestampWarmupStart: string | null = null;
  if (record.timestamp_warmup_start !== undefined && record.timestamp_warmup_start !== null) {
    timestampWarmupStart = boundedString(record.timestamp_warmup_start, 100);
    if (Number.isNaN(Date.parse(timestampWarmupStart))) throw invalidResponse();
  }
  let statWarmupScore: number | null = null;
  if (record.stat_warmup_score !== undefined && record.stat_warmup_score !== null) {
    const parsedScore = optionalNonnegativeNumber(record.stat_warmup_score);
    if (parsedScore === undefined || parsedScore > 100) throw invalidResponse();
    statWarmupScore = parsedScore;
  }
  return {
    email: normalizedEmail(record.email),
    status: mapAccountStatus(record.status),
    warmupStatus: mapWarmupStatus(record.warmup_status),
    setupPending: record.setup_pending,
    timestampWarmupStart,
    statWarmupScore,
    statusMessage: parseStatusMessage(record.status_message),
  };
}

function parseAccountPage(value: unknown): { items: InstantlyAccount[]; nextStartingAfter?: string } {
  const record = object(value);
  if (!Array.isArray(record.items)) throw invalidResponse();
  const nextStartingAfter = optionalString(record.next_starting_after);
  if (nextStartingAfter !== undefined && !nextStartingAfter.trim()) throw invalidResponse();
  return { items: record.items.map(parseAccount), nextStartingAfter };
}

function parseCounts(value: unknown, aggregate: boolean): WarmupCounts | WarmupAggregate {
  const record = object(value);
  const result: WarmupAggregate = {};
  const mappings = [
    ["sent", "sent"], ["landed_inbox", "landedInbox"],
    ["landed_spam", "landedSpam"], ["received", "received"],
  ] as const;
  for (const [providerKey, canonicalKey] of mappings) {
    const parsed = optionalNonnegativeNumber(record[providerKey]);
    if (parsed !== undefined) result[canonicalKey] = parsed;
  }
  if (aggregate) {
    const healthScore = optionalNonnegativeNumber(record.health_score);
    if (healthScore !== undefined) {
      if (healthScore > 100) throw invalidResponse();
      result.healthScore = healthScore;
    }
    const healthScoreLabel = optionalString(record.health_score_label);
    if (healthScoreLabel !== undefined) result.healthScoreLabel = healthScoreLabel;
  }
  return result;
}

function parseWarmupAnalytics(value: unknown): WarmupAnalytics {
  const root = object(value);
  const emailDateRaw = object(root.email_date_data);
  const aggregateRaw = object(root.aggregate_data);
  const emailDateData: Record<string, Record<string, WarmupCounts>> = {};
  for (const [email, datesValue] of Object.entries(emailDateRaw)) {
    const normalized = normalizedEmail(email);
    const dates = object(datesValue);
    emailDateData[normalized] = {};
    for (const [date, counts] of Object.entries(dates)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw invalidResponse();
      emailDateData[normalized][date] = parseCounts(counts, false);
    }
  }
  const aggregateData: Record<string, WarmupAggregate> = {};
  for (const [email, aggregate] of Object.entries(aggregateRaw)) {
    aggregateData[normalizedEmail(email)] = parseCounts(aggregate, true);
  }
  return { emailDateData, aggregateData };
}

const VITALS_RECORDS = ["mx", "spf", "dkim", "dmarc"] as const;

function parseDomainVitals(value: unknown): InstantlyDomainVitals {
  const record = object(value);
  const domain = boundedString(record.domain, 253).trim().toLowerCase();
  if (!domain) throw invalidResponse();
  // For public mailbox providers (gmail.com, outlook.com) Instantly answers with allPass alone.
  // That verdict covers every record; a bare failure names no record, so all count as unknown.
  if (VITALS_RECORDS.every((name) => record[name] === undefined) && record.indeterminate === undefined) {
    if (typeof record.allPass !== "boolean") throw invalidResponse();
    const pass = record.allPass;
    return { domain, allPass: pass, mx: pass, spf: pass, dkim: pass, dmarc: pass, indeterminate: pass ? [] : [...VITALS_RECORDS] };
  }
  const flags = Object.fromEntries(VITALS_RECORDS.map((name) => {
    if (typeof record[name] !== "boolean") throw invalidResponse();
    return [name, record[name] as boolean];
  })) as Record<typeof VITALS_RECORDS[number], boolean>;
  if (typeof record.allPass !== "boolean") throw invalidResponse();
  const indeterminateRaw = record.indeterminate ?? [];
  if (!Array.isArray(indeterminateRaw)) throw invalidResponse();
  const indeterminate = indeterminateRaw.map((entry) => {
    if (!(VITALS_RECORDS as readonly unknown[]).includes(entry)) throw invalidResponse();
    return entry as typeof VITALS_RECORDS[number];
  });
  return { domain, allPass: record.allPass, ...flags, indeterminate };
}

function parseAccountVitals(value: unknown): InstantlyDomainVitals[] {
  const root = object(value);
  const lists = [root.success_list ?? [], root.failure_list ?? []];
  if (lists.some((list) => !Array.isArray(list))) throw invalidResponse();
  const byDomain = new Map<string, InstantlyDomainVitals>();
  for (const entry of (lists as unknown[][]).flat().map(parseDomainVitals)) {
    // One domain reported twice is resolved toward the failing reading, never the passing one.
    const previous = byDomain.get(entry.domain);
    if (!previous || (previous.allPass && !entry.allPass)) byDomain.set(entry.domain, entry);
  }
  return [...byDomain.values()].sort((left, right) => left.domain.localeCompare(right.domain));
}

function parseWarmupJob(value: unknown): InstantlyWarmupJob {
  const job = object(value);
  const id = boundedString(job.id, 100).trim();
  if (!id) throw invalidResponse();
  if (job.type !== "update-warmup-accounts") throw invalidResponse();
  const statuses = new Set(["pending", "in-progress", "success", "failed", "draining", "paused", "cancelled"]);
  if (typeof job.status !== "string" || !statuses.has(job.status)) throw invalidResponse();
  const progress = optionalNonnegativeNumber(job.progress);
  if (progress === undefined || progress > 100) throw invalidResponse();
  return {
    id,
    type: "update-warmup-accounts",
    status: job.status as InstantlyWarmupJob["status"],
    progress,
  };
}

function nullableBoolean(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "boolean") throw invalidResponse();
  return value;
}

function parseCampaignSchedule(value: unknown): DesiredInstantlyCampaign["campaign_schedule"] {
  const root = object(value);
  if (!Array.isArray(root.schedules)) throw invalidResponse();
  return { schedules: root.schedules.map((entry) => {
    const schedule = object(entry);
    const timing = object(schedule.timing);
    const days = object(schedule.days);
    const parsedDays = Object.fromEntries(["0", "1", "2", "3", "4", "5", "6"].map((day) => {
      if (typeof days[day] !== "boolean") throw invalidResponse();
      return [day, days[day]];
    })) as DesiredInstantlyCampaign["campaign_schedule"]["schedules"][number]["days"];
    return {
      name: boundedString(schedule.name).trim(),
      timing: { from: boundedString(timing.from, 5), to: boundedString(timing.to, 5) },
      days: parsedDays,
      timezone: boundedString(schedule.timezone, 100),
    };
  }) };
}

function parseCampaignSequences(value: unknown): InstantlyCampaign["sequences"] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 1) throw invalidResponse();
  if (value.length === 0) return [];
  const sequence = object(value[0]);
  if (!Array.isArray(sequence.steps)) throw invalidResponse();
  const steps = sequence.steps.map((entry) => {
    const step = object(entry);
    if (step.type !== "email" || step.delay_unit !== "days" || !Number.isSafeInteger(step.delay) || (step.delay as number) < 0) throw invalidResponse();
    if (!Array.isArray(step.variants)) throw invalidResponse();
    const variants = step.variants.map((entry) => {
      const variant = object(entry);
      if (typeof variant.v_disabled !== "boolean") throw invalidResponse();
      return {
        subject: boundedString(variant.subject, 1_000),
        body: boundedString(variant.body, 100_000),
        v_disabled: variant.v_disabled,
      };
    });
    return {
      type: "email" as const,
      delay: step.delay as number,
      delay_unit: "days" as const,
      variants,
    };
  });
  return [{ steps }];
}

function parseCampaign(value: unknown): InstantlyCampaign {
  const campaign = object(value);
  const emailList = campaign.email_list === undefined || campaign.email_list === null ? [] : campaign.email_list;
  if (!Array.isArray(emailList)) throw invalidResponse();
  // Instantly omits this field when Auto Optimize is unconfigured and may
  // return null for the same state. Normalize both representations to off.
  const autoVariantSelect = campaign.auto_variant_select === undefined || campaign.auto_variant_select === null
    ? null
    : object(campaign.auto_variant_select);
  return {
    id: uuid(campaign.id),
    name: boundedString(campaign.name).trim(),
    status: mapCampaignStatus(campaign.status),
    campaignSchedule: parseCampaignSchedule(campaign.campaign_schedule),
    sequences: parseCampaignSequences(campaign.sequences),
    emailList: emailList.map(normalizedEmail),
    textOnly: nullableBoolean(campaign.text_only),
    firstEmailTextOnly: nullableBoolean(campaign.first_email_text_only),
    stopOnReply: nullableBoolean(campaign.stop_on_reply),
    linkTracking: nullableBoolean(campaign.link_tracking),
    openTracking: nullableBoolean(campaign.open_tracking),
    autoVariantSelect,
    allowRiskyContacts: nullableBoolean(campaign.allow_risky_contacts),
    disableBounceProtect: nullableBoolean(campaign.disable_bounce_protect),
  };
}

function parseCampaignPage(value: unknown): { items: InstantlyCampaign[]; nextStartingAfter?: string } {
  const root = object(value);
  if (!Array.isArray(root.items)) throw invalidResponse();
  const nextStartingAfter = optionalString(root.next_starting_after);
  if (nextStartingAfter !== undefined && !nextStartingAfter.trim()) throw invalidResponse();
  return { items: root.items.map(parseCampaign), nextStartingAfter };
}

function providerError(status: number, body: unknown): InstantlyProviderError {
  const record = typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (status === 400 || status === 422) return new InstantlyProviderError("instantly_invalid_request", status);
  if (status === 401) return new InstantlyProviderError("instantly_unauthorized", status);
  if (status === 402) return new InstantlyProviderError("instantly_plan_required", status);
  if (status === 403) {
    const edge = record.cloudflare_error === true || record.error_code === 1010 || record.error_category === "access_denied";
    return new InstantlyProviderError(edge ? "instantly_edge_forbidden" : "instantly_forbidden", status, edge ? "edge" : "instantly");
  }
  if (status === 404) return new InstantlyProviderError("instantly_not_found", status);
  if (status === 429) return new InstantlyProviderError("instantly_rate_limited", status);
  return new InstantlyProviderError("instantly_provider_unavailable", status, status >= 500 ? "instantly" : "transport");
}

export class InstantlyReadClient {
  private readonly workspace: InstantlyWorkspaceContext;
  private readonly timeoutMs: number;
  private readonly transport: InstantlyTransport;

  constructor(private readonly apiKey: string, options: Omit<ClientOptions, "apiKey"> = {}) {
    if (!apiKey.trim()) throw new Error("INSTANTLY_API_KEY is required");
    this.workspace = options.workspace ?? { mode: "direct" };
    if (this.workspace.mode === "admin_subworkspace" && !/^[0-9a-f-]{36}$/i.test(this.workspace.workspaceId)) {
      throw new Error("Instantly sub-workspace ID is invalid");
    }
    this.timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1_000 || this.timeoutMs > 120_000) {
      throw new Error("Instantly request timeout is invalid");
    }
    this.transport = options.transport ?? ((input, init) => fetch(input, init));
  }

  protected async request(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.workspace.mode === "admin_subworkspace") headers["x-as-workspace"] = this.workspace.workspaceId;
    let response: Response;
    try {
      response = await this.transport(`${INSTANTLY_V2_BASE_URL}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
      });
    } catch {
      throw new InstantlyProviderError(
        controller.signal.aborted ? "instantly_timeout" : "instantly_provider_unavailable",
        undefined,
        "transport",
      );
    } finally {
      clearTimeout(timeout);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      if (response.ok) throw invalidResponse();
      payload = {};
    }
    if (!response.ok) throw providerError(response.status, payload);
    return payload;
  }

  async listAccounts(): Promise<InstantlyAccount[]> {
    const accounts: InstantlyAccount[] = [];
    const seenCursors = new Set<string>();
    let startingAfter: string | undefined;
    for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
      const query = new URLSearchParams({ limit: "100" });
      if (startingAfter !== undefined) query.set("starting_after", startingAfter);
      const page = parseAccountPage(await this.request("GET", `/accounts?${query.toString()}`));
      accounts.push(...page.items);
      if (page.nextStartingAfter === undefined || page.items.length === 0) return accounts;
      if (seenCursors.has(page.nextStartingAfter)) throw invalidResponse();
      seenCursors.add(page.nextStartingAfter);
      startingAfter = page.nextStartingAfter;
    }
    throw invalidResponse();
  }

  async getWarmupAnalytics(emails: string[]): Promise<WarmupAnalytics> {
    const normalized = emails.map(normalizedEmail);
    if (normalized.length < 1 || normalized.length > 100 || new Set(normalized).size !== normalized.length) {
      throw new Error("Warmup analytics requires 1-100 unique email addresses");
    }
    return parseWarmupAnalytics(await this.request("POST", "/accounts/warmup-analytics", { emails: normalized }));
  }

  /** Instantly's read-only MX, SPF, DKIM and DMARC check for the domains of these accounts. */
  async testAccountVitals(emails: string[]): Promise<InstantlyDomainVitals[]> {
    const normalized = emails.map(normalizedEmail);
    if (normalized.length < 1 || normalized.length > 100 || new Set(normalized).size !== normalized.length) {
      throw new Error("The DNS check requires 1-100 unique email addresses");
    }
    return parseAccountVitals(await this.request("POST", "/accounts/test/vitals", { accounts: normalized }));
  }

  async listCampaigns(search?: string): Promise<InstantlyCampaign[]> {
    const campaigns: InstantlyCampaign[] = [];
    const seenCursors = new Set<string>();
    let startingAfter: string | undefined;
    for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
      const query = new URLSearchParams({ limit: "100" });
      if (search !== undefined) {
        const normalized = search.trim();
        if (!normalized) throw new Error("campaign search cannot be blank");
        query.set("search", normalized);
      }
      if (startingAfter !== undefined) query.set("starting_after", startingAfter);
      const page = parseCampaignPage(await this.request("GET", `/campaigns?${query.toString()}`));
      campaigns.push(...page.items);
      if (page.nextStartingAfter === undefined || page.items.length === 0) return campaigns;
      if (seenCursors.has(page.nextStartingAfter)) throw invalidResponse();
      seenCursors.add(page.nextStartingAfter);
      startingAfter = page.nextStartingAfter;
    }
    throw invalidResponse();
  }

  async getCampaign(id: string): Promise<InstantlyCampaign> {
    return parseCampaign(await this.request("GET", `/campaigns/${uuid(id)}`));
  }
}

/** Adds an existing custom SMTP/IMAP mailbox to Instantly. */
export class InstantlyAccountClient extends InstantlyReadClient {
  async createSmtpAccount(input: CreateInstantlySmtpAccountInput): Promise<InstantlyAccount> {
    const email = normalizedEmail(input.email);
    const firstName = input.firstName.trim();
    const lastName = input.lastName.trim();
    if (!firstName || !lastName || !input.password || !input.imapHost.trim() || !input.smtpHost.trim()
      || !Number.isSafeInteger(input.imapPort) || input.imapPort < 1 || input.imapPort > 65_535
      || !Number.isSafeInteger(input.smtpPort) || input.smtpPort < 1 || input.smtpPort > 65_535) {
      throw new Error("A complete SMTP/IMAP mailbox credential is required");
    }
    return parseAccount(await this.request("POST", "/accounts", {
      email,
      first_name: firstName,
      last_name: lastName,
      provider_code: 1,
      imap_username: email,
      imap_password: input.password,
      imap_host: input.imapHost.trim(),
      imap_port: input.imapPort,
      smtp_username: email,
      smtp_password: input.password,
      smtp_host: input.smtpHost.trim(),
      smtp_port: input.smtpPort,
    }));
  }
}

export class InstantlyWarmupClient extends InstantlyReadClient {
  async enableWarmup(emails: string[]): Promise<InstantlyWarmupJob> {
    const normalized = emails.map(normalizedEmail);
    if (normalized.length < 1 || normalized.length > 100 || new Set(normalized).size !== normalized.length) {
      throw new Error("Warmup activation requires 1-100 unique email addresses");
    }
    return parseWarmupJob(await this.request("POST", "/accounts/warmup/enable", { emails: normalized }));
  }
}

export class InstantlyLeadClient extends InstantlyReadClient {
  async lookupLeadsByEmail(args: {
    email: string;
    campaignId?: string;
    limit?: number;
  }): Promise<InstantlyLeadLookupResult> {
    const email = inputEmail(args.email);
    const campaignId = args.campaignId === undefined ? undefined : inputUuid(args.campaignId, "Instantly campaign ID");
    const limit = args.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("Instantly lead lookup limit must be between 1 and 100");
    }
    let raw: unknown;
    try {
      raw = await this.request("POST", "/leads/list", {
        contacts: [email],
        limit,
        ...(campaignId === undefined ? {} : { campaign: campaignId }),
      });
    } catch (error) {
      throw classifyLeadApiError(error, false);
    }
    let page: ReturnType<typeof parseLeadPage>;
    try {
      page = parseLeadPage(raw);
      if (page.items.some((lead) => lead.email !== email ||
        (campaignId !== undefined && lead.campaignId !== campaignId))) {
        throw invalidResponse();
      }
    } catch (error) {
      throw classifyLeadApiError(error, false);
    }
    return {
      items: page.items,
      nextStartingAfter: page.nextStartingAfter ?? null,
      truncated: page.nextStartingAfter !== undefined,
    };
  }

  async createOneLead(input: CreateInstantlyLeadInput): Promise<InstantlyLeadIdentity> {
    const payload = buildCreateInstantlyLeadPayload(input);
    let raw: unknown;
    try {
      raw = await this.request("POST", "/leads", payload);
    } catch (error) {
      throw classifyLeadApiError(error, true);
    }
    let lead: InstantlyLeadIdentity;
    try {
      lead = parseLeadIdentity(raw);
      if (lead.email !== payload.email || lead.campaignId !== payload.campaign) throw invalidResponse();
    } catch (error) {
      throw classifyLeadApiError(error, true);
    }
    return lead;
  }
}

export class InstantlyPausedCampaignClient extends InstantlyReadClient {
  private async createCampaign(desired: DesiredInstantlyCampaign): Promise<InstantlyCampaign> {
    return parseCampaign(await this.request("POST", "/campaigns", desired));
  }

  private async patchPausedCampaign(campaign: InstantlyCampaign, desired: DesiredInstantlyCampaign): Promise<InstantlyCampaign> {
    if (campaign.status.code !== 2) throw new Error("only a paused campaign can be patched");
    return parseCampaign(await this.request("PATCH", `/campaigns/${campaign.id}`, desired));
  }

  private async pauseNewDraft(campaign: InstantlyCampaign): Promise<InstantlyCampaign> {
    if (campaign.status.code !== 0) throw new Error("only a newly created draft can use the preparation pause step");
    return parseCampaign(await this.request("POST", `/campaigns/${campaign.id}/pause`));
  }

  async preparePausedCampaign(args: {
    desired: DesiredInstantlyCampaign;
    mailboxReconciliation: InstantlyMailboxReconciliation;
    storedCampaignId?: string;
  }): Promise<InstantlyCampaignPreparationResult> {
    if (!args.mailboxReconciliation.setMatches || !args.mailboxReconciliation.healthMatches ||
        args.mailboxReconciliation.expectedCount !== args.desired.email_list.length ||
        args.mailboxReconciliation.observedApprovedCount !== args.desired.email_list.length) {
      return { status: "needs_review", reason: "sender_accounts_not_reconciled" };
    }
    let campaign: InstantlyCampaign | undefined;
    let created = false;
    if (args.storedCampaignId !== undefined) {
      campaign = await this.getCampaign(args.storedCampaignId);
      if (campaign.name !== args.desired.name) return { status: "needs_review", reason: "stored_campaign_identity_mismatch", campaign };
    } else {
      const exact = (await this.listCampaigns(args.desired.name)).filter((candidate) => candidate.name === args.desired.name);
      if (exact.length > 1) return { status: "needs_review", reason: "multiple_matching_campaigns" };
      campaign = exact[0];
      if (!campaign) {
        campaign = await this.createCampaign(args.desired);
        created = true;
        if (campaign.name !== args.desired.name) return { status: "needs_review", reason: "created_campaign_identity_mismatch", campaign };
        if (campaign.status.code === 0) campaign = await this.pauseNewDraft(campaign);
        if (campaign.status.code === 1 || campaign.status.code === 4) {
          return { status: "needs_review", reason: "campaign_not_paused", campaign };
        }
        campaign = await this.getCampaign(campaign.id);
      }
    }
    if (campaign.status.code !== 2) return { status: "needs_review", reason: "campaign_not_paused", campaign };
    let reconciliation = reconcileInstantlyCampaign(args.desired, campaign);
    if (reconciliation.matches) {
      return { status: created ? "created_and_prepared" : "already_prepared", campaign, desiredSha256: reconciliation.desiredSha256 };
    }
    campaign = await this.patchPausedCampaign(campaign, args.desired);
    campaign = await this.getCampaign(campaign.id);
    reconciliation = reconcileInstantlyCampaign(args.desired, campaign);
    if (!reconciliation.matches) return { status: "needs_review", reason: `remote_campaign_mismatch:${reconciliation.mismatches.join(",")}`, campaign };
    return { status: created ? "created_and_prepared" : "updated_and_prepared", campaign, desiredSha256: reconciliation.desiredSha256 };
  }
}
