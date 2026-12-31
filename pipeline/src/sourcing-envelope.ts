import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  PROVIDER_REGISTRY,
  PROVIDER_STAGES,
  isRegisteredProvider,
  type ProviderRegistryKey,
  type ProviderStage,
} from "./providers/registry";

/**
 * A campaign's approved sourcing envelope: the one bounded decision a client makes
 * before any lead sourcing runs.
 *
 * The envelope exists because the alternative is asking a client to approve every
 * Actor call, which is neither possible nor honest at campaign scale. Instead the
 * client approves an exact ceiling once — how many candidates, how much money, which
 * Actors at which builds, whether a substitute may be used — and every later run
 * must fit inside it.
 *
 * The approval is bound to a fingerprint of the whole envelope rather than to a
 * boolean, so widening any bound after the fact invalidates the approval instead of
 * inheriting it. This is the same durable pattern copy approval uses: the record is
 * written, re-read from disk, and only then may anything be called approved.
 *
 * Two properties matter more than the rest and are deliberately not negotiable here:
 *
 * - The envelope is campaign-wide, never per run. A new pipeline run, a Railway
 *   restart, or a fresh process may not hand the campaign a new full budget.
 * - Approving a sourcing envelope authorizes sourcing spend and nothing else. It is
 *   not approval to upload leads, activate a campaign, or send email, and the
 *   envelope must say so explicitly to be valid at all.
 */

export const SOURCING_ENVELOPE_MODE = "bounded_campaign_sourcing";

/** Build tags rather than pinned builds. An envelope may never float to latest. */
const FLOATING_BUILD_TAGS = new Set(["latest", "beta", "alpha", "dev", "version-0", "version-1"]);

export type SourcingProviderEntry = {
  providerKey: ProviderRegistryKey;
  /** Plain name shown to the client. Actor identifiers are never presented. */
  displayName: string;
  actorId: string;
  /** Exact pinned build. A floating tag is refused. */
  buildId: string;
  maxRecordsPerCall: number;
  costCeilingUsdPerCall: number;
};

export type SourcingStagePlan = {
  stage: ProviderStage;
  recordLimit: number;
  preferred: SourcingProviderEntry;
};

export type CompanyEvidence = {
  sourceName: string;
  sourceUrl: string;
  observedAt: string;
};

export type ApprovedCompany = {
  companyName: string;
  companyDomain: string;
  fitSummary: string;
  evidence: CompanyEvidence[];
};

export type CompanyShortlist = {
  researchMethod: string;
  companies: ApprovedCompany[];
};

export type SourcingEnvelope = {
  /**
   * The exact document this envelope was parsed from. Its canonical form is the
   * envelope's identity, and it is what gets synchronized to the server so the server
   * can recompute that identity instead of being told it.
   */
  document: unknown;
  schemaVersion: 1 | 2;
  mode: typeof SOURCING_ENVELOPE_MODE;
  campaignSlug: string;
  environment: "development" | "staging" | "production";
  /** What will be searched, in the client's terms. Part of what they approve. */
  searchDescription: string;
  /** Evidence-backed companies searched before a people finder may run. */
  companyShortlist?: CompanyShortlist;
  /** Version 2 binds the separate, reviewed filter file to this approval. */
  sourceCriteriaSha256?: string;
  limits: {
    maxTotalCandidates: number;
    maxTotalLeads: number;
    maxTotalUsd: number;
    maxProviderDispatches: number;
    /**
     * Optional rolling spending limit: what the search may spend in any 7 days. The total
     * above still ends the search; this only paces it. Absent means no weekly pacing.
     */
    maxUsdPer7Days?: number;
  };
  safety: {
    leadUploadAuthorized: false;
    campaignActivationAuthorized: false;
    sendingAuthorized: false;
  };
  /** Only the stages present here may dispatch a provider. Absence is refusal. */
  stages: Partial<Record<ProviderStage, SourcingStagePlan>>;
};

export type SourcingApprovalRecord = {
  schema_version: 1;
  campaign_slug: string;
  /** Fingerprint of the whole approved envelope. */
  envelope_sha256: string;
  approved_at: string;
  /** The client's own words, kept so the decision is auditable. */
  approval_statement: string;
  max_total_candidates: number;
  max_total_leads: number;
  max_total_usd: number;
  max_provider_dispatches: number;
  /** Restates the envelope's weekly limit when it has one, so the client saw it. */
  max_usd_per_7_days?: number;
  /** Always false. Kept so approvals recorded before backup services were removed still match. */
  fallbacks_allowed: false;
};

export type SourcingApprovalStatus =
  | { status: "approved"; record: SourcingApprovalRecord }
  | { status: "missing" | "stale" | "ambiguous"; reason: string };

export class SourcingEnvelopeError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "SourcingEnvelopeError";
  }
}

function object(value: unknown, code: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SourcingEnvelopeError(code);
  }
  return value as Record<string, unknown>;
}

/**
 * Read an object strictly: an unexpected key is refused rather than ignored.
 *
 * The envelope's identity is a hash of its whole document, so a field that changed the
 * hash but passed no check would be somewhere unreviewed content could live inside an
 * approved envelope. The server applies the same rule, and must, or a document could
 * pass here and be refused there.
 */
