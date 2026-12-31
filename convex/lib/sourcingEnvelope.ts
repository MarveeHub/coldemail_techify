import { canonicalJson, sha256Hex } from "./sha256";
import { PROVIDER_REGISTRY, PROVIDER_STAGES, isProviderStage, type ProviderStage } from "./providerRegistry";

/**
 * Server-side verification of a campaign's approved sourcing envelope.
 *
 * The server previously took a caller's word for both the envelope's identity and its
 * ceilings, which meant a caller could invent a fingerprint, attach any numbers to it,
 * and be believed. Nothing here is taken on trust: the envelope document is validated
 * against the same rules the pipeline applies, its fingerprint is recomputed from the
 * document, and every ceiling the server later enforces is read out of the document it
 * verified. Ceilings are never accepted as separate arguments.
 *
 * The approval record is checked against that same document, so an approval can only
 * authorize the envelope it was actually written for. Altering any field of the envelope
 * changes the fingerprint and therefore invalidates the approval rather than inheriting it.
 */

export const SOURCING_ENVELOPE_MODE = "bounded_campaign_sourcing";

const FLOATING_BUILD_TAGS = new Set(["latest", "beta", "alpha", "dev", "version-0", "version-1"]);

export class EnvelopeVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvelopeVerificationError";
  }
}

function fail(detail: string): never {
  throw new EnvelopeVerificationError(`sourcing envelope rejected: ${detail}`);
}

/**
 * Objects are read strictly: an unexpected key is refused rather than ignored.
 *
 * This is what makes the document and its validated meaning the same thing. Without it a
 * document could carry fields that change the fingerprint but pass no check, which is a
 * place for unreviewed content to live inside an approved envelope.
 */
