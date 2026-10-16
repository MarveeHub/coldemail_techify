import type { ProviderStage } from "./providers/registry";
import reviewedCodeCrafterEnums = require("./reviewed-code-crafter-enums.json");

/**
 * The exact Actor inputs bounded sourcing sends, and the provider facts that constrain
 * them.
 *
 * The release audit found the two most expensive Actors had no declared input at all,
 * which mattered for a specific reason: Code Crafter's own default for `fetch_count` is
 * 100000, so an empty input is not a small call, it is a very large one. Every input here
 * is therefore built explicitly from an approved bound, never left to a provider default.
 *
 * Harvest has the mirror-image problem. Its mode is an enum of two literal strings whose
 * prices differ by two and a half times, and the repository previously carried an internal
 * alias (`profile_details_no_email`) that is not a value the provider accepts. The literal
 * the provider actually expects is spelled out below, and the more expensive mode is
 * refused rather than merely not chosen.
 */

export class BoundedSourcingContractError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "BoundedSourcingContractError";
  }
}

/**
 * Apify refuses to start a run whose `maxTotalChargeUsd` is below the Actor's own
 * minimum, and the refusal it returns says nothing about why. Holding the minimum here
 * means an under-set ceiling is caught before any request leaves, with a reason a person
 * can act on, instead of surfacing as an opaque provider rejection.
 *
 * Rechecked against public Actor metadata on 2026-09-21.
 */
export const PROVIDER_MINIMUM_CHARGE_USD: Record<string, number> = {
  "code_crafter/leads-finder": 0.5,
  "account56/email-verifier": 0.5,
};

/**
 * Observed per-unit prices, for the reviewed processors' own pre-flight cost estimates.
 *
 * These are not a spending control. The real bound is the `maxTotalChargeUsd` this product
 * sets on every run, which the platform enforces whatever a price turns out to be. They exist
 * because the enrichment and verification processors estimate a batch's cost before it runs
 * and need a per-unit figure to do it; handing them the whole batch ceiling instead makes
 * them reject any batch larger than one record.
 *
 * Rechecked against public Actor metadata on 2026-09-21. Tiered prices use the
 * highest currently published tier unless a cheaper client tier has been proven.
 */
export const PROVIDER_UNIT_PRICE_USD: Record<string, number> = {
  "code_crafter/leads-finder": 0.002,
  "harvestapi/linkedin-profile-scraper": 0.004,
  "account56/email-verifier": 0.001,
};

export const PROVIDER_START_PRICE_USD: Record<string, number> = {
  "code_crafter/leads-finder": 0.02,
  "account56/email-verifier": 0.0001,
};

/** The per-unit figure to hand a reviewed processor, or a safe fallback from the ceiling. */
export function providerUnitPriceUsd(
  actorId: string, ceilingUsd: number, units: number, stage?: ProviderStage,
): number {
  if (actorId === "harvestapi/linkedin-profile-scraper" && stage === "email_enrichment") return 0.01;
  const observed = PROVIDER_UNIT_PRICE_USD[actorId];
  if (observed !== undefined) return observed;
  if (!Number.isSafeInteger(units) || units < 1) throw new BoundedSourcingContractError("provider_unit_count_invalid");
  // No observed price: derive the largest per-unit figure that still fits the ceiling.
  return Math.max(0.000001, Math.floor((ceilingUsd / units) * 1_000_000) / 1_000_000);
}

export function providerStartPriceUsd(actorId: string): number {
  return PROVIDER_START_PRICE_USD[actorId] ?? 0;
}

export function providerEstimatedCostUsd(
  actorId: string, ceilingUsd: number, units: number, stage?: ProviderStage,
): number {
  return providerStartPriceUsd(actorId) + providerUnitPriceUsd(actorId, ceilingUsd, units, stage) * units;
}

export function providerAffordableUnits(
  actorId: string, ceilingUsd: number, maximumUnits: number, stage?: ProviderStage,
): number {
  if (!Number.isSafeInteger(maximumUnits) || maximumUnits < 0) {
    throw new BoundedSourcingContractError("provider_unit_count_invalid");
  }
  if (maximumUnits === 0) return 0;
  const unit = providerUnitPriceUsd(actorId, ceilingUsd, maximumUnits, stage);
  const available = ceilingUsd - providerStartPriceUsd(actorId);
  if (available < unit) return 0;
  return Math.min(maximumUnits, Math.floor((available + Number.EPSILON) / unit));
}

/**
 * Which dataset rows an Actor bills its primary pay-per-event charge for.
 *
 * Billing is treated as settled only once the provider has charged every billable row, so
 * this must match what the Actor actually charges. Most Actors charge once per row. The email
 * finder charges only when it returns a verified email, and writes an unbilled NOT_FOUND row
 * otherwise; counting those rows would wait for charges that never come.
 */