function strictObject(value: unknown, code: string, allowed: readonly string[]): Record<string, unknown> {
  const record = object(value, code);
  if (Object.keys(record).some((key) => !allowed.includes(key))) throw new SourcingEnvelopeError(code);
  return record;
}

const PROVIDER_FIELDS = [
  "provider_key", "display_name", "actor_id", "build_id",
  "max_records_per_call", "cost_ceiling_usd_per_call", "substitution_authorized",
] as const;
const STAGE_FIELDS = ["record_limit", "preferred", "fallbacks"] as const;
const ENVELOPE_FIELDS = [
  "schema_version", "mode", "campaign_slug", "environment", "search_description",
  "company_shortlist", "source_criteria_sha256", "limits", "fallbacks_allowed", "safety", "stages",
] as const;
const LIMIT_FIELDS = [
  "max_total_candidates", "max_total_leads", "max_total_usd", "max_provider_dispatches",
  "max_usd_per_7_days",
] as const;
const SAFETY_FIELDS = [
  "lead_upload_authorized", "campaign_activation_authorized", "sending_authorized",
] as const;
const COMPANY_SHORTLIST_FIELDS = ["research_method", "companies"] as const;
const COMPANY_FIELDS = ["company_name", "company_domain", "fit_summary", "evidence"] as const;
const COMPANY_EVIDENCE_FIELDS = ["source_name", "source_url", "observed_at"] as const;

function text(value: unknown, code: string, maxLength = 400): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    throw new SourcingEnvelopeError(code);
  }
  return value.trim();
}

function positiveInteger(value: unknown, code: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new SourcingEnvelopeError(code);
  }
  return value as number;
}

/** A money ceiling must be positive and representable exactly in micro-USD. */
function costUsd(value: unknown, code: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 100_000) {
    throw new SourcingEnvelopeError(code);
  }
  if (!Number.isSafeInteger(Math.round(value * 1_000_000)) || Math.abs(value * 1_000_000 - Math.round(value * 1_000_000)) > 1e-6) {
    throw new SourcingEnvelopeError(code);
  }
  return value;
}

function exactlyFalse(value: unknown, code: string): false {
  if (value !== false) throw new SourcingEnvelopeError(code);
  return false;
}

function companyShortlist(value: unknown): CompanyShortlist {
  const shortlist = strictObject(value, "sourcing_company_shortlist_invalid", COMPANY_SHORTLIST_FIELDS);
  const rawCompanies = shortlist.companies;
  if (!Array.isArray(rawCompanies) || rawCompanies.length < 1 || rawCompanies.length > 200) {
    throw new SourcingEnvelopeError("sourcing_company_shortlist_size_invalid");
  }
  const companies = rawCompanies.map((value) => {
    const company = strictObject(value, "sourcing_company_invalid", COMPANY_FIELDS);
    const companyDomain = text(company.company_domain, "sourcing_company_domain_invalid", 253).toLowerCase();
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(companyDomain)) {
      throw new SourcingEnvelopeError("sourcing_company_domain_invalid");
    }
    if (!Array.isArray(company.evidence) || company.evidence.length < 1 || company.evidence.length > 10) {
      throw new SourcingEnvelopeError("sourcing_company_evidence_missing");
    }
    const evidence = company.evidence.map((value) => {
      const item = strictObject(value, "sourcing_company_evidence_invalid", COMPANY_EVIDENCE_FIELDS);
      const sourceUrl = text(item.source_url, "sourcing_company_evidence_url_invalid", 2_000);
      let parsedUrl: URL;
      try { parsedUrl = new URL(sourceUrl); }
      catch { throw new SourcingEnvelopeError("sourcing_company_evidence_url_invalid"); }
      if (!new Set(["http:", "https:"]).has(parsedUrl.protocol)) {
        throw new SourcingEnvelopeError("sourcing_company_evidence_url_invalid");
      }
      const observedAt = text(item.observed_at, "sourcing_company_evidence_date_invalid", 40);
      const observedAtMs = Date.parse(observedAt);
      if (!Number.isFinite(observedAtMs) || observedAtMs > Date.now()) {
        throw new SourcingEnvelopeError("sourcing_company_evidence_date_invalid");
      }
      return {
        sourceName: text(item.source_name, "sourcing_company_evidence_source_invalid", 200),
        sourceUrl: parsedUrl.toString(),
        observedAt,
      };
    });
    return {
      companyName: text(company.company_name, "sourcing_company_name_invalid", 200),
      companyDomain,
      fitSummary: text(company.fit_summary, "sourcing_company_fit_invalid", 1_000),
      evidence,
    };
  });
  if (new Set(companies.map((company) => company.companyDomain)).size !== companies.length) {
    throw new SourcingEnvelopeError("sourcing_company_domain_duplicated");
  }
  return {
    researchMethod: text(shortlist.research_method, "sourcing_company_research_method_invalid", 1_000),
    companies,
  };
}