function strictObject(value: unknown, label: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${label} is not an object`);
  const record = value as Record<string, unknown>;
  const unexpected = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) fail(`${label} has unexpected fields (${unexpected.sort().join(", ")})`);
  return record;
}

function text(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) fail(`${label} is not usable text`);
  return (value as string).trim();
}

function positiveInteger(value: unknown, label: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    fail(`${label} is not a positive whole number within range`);
  }
  return value as number;
}

function costUsd(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 100_000) {
    fail(`${label} is not a usable amount`);
  }
  const micro = Math.round((value as number) * 1_000_000);
  if (!Number.isSafeInteger(micro) || Math.abs((value as number) * 1_000_000 - micro) > 1e-6) {
    fail(`${label} is not a whole number of micro-dollars`);
  }
  return value as number;
}

function exactlyFalse(value: unknown, label: string): void {
  if (value !== false) fail(`${label} must be false; a lead search never grants it`);
}

export type VerifiedProviderEntry = {
  providerKey: string;
  stage: ProviderStage;
  actorId: string;
  buildId: string;
  maxRecordsPerCall: number;
  costCeilingMicroUsdPerCall: number;
};

export type VerifiedSourcingEnvelope = {
  fingerprint: string;
  campaignSlug: string;
  environment: "development" | "staging" | "production";
  maxTotalCandidates: number;
  maxTotalLeads: number;
  maxTotalCostMicroUsd: number;
  maxProviderDispatches: number;
  /** Optional rolling limit on what the search may spend in any 7 days. */
  maxCostPer7DaysMicroUsd?: number;
  /** Every Actor-and-build pair the envelope approved, with its own per-call bounds. */
  providers: VerifiedProviderEntry[];
  stages: ProviderStage[];
};

const PROVIDER_FIELDS = [
  "provider_key", "display_name", "actor_id", "build_id",
  "max_records_per_call", "cost_ceiling_usd_per_call", "substitution_authorized",
] as const;

function providerEntry(
  value: unknown,
  stage: ProviderStage,
  recordLimit: number,
  maxTotalUsd: number,
  schemaVersion: 1 | 2,
): VerifiedProviderEntry {
  const record = strictObject(value, `${stage} provider`, PROVIDER_FIELDS);
  const providerKey = text(record.provider_key, `${stage} provider name`, 80);
  const registered = PROVIDER_REGISTRY[providerKey];
  if (!registered) fail(`${providerKey} is not a reviewed service`);
  if (registered.stage !== stage) fail(`${providerKey} does not serve ${stage}`);
  if (text(record.actor_id, `${providerKey} actor`, 200) !== registered.actorId) {
    fail(`${providerKey} names an actor that does not match the reviewed one`);
  }
  // A display name is required so the client-facing wording never has to fall back to an
  // Actor identifier, and is part of the document so it is covered by the fingerprint.
  text(record.display_name, `${providerKey} display name`, 120);
  const buildId = text(record.build_id, `${providerKey} build`, 200);
  if (!/^[A-Za-z0-9_-]{5,200}$/.test(buildId) || FLOATING_BUILD_TAGS.has(buildId.toLowerCase())) {
    fail(`${providerKey} does not name an exact fixed version`);
  }
  const maxRecordsPerCall = positiveInteger(record.max_records_per_call, `${providerKey} record cap`, 100_000);
  if (maxRecordsPerCall > recordLimit) fail(`${providerKey} record cap exceeds its stage limit`);
  const perCall = costUsd(record.cost_ceiling_usd_per_call, `${providerKey} cost ceiling`);
  if (perCall > maxTotalUsd) fail(`${providerKey} may cost more per call than the whole search`);
  // Backup services were removed. Envelopes approved before then may still say false.
  if (record.substitution_authorized !== undefined && record.substitution_authorized !== false) {
    fail(`${providerKey} carries a backup approval, but backup services are no longer supported`);
  }
  return {
    providerKey,
    stage,
    actorId: registered.actorId,
    buildId,
    maxRecordsPerCall,
    costCeilingMicroUsdPerCall: Math.round(perCall * 1_000_000),
  };
}

function stageProvider(
  value: unknown,
  stage: ProviderStage,
  maxTotalUsd: number,
  schemaVersion: 1 | 2,
): VerifiedProviderEntry {
  const record = strictObject(value, `${stage} stage`, ["record_limit", "preferred", "fallbacks"]);
  const recordLimit = positiveInteger(record.record_limit, `${stage} record limit`, 100_000);
  // Each stage has one service. An older envelope may still carry an empty backup list.
  if (record.fallbacks !== undefined && !(Array.isArray(record.fallbacks) && record.fallbacks.length === 0)) {
    fail(`${stage} lists a backup service, but backup services are no longer supported`);
  }
  return providerEntry(record.preferred, stage, recordLimit, maxTotalUsd, schemaVersion);
}

const ENVELOPE_FIELDS = [
  "schema_version", "mode", "campaign_slug", "environment", "search_description",
  "company_shortlist", "source_criteria_sha256", "limits", "fallbacks_allowed", "safety", "stages",
] as const;

function companyShortlist(value: unknown): number {
  const shortlist = strictObject(value, "company shortlist", ["research_method", "companies"]);
  text(shortlist.research_method, "company research method", 1_000);
  if (!Array.isArray(shortlist.companies) || shortlist.companies.length < 1 || shortlist.companies.length > 200) {
    fail("company shortlist must contain between 1 and 200 companies");
  }
  const domains = shortlist.companies.map((value) => {
    const company = strictObject(value, "company", ["company_name", "company_domain", "fit_summary", "evidence"]);
    text(company.company_name, "company name", 200);
    text(company.fit_summary, "company fit summary", 1_000);
    const domain = text(company.company_domain, "company domain", 253).toLowerCase();
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(domain)) fail("company domain is invalid");
    if (!Array.isArray(company.evidence) || company.evidence.length < 1 || company.evidence.length > 10) {
      fail("company evidence is missing");
    }
    for (const value of company.evidence) {
      const evidence = strictObject(value, "company evidence", ["source_name", "source_url", "observed_at"]);
      text(evidence.source_name, "company evidence source", 200);
      const url = text(evidence.source_url, "company evidence URL", 2_000);
      if (!/^https?:\/\/[^\s]+$/i.test(url)) fail("company evidence URL is invalid");
      const observedAt = text(evidence.observed_at, "company evidence date", 40);
      const observedAtMs = Date.parse(observedAt);
      if (!Number.isFinite(observedAtMs) || observedAtMs > Date.now()) fail("company evidence date is invalid");
    }
    return domain;
  });
  if (new Set(domains).size !== domains.length) fail("company domains are duplicated");
  return domains.length;
}

const LIMIT_FIELDS = [
  "max_total_candidates", "max_total_leads", "max_total_usd", "max_provider_dispatches",
  "max_usd_per_7_days",
] as const;

const SAFETY_FIELDS = [
  "lead_upload_authorized", "campaign_activation_authorized", "sending_authorized",
] as const;

/**
 * Validate an envelope document and derive, from the document itself, every bound the
 * server will enforce. The returned fingerprint is computed here, never accepted.
 */
export function verifySourcingEnvelopeDocument(document: unknown): VerifiedSourcingEnvelope {
  const root = strictObject(document, "lead search limits", ENVELOPE_FIELDS);
  if (root.schema_version !== 1 && root.schema_version !== 2) fail("unsupported version");
  if (root.schema_version === 1 && root.source_criteria_sha256 !== undefined) {
    fail("the legacy search cannot carry filter-only approval");
  }
  if (root.schema_version === 2) {
    if (root.company_shortlist !== undefined) fail("a filter-only search cannot carry a company shortlist");
    const digest = text(root.source_criteria_sha256, "approved filter reference", 64).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(digest)) fail("approved filter reference is invalid");
  }
  if (root.mode !== SOURCING_ENVELOPE_MODE) fail("not a bounded lead search");
  const campaignSlug = text(root.campaign_slug, "campaign", 100).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(campaignSlug)) fail("campaign name is not usable");
  const environment = text(root.environment, "environment", 20);
  if (!["development", "staging", "production"].includes(environment)) fail("environment is not recognized");
  text(root.search_description, "search description", 1_000);
  if (root.company_shortlist !== undefined) companyShortlist(root.company_shortlist);

  const limits = strictObject(root.limits, "limits", LIMIT_FIELDS);
  const maxTotalUsd = costUsd(limits.max_total_usd, "total cost limit");
  const maxTotalCandidates = positiveInteger(limits.max_total_candidates, "candidate limit", 1_000_000);
  const maxTotalLeads = positiveInteger(limits.max_total_leads, "lead limit", 1_000_000);
  if (maxTotalLeads > maxTotalCandidates) fail("the lead limit is larger than the candidate limit");
  const maxProviderDispatches = positiveInteger(limits.max_provider_dispatches, "call limit", 100_000);

  // Kept in the format so envelopes approved before backup services were removed keep
  // their fingerprint, and because Convex deployments from before then require it. It can
  // only say false.
  if (root.fallbacks_allowed === undefined) fail("the backup setting is missing; it must be false");
  if (root.fallbacks_allowed !== false) fail("backup services are no longer supported, so the backup setting must be false");

  const safety = strictObject(root.safety, "permissions", SAFETY_FIELDS);
  exactlyFalse(safety.lead_upload_authorized, "upload permission");
  exactlyFalse(safety.campaign_activation_authorized, "campaign start permission");
  exactlyFalse(safety.sending_authorized, "sending permission");

  const rawStages = strictObject(root.stages, "stages", PROVIDER_STAGES);
  const stageNames = Object.keys(rawStages);
  if (stageNames.some((stage) => !isProviderStage(stage))) fail("an unrecognized stage is present");
  if (!stageNames.includes("source_leads")) fail("no service is named to find the leads");
  const providers: VerifiedProviderEntry[] = [];
  const stages: ProviderStage[] = [];
  for (const stage of PROVIDER_STAGES) {
    if (!Object.prototype.hasOwnProperty.call(rawStages, stage)) continue;
    stages.push(stage);
    providers.push(stageProvider(rawStages[stage], stage, maxTotalUsd, root.schema_version));
  }
  // The weekly limit paces the search inside its total: no more than the total, and enough
  // for one full batch, or no batch could ever start.
  let maxCostPer7DaysMicroUsd: number | undefined;
  if (limits.max_usd_per_7_days !== undefined) {
    maxCostPer7DaysMicroUsd = Math.round(costUsd(limits.max_usd_per_7_days, "weekly cost limit") * 1_000_000);
    const fullBatch = providers.reduce((sum, entry) => sum + entry.costCeilingMicroUsdPerCall, 0);
    if (maxCostPer7DaysMicroUsd > Math.round(maxTotalUsd * 1_000_000) || maxCostPer7DaysMicroUsd < fullBatch) {
      fail("the weekly cost limit must be no more than the total and cover at least one full batch");
    }
  }

  return {
    fingerprint: sourcingEnvelopeFingerprint(document),
    campaignSlug,
    environment: environment as VerifiedSourcingEnvelope["environment"],
    maxTotalCandidates,
    maxTotalLeads,
    maxTotalCostMicroUsd: Math.round(maxTotalUsd * 1_000_000),
    maxProviderDispatches,
    ...(maxCostPer7DaysMicroUsd === undefined ? {} : { maxCostPer7DaysMicroUsd }),
    providers,
    stages,
  };
}

/** The envelope's identity: a hash of its canonical document. Computed, never supplied. */
export function sourcingEnvelopeFingerprint(document: unknown): string {
  return sha256Hex(canonicalJson(document));
}

const APPROVAL_FIELDS = [
  "schema_version", "campaign_slug", "envelope_sha256", "approved_at", "approval_statement",
  "max_total_candidates", "max_total_leads", "max_total_usd", "max_provider_dispatches", "fallbacks_allowed",
  "max_usd_per_7_days",
] as const;

export type VerifiedApproval = {
  approvalStatement: string;
  approvedAt: number;
};

/**
 * Check an approval record against the envelope it claims to approve.
 *
 * The record's fingerprint must equal the one recomputed from the document, and the
 * bounds it restates must equal the document's. A record that disagrees with its own
 * envelope in any respect is refused rather than reconciled.
 */
export function verifySourcingApproval(
  approval: unknown,
  envelope: VerifiedSourcingEnvelope,
): VerifiedApproval {
  const record = strictObject(approval, "approval", APPROVAL_FIELDS);
  if (record.schema_version !== 1) fail("the approval uses an unsupported version");
  if (text(record.campaign_slug, "approval campaign", 100).toLowerCase() !== envelope.campaignSlug) {
    fail("the approval belongs to a different campaign");
  }
  const fingerprint = text(record.envelope_sha256, "approval reference", 64).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) fail("the approval reference is not usable");
  if (fingerprint !== envelope.fingerprint) {
    fail("the approval does not cover these limits; they changed after it was given");
  }
  // The record restates the bounds the client was shown. A restatement that disagrees
  // with the document means one of the two was edited, so neither can be trusted.
  if (record.max_total_candidates !== envelope.maxTotalCandidates
    || record.max_total_leads !== envelope.maxTotalLeads
    || Math.round(costUsd(record.max_total_usd, "approved total") * 1_000_000) !== envelope.maxTotalCostMicroUsd
    || record.max_provider_dispatches !== envelope.maxProviderDispatches
    || (record.max_usd_per_7_days === undefined
      ? envelope.maxCostPer7DaysMicroUsd !== undefined
      : Math.round(costUsd(record.max_usd_per_7_days, "approved weekly limit") * 1_000_000)
        !== envelope.maxCostPer7DaysMicroUsd)
    || record.fallbacks_allowed !== false) {
    fail("the approval states different limits from the ones it references");
  }
  const approvedAt = Date.parse(text(record.approved_at, "approval time", 40));
  if (!Number.isFinite(approvedAt)) fail("the approval has no usable time");
  return {
    approvalStatement: text(record.approval_statement, "approval wording", 2_000),
    approvedAt,
  };
}