const BILLABLE_ROW: Record<string, (row: unknown) => boolean> = {
  "account56/email-verifier": (row) => typeof row === "object" && row !== null
    && ["ok", "disposable", "invalid"].includes(String((row as Record<string, unknown>).result ?? "").toLowerCase()),
};

export function providerBillablePrimaryEvents(actorId: string, items: readonly unknown[]): number {
  const billable = BILLABLE_ROW[actorId];
  return billable ? items.filter(billable).length : items.length;
}

/** Harvest's two live modes, exactly as the provider spells them. */
export const HARVEST_PROFILE_MODE_NO_EMAIL = "Profile details no email ($4 per 1k)";
export const HARVEST_PROFILE_MODE_WITH_EMAIL = "Profile details + email search ($10 per 1k)";

export function assertCostCeilingMeetsProviderMinimum(actorId: string, ceilingUsd: number): void {
  const minimum = PROVIDER_MINIMUM_CHARGE_USD[actorId];
  if (minimum === undefined) return;
  if (!(ceilingUsd >= minimum)) {
    throw new BoundedSourcingContractError(
      "provider_minimum_charge_not_met",
      `This lead search allows $${ceilingUsd.toFixed(2)} for one search call, but the search`
      + ` service will not accept a limit below $${minimum.toFixed(2)}. Raise the per-call`
      + ` limit to at least $${minimum.toFixed(2)} and have the client approve the new limits.`,
    );
  }
}

/**
 * The company and contact criteria a campaign searches on, in the source Actor's own
 * field names, reviewed once and stored with the campaign rather than invented per run.
 *
 * `fetch_count` is deliberately absent: it is not a criterion, it is a bound, and it is
 * supplied from the approved remaining allowance at call time.
 */
export type SourceSearchCriteria = {
  contact_job_title?: string[];
  contact_not_job_title?: string[];
  seniority_level?: string[];
  functional_level?: string[];
  contact_location?: string[];
  contact_city?: string[];
  contact_not_location?: string[];
  contact_not_city?: string[];
  email_status?: string[];
  company_domain?: string[];
  size?: string[];
  company_industry?: string[];
  company_not_industry?: string[];
  company_keywords?: string[];
  company_not_keywords?: string[];
  min_revenue?: string;
  max_revenue?: string;
  funding?: string[];
};

/** Every field the pinned source build accepts. Anything else is refused, not passed on. */
const SOURCE_CRITERIA_FIELDS = new Set<string>([
  "contact_job_title", "contact_not_job_title", "seniority_level", "functional_level",
  "contact_location", "contact_city", "contact_not_location", "contact_not_city",
  "email_status", "company_domain", "size", "company_industry", "company_not_industry",
  "company_keywords", "company_not_keywords", "min_revenue", "max_revenue", "funding",
]);

/** The revenue values the pinned build's select accepts; anything else is not a choice it has. */
const SOURCE_ENUM_VALUES = Object.fromEntries(Object.entries(reviewedCodeCrafterEnums)
  .map(([field, values]) => [field, new Set(values)])) as Record<string, Set<string>>;

export function validateSourceSearchCriteria(value: unknown): SourceSearchCriteria {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BoundedSourcingContractError("source_criteria_invalid");
  }
  const record = value as Record<string, unknown>;
  // `fetch_count` must never appear in reviewed criteria: a stored volume would compete
  // with the approved allowance, and the allowance has to win.
  if ("fetch_count" in record || "file_name" in record) {
    throw new BoundedSourcingContractError(
      "source_criteria_declares_volume",
      "The saved search criteria try to set how many leads to fetch. That number comes from the approved limits.",
    );
  }
  for (const key of Object.keys(record)) {
    if (!SOURCE_CRITERIA_FIELDS.has(key)) throw new BoundedSourcingContractError("source_criteria_unknown_field");
  }
  const criteria: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (key === "min_revenue" || key === "max_revenue") {
      if (typeof entry !== "string" || !SOURCE_ENUM_VALUES[key]?.has(entry)) {
        throw new BoundedSourcingContractError("source_criteria_revenue_invalid");
      }
      criteria[key] = entry;
      continue;
    }
    if (!Array.isArray(entry) || entry.length === 0 || entry.length > 200
      || entry.some((item) => typeof item !== "string" || !item.trim())) {
      throw new BoundedSourcingContractError("source_criteria_list_invalid");
    }
    const values = entry.map((item) => (item as string).trim());
    const allowed = SOURCE_ENUM_VALUES[key];
    if (allowed && values.some((item) => !allowed.has(item))) {
      throw new BoundedSourcingContractError("source_criteria_enum_invalid");
    }
    criteria[key] = values;
  }
  if (Object.keys(criteria).length === 0) {
    throw new BoundedSourcingContractError(
      "source_criteria_empty",
      "The saved search has no criteria, so it would search for everyone.",
    );
  }
  return criteria as SourceSearchCriteria;
}