function providerEntry(
  value: unknown,
  stage: ProviderStage,
  recordLimit: number,
  maxTotalUsd: number,
  schemaVersion: 1 | 2,
): SourcingProviderEntry {
  const record = strictObject(value, "sourcing_provider_invalid", PROVIDER_FIELDS);
  const providerKey = text(record.provider_key, "sourcing_provider_key_invalid", 80);
  // The registry is the allowlist. An Actor that was never reviewed into the product
  // cannot be written into a campaign's envelope, however the envelope is authored.
  if (!isRegisteredProvider(providerKey)) throw new SourcingEnvelopeError("sourcing_provider_not_allowlisted");
  const registered = PROVIDER_REGISTRY[providerKey];
  if (registered.stage !== stage) throw new SourcingEnvelopeError("sourcing_provider_stage_mismatch");
  if (text(record.actor_id, "sourcing_provider_actor_missing") !== registered.actorId) {
    throw new SourcingEnvelopeError("sourcing_provider_actor_mismatch");
  }
  const buildId = text(record.build_id, "sourcing_provider_build_invalid", 200);
  if (!/^[A-Za-z0-9_-]{5,200}$/.test(buildId) || FLOATING_BUILD_TAGS.has(buildId.toLowerCase())) {
    throw new SourcingEnvelopeError("sourcing_provider_build_not_pinned");
  }
  const maxRecordsPerCall = positiveInteger(record.max_records_per_call, "sourcing_provider_cap_invalid", 100_000);
  if (maxRecordsPerCall > recordLimit) throw new SourcingEnvelopeError("sourcing_provider_cap_exceeds_stage");
  const costCeilingUsdPerCall = costUsd(record.cost_ceiling_usd_per_call, "sourcing_provider_cost_ceiling_invalid");
  // One call may never be authorized to consume more than the whole envelope.
  if (costCeilingUsdPerCall > maxTotalUsd) throw new SourcingEnvelopeError("sourcing_provider_ceiling_exceeds_envelope");
  // Backup services were removed. Envelopes approved before then may still say
  // `substitution_authorized: false`, which is accepted; nothing else is.
  if (record.substitution_authorized !== undefined && record.substitution_authorized !== false) {
    throw new SourcingEnvelopeError("sourcing_backup_services_removed");
  }
  return {
    providerKey,
    displayName: text(record.display_name, "sourcing_provider_display_name_missing", 120),
    actorId: registered.actorId,
    buildId,
    maxRecordsPerCall,
    costCeilingUsdPerCall,
  };
}

function stagePlan(
  value: unknown,
  stage: ProviderStage,
  maxTotalUsd: number,
  schemaVersion: 1 | 2,
): SourcingStagePlan {
  const record = strictObject(value, "sourcing_stage_invalid", STAGE_FIELDS);
  const recordLimit = positiveInteger(record.record_limit, "sourcing_stage_record_limit_invalid", 100_000);
  const preferred = providerEntry(record.preferred, stage, recordLimit, maxTotalUsd, schemaVersion);
  // Each stage has one service. An older envelope may still carry an empty backup list.
  if (record.fallbacks !== undefined && !(Array.isArray(record.fallbacks) && record.fallbacks.length === 0)) {
    throw new SourcingEnvelopeError("sourcing_backup_services_removed");
  }
  return { stage, recordLimit, preferred };
}

export function validateSourcingEnvelope(value: unknown): SourcingEnvelope {
  const root = strictObject(value, "sourcing_envelope_invalid", ENVELOPE_FIELDS);
  if (root.schema_version !== 1 && root.schema_version !== 2) {
    throw new SourcingEnvelopeError("sourcing_envelope_version_invalid");
  }
  if (root.schema_version === 1 && root.source_criteria_sha256 !== undefined) {
    throw new SourcingEnvelopeError("sourcing_filter_contract_invalid");
  }
  if (root.schema_version === 2 && root.company_shortlist !== undefined) {
    throw new SourcingEnvelopeError("sourcing_filter_contract_invalid");
  }
  const sourceCriteriaSha256 = root.schema_version === 2
    ? text(root.source_criteria_sha256, "sourcing_filter_contract_invalid", 64).toLowerCase()
    : undefined;
  if (root.schema_version === 2 && !/^[a-f0-9]{64}$/.test(sourceCriteriaSha256 ?? "")) {
    throw new SourcingEnvelopeError("sourcing_filter_contract_invalid");
  }
  if (root.mode !== SOURCING_ENVELOPE_MODE) throw new SourcingEnvelopeError("sourcing_envelope_mode_invalid");
  const campaignSlug = text(root.campaign_slug, "sourcing_campaign_slug_invalid", 100).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(campaignSlug)) throw new SourcingEnvelopeError("sourcing_campaign_slug_invalid");
  const environment = text(root.environment, "sourcing_environment_invalid", 20);
  if (!new Set(["development", "staging", "production"]).has(environment)) {
    throw new SourcingEnvelopeError("sourcing_environment_invalid");
  }
  const limits = strictObject(root.limits, "sourcing_limits_invalid", LIMIT_FIELDS);
  const safety = strictObject(root.safety, "sourcing_safety_invalid", SAFETY_FIELDS);
  const maxTotalUsd = costUsd(limits.max_total_usd, "sourcing_max_total_usd_invalid");
  const maxTotalCandidates = positiveInteger(limits.max_total_candidates, "sourcing_max_candidates_invalid", 1_000_000);
  const maxTotalLeads = positiveInteger(limits.max_total_leads, "sourcing_max_leads_invalid", 1_000_000);
  if (maxTotalLeads > maxTotalCandidates) throw new SourcingEnvelopeError("sourcing_max_leads_exceeds_candidates");
  const maxProviderDispatches = positiveInteger(
    limits.max_provider_dispatches, "sourcing_max_dispatches_invalid", 100_000,
  );
  // Kept in the format so envelopes approved before backup services were removed keep
  // their fingerprint, and because Convex deployments from before then require it. It can
  // only say false.
  if (root.fallbacks_allowed === undefined) throw new SourcingEnvelopeError("sourcing_backup_setting_missing");
  if (root.fallbacks_allowed !== false) throw new SourcingEnvelopeError("sourcing_backup_services_removed");

  const rawStages = strictObject(root.stages, "sourcing_stages_invalid", PROVIDER_STAGES);
  const unknownStages = Object.keys(rawStages).filter((stage) => !(PROVIDER_STAGES as readonly string[]).includes(stage));
  if (unknownStages.length > 0) throw new SourcingEnvelopeError("sourcing_stage_unknown");
  // Sourcing is the one stage an envelope cannot omit; every other stage is
  // optional, and an omitted stage permits no provider at all rather than any.
  if (!Object.prototype.hasOwnProperty.call(rawStages, "source_leads")) {
    throw new SourcingEnvelopeError("sourcing_source_stage_missing");
  }
  const stages: Partial<Record<ProviderStage, SourcingStagePlan>> = {};
  for (const stage of PROVIDER_STAGES) {
    if (!Object.prototype.hasOwnProperty.call(rawStages, stage)) continue;
    stages[stage] = stagePlan(rawStages[stage], stage, maxTotalUsd, root.schema_version);
  }
  // A weekly limit paces the search inside its total. It may not exceed the total, and it must
  // cover one full batch (every stage's per-call ceiling), or no batch could ever start.
  let maxUsdPer7Days: number | undefined;
  if (limits.max_usd_per_7_days !== undefined) {
    maxUsdPer7Days = costUsd(limits.max_usd_per_7_days, "sourcing_weekly_limit_invalid");
    const fullBatchUsd = Object.values(stages)
      .reduce((sum, plan) => sum + (plan ? plan.preferred.costCeilingUsdPerCall : 0), 0);
    if (maxUsdPer7Days > maxTotalUsd || maxUsdPer7Days + 1e-9 < fullBatchUsd) {
      throw new SourcingEnvelopeError("sourcing_weekly_limit_invalid");
    }
  }

  return {
    document: value,
    schemaVersion: root.schema_version,
    mode: SOURCING_ENVELOPE_MODE,
    campaignSlug,
    environment: environment as SourcingEnvelope["environment"],
    searchDescription: text(root.search_description, "sourcing_search_description_missing", 1_000),
    ...(root.company_shortlist === undefined
      ? {}
      : { companyShortlist: companyShortlist(root.company_shortlist) }),
    ...(sourceCriteriaSha256 === undefined ? {} : { sourceCriteriaSha256 }),
    limits: {
      maxTotalCandidates, maxTotalLeads, maxTotalUsd, maxProviderDispatches,
      ...(maxUsdPer7Days === undefined ? {} : { maxUsdPer7Days }),
    },
    safety: {
      // Sourcing approval is only sourcing approval. An envelope that claims any of
      // these is not a sourcing envelope and is refused outright.
      leadUploadAuthorized: exactlyFalse(safety.lead_upload_authorized, "sourcing_safety_lead_upload_invalid"),
      campaignActivationAuthorized: exactlyFalse(
        safety.campaign_activation_authorized, "sourcing_safety_activation_invalid",
      ),
      sendingAuthorized: exactlyFalse(safety.sending_authorized, "sourcing_safety_sending_invalid"),
    },
    stages,
  };
}

/**
 * The canonical text of a JSON value: object keys sorted, `undefined` dropped.
 *
 * The server computes this identically in `convex/lib/sha256.ts`. Keeping the two in
 * step is what lets the server recompute an envelope's identity rather than accept it,
 * and a parity test pins them together.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, member]) => member !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Identity of the approved bounds: a hash of the envelope's whole canonical document.
 *
 * Hashing the document rather than the parsed object means the server can verify the
 * identity for itself from the same bytes, without reproducing this file's parser.
 * Every field is covered, so widening a cap, changing an Actor, moving a build, or
 * changing what will be searched each invalidate the client's approval
 * instead of inheriting it. Reformatting and key reordering do not.
 */
export function sourcingEnvelopeFingerprint(envelope: SourcingEnvelope | { document: unknown }): string {
  return documentFingerprint(envelope.document);
}

export function documentFingerprint(document: unknown): string {
  return createHash("sha256").update(canonicalJson(document)).digest("hex");
}