/**
 * The source Actor's input for one batch.
 *
 * `fetch_count` is always present and always derived from the caller's bound, so the
 * provider's own default can never apply. A bound of zero is refused rather than sent:
 * asking for nothing is a mistake, and asking with the field omitted would be a disaster.
 */
export function buildSourceActorInput(args: {
  criteria: SourceSearchCriteria;
  fetchCount: number;
}): Record<string, unknown> {
  if (!Number.isSafeInteger(args.fetchCount) || args.fetchCount < 1) {
    throw new BoundedSourcingContractError(
      "source_fetch_count_invalid",
      "There is no room left in the approved limits for another lead search call.",
    );
  }
  return { ...validateSourceSearchCriteria(args.criteria), fetch_count: args.fetchCount };
}

/** The employment-validation input, pinned to the no-email mode the campaign approved. */
export function buildEmploymentActorInput(args: {
  profileUrls: string[];
  mode?: string;
}): Record<string, unknown> {
  // Only the cheaper, no-email mode is available to bounded sourcing. Email discovery is
  // a separate approved stage with its own provider, so silently paying 2.5x here would
  // buy something the campaign already has another way of getting.
  if (args.mode !== undefined && args.mode !== HARVEST_PROFILE_MODE_NO_EMAIL) {
    throw new BoundedSourcingContractError(
      "employment_mode_not_approved",
      "Only the profile-details check is approved for this search, not the more expensive one that also looks up emails.",
    );
  }
  const urls = args.profileUrls.map((url) => url.trim()).filter(Boolean);
  if (urls.length === 0) throw new BoundedSourcingContractError("employment_no_profiles");
  if (urls.some((url) => !/^https:\/\/(?:www\.)?linkedin\.com\/in\/[^/\s]+\/?$/i.test(url))) {
    throw new BoundedSourcingContractError("employment_profile_url_invalid");
  }
  return { profileScraperMode: HARVEST_PROFILE_MODE_NO_EMAIL, urls };
}

/** The email-search input: one current profile per person whose work email is missing. */
export function buildEnrichmentActorInput(args: {
  profileUrls: string[];
}): Record<string, unknown> {
  const urls = args.profileUrls.map((url) => url.trim()).filter(Boolean);
  if (urls.length === 0) throw new BoundedSourcingContractError("enrichment_no_profiles");
  if (new Set(urls).size !== urls.length || urls.some((url) =>
    !/^https:\/\/(?:www\.)?linkedin\.com\/in\/[^/\s]+\/?$/i.test(url))) {
    throw new BoundedSourcingContractError("enrichment_profile_url_invalid");
  }
  return { profileScraperMode: HARVEST_PROFILE_MODE_WITH_EMAIL, urls };
}

/** The verification input, at the settings the campaign's contract reviewed. */
export function buildVerificationActorInput(args: { emails: string[]; actorId?: string }): Record<string, unknown> {
  const emails = args.emails.map((email) => email.trim().toLowerCase()).filter(Boolean);
  if (emails.length === 0) throw new BoundedSourcingContractError("verification_no_emails");
  if (emails.some((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new BoundedSourcingContractError("verification_email_invalid");
  }
  if (new Set(emails).size !== emails.length) throw new BoundedSourcingContractError("verification_email_duplicated");
  if (args.actorId !== undefined && args.actorId !== "account56/email-verifier") {
    throw new BoundedSourcingContractError("verification_provider_unreviewed");
  }
  return { emails };
}

/**
 * How many records one stage may request next, given every bound that applies.
 *
 * All four are taken together and the smallest wins, so a batch is sized by whichever
 * approval is tightest rather than by the one the caller happened to check.
 */
export function boundedRequestCount(args: {
  stage: ProviderStage;
  /** What the work in hand needs. */
  wanted: number;
  /** The provider's own per-call cap from the envelope. */
  providerMaxRecords: number;
  /** Candidates the campaign envelope has left. */
  remainingCandidates: number;
}): number {
  const bounds = [args.wanted, args.providerMaxRecords, args.remainingCandidates];
  if (bounds.some((bound) => !Number.isSafeInteger(bound) || bound < 0)) {
    throw new BoundedSourcingContractError("bounded_request_count_invalid");
  }
  return Math.max(0, Math.min(...bounds));
}