export function sourcingEnvelopePath(campaignDirectory: string): string {
  return resolve(campaignDirectory, "leads", "sourcing-envelope.json");
}

export function sourcingApprovalPath(campaignDirectory: string): string {
  return resolve(campaignDirectory, "leads", "sourcing-approval.json");
}

export async function loadSourcingEnvelope(path: string): Promise<SourcingEnvelope> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new SourcingEnvelopeError("sourcing_envelope_missing");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SourcingEnvelopeError("sourcing_envelope_unreadable");
  }
  return validateSourcingEnvelope(parsed);
}

/** Returns the stored approval as-is, or a marker when it exists but cannot be parsed. */
export async function loadSourcingApproval(path: string): Promise<unknown | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    // A malformed record is ambiguous provenance, never treated as absent.
    return { malformed: true };
  }
}

function parseRecord(value: unknown): SourcingApprovalRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const str = (key: string) => typeof row[key] === "string" && (row[key] as string).trim() ? row[key] as string : null;
  const int = (key: string) => Number.isSafeInteger(row[key]) && (row[key] as number) >= 1 ? row[key] as number : null;
  const slug = str("campaign_slug");
  const sha = str("envelope_sha256");
  const approvedAt = str("approved_at");
  const statement = str("approval_statement");
  const candidates = int("max_total_candidates");
  const leads = int("max_total_leads");
  const dispatches = int("max_provider_dispatches");
  const usd = typeof row.max_total_usd === "number" && Number.isFinite(row.max_total_usd) && row.max_total_usd > 0
    ? row.max_total_usd
    : null;
  const weekly = row.max_usd_per_7_days;
  if (weekly !== undefined && !(typeof weekly === "number" && Number.isFinite(weekly) && weekly > 0)) return null;
  if (row.schema_version !== 1 || !slug || !sha || !approvedAt || !statement
    || candidates === null || leads === null || dispatches === null || usd === null
    || row.fallbacks_allowed !== false
    || !/^[a-f0-9]{64}$/.test(sha) || !Number.isFinite(Date.parse(approvedAt))) {
    return null;
  }
  return {
    schema_version: 1,
    campaign_slug: slug,
    envelope_sha256: sha,
    approved_at: approvedAt,
    approval_statement: statement,
    max_total_candidates: candidates,
    max_total_leads: leads,
    max_total_usd: usd,
    max_provider_dispatches: dispatches,
    ...(weekly === undefined ? {} : { max_usd_per_7_days: weekly as number }),
    fallbacks_allowed: false,
  };
}

/**
 * Compare a stored approval against the envelope as it stands now. Anything other
 * than an exact fingerprint match is refused, so a widened bound, an added Actor or
 * a moved build cannot inherit an earlier decision.
 */
export function evaluateSourcingApproval(
  envelope: SourcingEnvelope,
  stored: unknown | null,
): SourcingApprovalStatus {
  if (stored === null) {
    return {
      status: "missing",
      reason: "This campaign's lead search has not been approved yet."
        + " Show the client the search limits and ask whether they approve them.",
    };
  }
  const record = parseRecord(stored);
  if (!record) {
    return {
      status: "ambiguous",
      reason: "The saved lead-search approval could not be read, so it cannot be trusted."
        + " Ask the client to review and approve the current search limits again.",
    };
  }
  if (record.campaign_slug !== envelope.campaignSlug) {
    return {
      status: "ambiguous",
      reason: `The saved lead-search approval belongs to a different campaign ("${record.campaign_slug}").`,
    };
  }
  if (record.envelope_sha256 !== sourcingEnvelopeFingerprint(envelope)) {
    return {
      status: "stale",
      reason: "The lead-search limits have changed since they were approved, so that approval no longer covers them."
        + " Show the client the current limits and ask whether they approve them.",
    };
  }
  return { status: "approved", record };
}

/** Fails closed: sourcing may only proceed inside limits the client approved as they stand now. */
export function assertApprovedSourcingEnvelope(
  envelope: SourcingEnvelope,
  stored: unknown | null,
): SourcingApprovalRecord {
  const evaluated = evaluateSourcingApproval(envelope, stored);
  if (evaluated.status !== "approved") throw new SourcingEnvelopeError(`sourcing_approval_${evaluated.status}`, evaluated.reason);
  return evaluated.record;
}

export function buildSourcingApprovalRecord(options: {
  envelope: SourcingEnvelope;
  approvalStatement: string;
  approvedAt: Date;
}): SourcingApprovalRecord {
  const statement = options.approvalStatement.trim();
  if (!statement) throw new SourcingEnvelopeError("sourcing_approval_statement_missing", "Record the client's own approval wording.");
  return {
    schema_version: 1,
    campaign_slug: options.envelope.campaignSlug,
    envelope_sha256: sourcingEnvelopeFingerprint(options.envelope),
    approved_at: options.approvedAt.toISOString(),
    approval_statement: statement,
    max_total_candidates: options.envelope.limits.maxTotalCandidates,
    max_total_leads: options.envelope.limits.maxTotalLeads,
    max_total_usd: options.envelope.limits.maxTotalUsd,
    max_provider_dispatches: options.envelope.limits.maxProviderDispatches,
    ...(options.envelope.limits.maxUsdPer7Days === undefined
      ? {} : { max_usd_per_7_days: options.envelope.limits.maxUsdPer7Days }),
    fallbacks_allowed: false,
  };
}

/** Convert an approved USD ceiling to the integer micro-USD unit used for enforcement. */
export function envelopeMicroUsd(valueUsd: number): number {
  const microUsd = Math.round(valueUsd * 1_000_000);
  if (!Number.isSafeInteger(microUsd) || microUsd < 0) throw new SourcingEnvelopeError("sourcing_cost_value_invalid");
  return microUsd;
}

/**
 * The provider a stage may dispatch, gated on its own account. An Actor absent from
 * the envelope or serving an omitted stage is refused here, which is the only path a bounded sourcing dispatch may take.
 */
export function approvedSourcingProvider(
  envelope: SourcingEnvelope,
  stage: ProviderStage,
  providerKey: ProviderRegistryKey,
): SourcingProviderEntry {
  const plan = envelope.stages[stage];
  if (!plan) throw new SourcingEnvelopeError("sourcing_stage_not_approved");
  if (plan.preferred.providerKey !== providerKey) throw new SourcingEnvelopeError("sourcing_provider_not_approved");
  return plan.preferred;
}

/**
 * The registration a campaign-wide gate needs: the envelope's identity, its ceilings,
 * and the exact Actor-and-build pairs it approved.
 *
 * The Actor list travels with the ceilings so the allowlist is enforced where it
 * survives this process ending. An Actor absent from it, or the right Actor at a
 * different build, cannot be dispatched under this envelope at all — which is what
 * stops an approved envelope from quietly following a provider to a newer build.
 */
/**
 * What the pipeline hands the server so the server can verify the envelope itself.
 *
 * Deliberately *not* a set of ceilings. Sending numbers would mean the server believing
 * them; sending the document and the approval means the server recomputes the identity,
 * re-validates the structure, and reads every bound out of what it verified. A caller
 * cannot widen anything by relabelling it, because there is nothing to relabel.
 */
export type SourcingEnvelopeSync = {
  envelopeDocument: unknown;
  approvalRecord: SourcingApprovalRecord;
};

export function sourcingEnvelopeSync(
  envelope: SourcingEnvelope,
  approvalRecord: SourcingApprovalRecord,
): SourcingEnvelopeSync {
  // The record must already cover this exact envelope. Synchronizing a mismatched pair
  // would only be refused server-side, so it is refused here first and more clearly.
  if (approvalRecord.envelope_sha256 !== sourcingEnvelopeFingerprint(envelope)) {
    throw new SourcingEnvelopeError("sourcing_approval_stale");
  }
  return { envelopeDocument: envelope.document, approvalRecord };
}

/** Every Actor-and-build pair the envelope approved, for local pre-dispatch checks. */
export function approvedActorBuilds(envelope: SourcingEnvelope): Array<{ actorId: string; buildId: string }> {
  return Object.values(envelope.stages)
    .flatMap((plan) => (plan ? [plan.preferred] : []))
    .map((entry) => ({ actorId: entry.actorId, buildId: entry.buildId }))
    .sort((left, right) => (left.actorId + left.buildId).localeCompare(right.actorId + right.buildId));
}

function money(valueUsd: number): string {
  return `$${valueUsd.toFixed(2)}`;
}

/**
 * The envelope as the client reads it before deciding. Deliberately free of
 * fingerprints, file paths, Actor identifiers, build identifiers, stage names and
 * schema detail: a client approves a bounded search, not a configuration.
 */
export function presentSourcingEnvelope(envelope: SourcingEnvelope): string[] {
  const lines: string[] = [];
  lines.push("What we will search for:");
  lines.push(`  ${envelope.searchDescription}`);
  if (envelope.companyShortlist) {
    lines.push(`  Researched companies approved for this search: ${envelope.companyShortlist.companies.length.toLocaleString("en-US")}`);
    lines.push(`  How those companies were selected: ${envelope.companyShortlist.researchMethod}`);
  }
  lines.push("");
  lines.push(`Most leads we will look at: ${envelope.limits.maxTotalCandidates.toLocaleString("en-US")}`);
  lines.push(`Most leads we will keep: ${envelope.limits.maxTotalLeads.toLocaleString("en-US")}`);
  lines.push(`Most this can cost in total: ${money(envelope.limits.maxTotalUsd)}`);
  if (envelope.limits.maxUsdPer7Days !== undefined) {
    lines.push(`Most this can cost in any 7 days: ${money(envelope.limits.maxUsdPer7Days)}`);
    lines.push("  When a week's spending reaches that, the search waits and carries on as older spending drops out of the last 7 days.");
  }
  lines.push("");

  const sourceStage = envelope.stages.source_leads;
  if (sourceStage) {
    lines.push(`Lead search service: ${sourceStage.preferred.displayName}`);
  }
  const supporting = (["employment_validation", "email_enrichment", "email_verification"] as const)
    .map((stage) => envelope.stages[stage]?.preferred.displayName)
    .filter((name): name is string => Boolean(name));
  if (supporting.length > 0) {
    lines.push(`Also used to check and confirm the leads: ${supporting.join(", ")}`);
  }
  // What the checks are for, in one line. A campaign's particular qualification rules are its
  // own business: a client approves targeting, not a rulebook, so this says what happens
  // without naming an industry code, a registry, or any other specialist test.
  lines.push("We'll check that the company and person match the targeting you approved.");

  lines.push("");
  lines.push("Nothing will be uploaded to your sending tool, no campaign will be started,");
  lines.push("and no email will be sent. Those are separate decisions you make later.");
  return lines;
}

/**
 * Plain wording for a refusal, so a client is never handed an internal code.
 *
 * Every refusal maps to the real-world thing that is missing or wrong. An unmapped code uses
 * the refusal's own client wording when the caller has it, and otherwise a plain "needs
 * setting up", so an internal identifier never reaches the conversation.
 */
export function explainSourcingEnvelopeError(code: string, ownWording?: string): string {
  const plain: Record<string, string> = {
    sourcing_envelope_missing: "The limits for this campaign's lead search haven't been set up yet.",
    sourcing_envelope_unreadable: "The saved lead-search limits could not be read, so they cannot be trusted.",
    sourcing_provider_not_allowlisted: "The lead search names a service this product has not reviewed, so it cannot be used.",
    sourcing_provider_build_not_pinned: "The lead search does not name an exact, fixed version of a service it would use.",
    sourcing_backup_setting_missing: "The lead-search limits are missing the backup setting. Set `fallbacks_allowed` to false, then approve the search.",
    sourcing_backup_services_removed: "The lead-search limits list a backup service. Backup services are no longer supported, so remove it and approve the search again.",
    sourcing_max_leads_exceeds_candidates: "The lead search would keep more leads than it is allowed to look at.",
    sourcing_provider_ceiling_exceeds_envelope: "One step of the lead search is allowed to cost more than the whole search.",
    sourcing_safety_lead_upload_invalid: "These lead-search limits claim permission to upload leads, which a lead search never grants.",
    sourcing_safety_activation_invalid: "These lead-search limits claim permission to start the campaign, which a lead search never grants.",
    sourcing_safety_sending_invalid: "These lead-search limits claim permission to send email, which a lead search never grants.",
    sourcing_source_stage_missing: "The lead search does not say which service would find the leads.",
    sourcing_approval_statement_missing: "Record the client's own approval wording. Nothing was saved.",
    sourcing_approval_missing: "This campaign's lead search has not been approved yet.",
    sourcing_approval_stale: "The lead-search limits changed after they were approved, so that approval no longer covers them.",
    sourcing_approval_ambiguous: "The saved lead-search approval could not be read, so it cannot be trusted.",
    sourcing_criteria_missing: "This campaign has no saved search criteria yet, so there is nothing to search for.",
    sourcing_criteria_unreadable: "The saved search criteria could not be read, so they cannot be trusted.",
    sourcing_filter_contract_invalid: "The saved lead-search filters and limits do not form a valid reviewed search.",
    sourcing_criteria_approval_stale: "The lead-search filters changed after review. Review and approve the new search before it runs.",
    sourcing_query_space_exhausted: "Every approved search has already run. A different or wider search needs review before more sourcing.",
    sourcing_envelope_exhausted: "The approved lead-search budget is used up. More searching needs a new approval.",
    sourcing_weekly_budget_reached: "This week's lead-search budget is used. The search carries on by itself as older spending drops out of the last 7 days.",
    sourcing_weekly_limit_invalid: "The weekly lead-search limit must be no more than the total, and enough for at least one full batch.",
    sourcing_segments_invalid: "The saved search slices do not divide the approved filter cleanly, so they cannot be used.",
    sourcing_company_shortlist_missing: "The companies to search have not been researched and documented yet.",
    sourcing_company_shortlist_size_invalid: "The researched company list must contain between 1 and 200 companies.",
    sourcing_company_domain_duplicated: "The researched company list contains the same company domain more than once.",
    sourcing_company_domains_in_criteria: "The saved search criteria contain a separate company list. Company domains must come from the approved research.",
    sourcing_limits_invalid: "The approved lead limits for this campaign are not usable.",
    sourcing_campaign_mismatch: "The saved lead-search limits belong to a different campaign.",
    sourcing_environment_mismatch: "The saved lead-search limits were approved for a different environment.",
    sourcing_instantly_safety_invalid: "The campaign is not in the paused, non-sending state a lead search requires.",
    sourcing_run_budget_unavailable: "This campaign has no spending ceiling set for a lead search, so nothing paid can run.",
    sourcing_run_overlapping: "Another lead search for this campaign is already running. It will carry on from where it is.",
    sourcing_allowance_unavailable: "The approved lead-search limits could not be read, so nothing will be searched for.",
    provider_calls_disabled: "This campaign's technical setup does not currently permit calls to outside services.",
    lead_cap_exceeded: "The approved lead search would keep more leads than this campaign allows.",
    lead_cap_missing: "This campaign has no lead limit set, so a lead search cannot start.",
    campaign_not_set_up: "This campaign's technical setup has not been completed, so no lead search can run yet.",
    pipeline_environment_mismatch: "This campaign is set up for a different environment than the one running.",
    provider_minimum_charge_not_met: "One step of the search has a per-call limit the service will not accept. The limits need raising and re-approving.",
    sourcing_local_processor_failed: "The lead search could not process its results. Your coding agent can find out why.",
  };
  return plain[code] ?? ownWording
    ?? "This campaign's lead search limits still need setting up before they can be approved.";
}

/** The single question the client answers. Approval covers the bounded search only. */
export function sourcingApprovalQuestion(envelope: SourcingEnvelope): string {
  return `Do you approve this lead search, up to ${envelope.limits.maxTotalCandidates.toLocaleString("en-US")} leads`
    + ` and ${money(envelope.limits.maxTotalUsd)} total`
    + (envelope.limits.maxUsdPer7Days === undefined ? "" : `, at most ${money(envelope.limits.maxUsdPer7Days)} in any 7 days`)
    + "?";
}

/**
 * A sourcing batch's outcome, as the client reads it.
 *
 * Four things and rarely more: how many leads were looked at, how many are usable, how
 * much of the approved budget is gone, and what happens next. No fingerprints, no Actor or
 * run identifiers, no stage names, no file paths, and an explicit statement that nothing
 * has been uploaded or emailed — because that is the question a client actually has.
 */
export function presentSourcingProgress(input: {
  status: "complete" | "checkpoint_complete" | "in_progress" | "stopped" | "failed";
  reason?: string;
  candidatesFound: number;
  duplicatesRemoved: number;
  usableLeads: number;
  safeCompanies?: number;
  rejectedCount: number;
  /** Unsure leads held for the client's decision, one group per reason. */
  heldGroups?: Array<{ wording: string; count: number }>;
  heldCount?: number;
  /** Leads kept although their job could not be confirmed. */
  jobNotChecked?: number;
  /** Fit leads this batch had no room to check; the next run checks them first. */
  waiting?: number;
  approvedTotalUsd: number;
  usedUsd: number;
  /** The weekly limit and what the last 7 days spent, when the search has one. */
  weeklyLimitUsd?: number;
  weeklyUsedUsd?: number;
}): string[] {
  const lines: string[] = [];
  lines.push(`Leads looked at: ${input.candidatesFound.toLocaleString("en-US")}`);
  if (input.duplicatesRemoved > 0) {
    lines.push(`Already seen before, so skipped: ${input.duplicatesRemoved.toLocaleString("en-US")}`);
  }
  lines.push(`People with a safe work email: ${input.usableLeads.toLocaleString("en-US")}`);
  if (input.safeCompanies !== undefined) {
    lines.push(`Distinct companies with a safe contact in this batch: ${input.safeCompanies.toLocaleString("en-US")}`);
  }
  if ((input.jobNotChecked ?? 0) > 0) {
    lines.push(`Kept with their job not confirmed: ${(input.jobNotChecked ?? 0).toLocaleString("en-US")}`);
  }
  if ((input.waiting ?? 0) > 0) {
    lines.push(`Fit, waiting for their checks in the next run: ${(input.waiting ?? 0).toLocaleString("en-US")}`);
  }
  if (input.rejectedCount > 0) {
    lines.push(`Not a fit this time: ${input.rejectedCount.toLocaleString("en-US")}`);
  }
  if ((input.heldCount ?? 0) > 0) {
    lines.push(`Unsure, held for your decision: ${(input.heldCount ?? 0).toLocaleString("en-US")}`);
    for (const group of input.heldGroups ?? []) {
      lines.push(`- ${group.count.toLocaleString("en-US")}: ${group.wording}`);
    }
    lines.push("Include or leave out each group. Your choice also applies to later leads.");
  }
  lines.push("");
  const remaining = Math.max(0, input.approvedTotalUsd - input.usedUsd);
  lines.push(`Spent so far: $${input.usedUsd.toFixed(2)} of the $${input.approvedTotalUsd.toFixed(2)} you approved`);
  lines.push(`Still available: $${remaining.toFixed(2)}`);
  if (input.weeklyLimitUsd !== undefined && input.weeklyUsedUsd !== undefined) {
    lines.push(`Spent in the last 7 days: $${input.weeklyUsedUsd.toFixed(2)} of the $${input.weeklyLimitUsd.toFixed(2)} weekly limit`);
  }
  lines.push("");
  if (input.status === "in_progress") {
    lines.push("The search is still running. I'll pick it up where it left off.");
  } else if (input.status === "complete" || input.status === "checkpoint_complete") {
    lines.push("This batch of the search is finished.");
  } else if (input.status === "stopped") {
    lines.push(input.reason ?? "The search stopped within your approved limits.");
  } else {
    lines.push("The search hit a problem and stopped. Your coding agent can find out why.");
  }
  lines.push("");
  lines.push("Nothing has been uploaded to your sending tool and no email has been sent.");
  return lines;
}
