import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  BoundedSourcingProcessors,
  EmploymentOutcome,
  EnrichmentOutcome,
  QualificationOutcome,
  SourcedCandidate,
  VerificationOutcome,
} from "./bounded-sourcing-run";
import type { CampaignConfig } from "./config";
import { providerStartPriceUsd, providerUnitPriceUsd } from "./bounded-sourcing-contracts";
import { parseCsv, toCsv, type CsvRow } from "./csv";
import type { ProviderStage } from "./providers/registry";
import type { SourcingEnvelope, SourcingProviderEntry } from "./sourcing-envelope";
import { loadUnsureLeadRules, unsureVerdict, UNSURE_RULES_FILE } from "./unsure-lead-rules";

/**
 * The real data steps for bounded campaign sourcing.
 *
 * None of the business rules live here. Normalization, the company and title gates, and
 * current-employment validation are already settled in the campaign's reviewed contracts
 * and their Python implementations, and a second copy of those rules in TypeScript would be
 * a second set of rules to keep honest. So this is a wrapper: it marshals rows in and out,
 * and every judgement is made by the same processor the single-lead path uses.
 *
 * It fails closed in both directions. If a processor cannot run, or produces no row for a
 * candidate, that candidate is rejected with a reason rather than carried forward on an
 * assumption.
 */

export type PythonRunner = (root: string, script: string, args: string[]) => Promise<void>;

export class BoundedProcessorError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "BoundedProcessorError";
  }
}

/**
 * The addresses the reviewed verification processor accepted, and why it excluded the rest.
 * An unreadable manifest yields no filter: normalization then enforces the manifest itself.
 */
async function readVerificationManifest(path: string): Promise<{
  eligible: Set<string> | null;
  excluded: Map<string, string>;
}> {
  let manifest: unknown;
  try { manifest = JSON.parse(await readFile(path, "utf8")); }
  catch { return { eligible: null, excluded: new Map() }; }
  const record = typeof manifest === "object" && manifest !== null ? manifest as Record<string, unknown> : {};
  if (!Array.isArray(record.eligible)) return { eligible: null, excluded: new Map() };
  const eligible = new Set(record.eligible.map((item) =>
    String((item as Record<string, unknown>)?.email ?? "").trim().toLowerCase()));
  const excluded = new Map((Array.isArray(record.excluded) ? record.excluded : []).map((item) => [
    String((item as Record<string, unknown>)?.source_key ?? ""),
    String((item as Record<string, unknown>)?.reason ?? ""),
  ] as const));
  return { eligible, excluded };
}

function runPython(root: string, script: string, args: string[]): Promise<void> {
  return new Promise((done, reject) => {
    const command = process.platform === "win32" ? "python" : "python3";
    execFile(command, [resolve(root, script), ...args], { cwd: root, encoding: "utf8" }, (error) => {
      // The reason is deliberately not the subprocess's own output: it can be long and can
      // quote row data. A failed processor is a stop, not something to interpret.
      if (error) reject(new BoundedProcessorError("sourcing_local_processor_failed"));
      else done();
    });
  });
}

/**
 * Turn a processor's reason code into something a person can read.
 *
 * The codes are the reviewed vocabulary and stay authoritative; this only decides how they
 * are worded. An unmapped code still reads as a sentence rather than as an identifier,
 * because a client seeing `company_relevance_clear_non_fit` has learned nothing.
 */
const REASON_WORDING: Record<string, string> = {
  company_relevance_clear_non_fit: "Not the kind of company this campaign targets.",
  company_relevance_insufficient_evidence: "Not enough evidence of what the company does.",
  company_relevance_conflicting_evidence: "Conflicting evidence about what the company does.",
  company_naics_missing_supporting_terms_only: "The industry code is right but nothing else confirms the fit.",
  company_country_insufficient_evidence: "Could not confirm the company is US-based.",
  company_country_non_us: "The company is not based in the US.",
  linkedin_and_email_conflict_with_supplied_person: "Their LinkedIn profile and email address point to different people.",
  source_title_non_target: "Their job title is not one this campaign contacts.",
  sam_and_dod_relationship_evidence_missing: "No evidence of federal or defense work.",
  sam_registration_evidence_missing: "No federal registration evidence.",
  dod_award_or_prime_contract_evidence_missing: "No defense contract evidence.",
  company_explicitly_non_independent: "The company is part of a larger group.",
  company_non_independence_confirmed: "The company is part of a larger group.",
  company_independence_evidence_conflicting: "Conflicting evidence about whether the company is independent.",
  cui_confirmed_no: "The company confirmed it does not handle the sensitive data this campaign is about.",
  cui_status_unrecognized: "Could not read the company's sensitive-data status.",
  cui_unknown: "No evidence about whether the company handles the sensitive data this campaign is about.",
  suppressed_or_prior_excluded: "Already excluded from this campaign.",
  merge_review_required: "Two records may be the same person and need a human look.",
  profile_not_found: "Their profile could not be found.",
  person_identity_conflict: "The profile found did not match this person.",
  blocked_employment_review: "Their current job needs a human look.",
  employee_count_bucketed_or_range: "Their company size is only given as a range.",
  employee_count_insufficient_evidence: "No usable information about the company's size.",
  employee_count_outside_approximate_target: "The company is outside the size range this campaign targets.",
  employee_count_clearly_below_target: "The company is smaller than this campaign targets.",
  employee_count_clearly_above_target: "The company is larger than this campaign targets.",
  employee_count_above_max: "The company is larger than this campaign targets.",
  employee_count_below_min: "The company is smaller than this campaign targets.",
  employee_count_range_straddles_max: "The company may be larger than this campaign targets.",
  employee_count_range_straddles_min: "The company may be smaller than this campaign targets.",
  employee_count_approximate: "The company's size is only an estimate.",
  employee_count_incomplete_range: "The company's size is only partly reported.",
  employee_count_invalid_range: "The company's size data contradicts itself.",
  revenue_insufficient_evidence: "No usable information about the company's revenue.",
  revenue_above_max: "The company's revenue is above what this campaign targets.",
  revenue_below_min: "The company's revenue is below what this campaign targets.",
  revenue_clearly_above_target: "The company's revenue is well above what this campaign targets.",
  revenue_clearly_below_target: "The company's revenue is well below what this campaign targets.",
  revenue_outside_approximate_target: "The company's revenue is outside the range this campaign targets.",
  revenue_range_straddles_max: "The company's revenue may be above what this campaign targets.",
  revenue_range_straddles_min: "The company's revenue may be below what this campaign targets.",
  revenue_approximate: "The company's revenue is only an estimate.",
  revenue_incomplete_range: "The company's revenue is only partly reported.",
  revenue_invalid_range: "The company's revenue data contradicts itself.",
  no_qualification_result: "The fit check produced no result for them.",
};

/**
 * Codes that record something that passed, not something that failed.
 *
 * The reviewed qualifier emits its whole reasoning, positives included, so a rejection's code
 * list contains both. Without this, a rejection whose failing code happens to be unmapped
 * could be explained to a client with a passing one — which would be worse than saying
 * nothing specific at all.
 */
const PASSING_REASON_CODES = new Set([
  // A campaign that does not require specialist federal evidence records that it did not ask.
  // It is a pass, and must never be offered to a client as a reason someone was rejected.
  "federal_evidence_not_required", "cui_not_required", "company_independence_not_required",
  "employee_count_within_target_range", "employee_count_within_range",
  "revenue_within_target_range", "revenue_within_range", "revenue_not_reported",
  "title_qualified", "company_naics_supported", "company_naics_family_matched",
  "company_country_confirmed", "cui_confirmed", "cui_strong_indicator",
  "company_independent_confirmed", "sam_registration_confirmed",
  "dod_award_confirmed", "defense_relationship_confirmed",
  "employee_count_within_target", "revenue_within_target",
]);

/** Plain wording for one reason code, for grouping unsure leads. */
export function reasonWording(code: string): string {
  return humanReason([code], "Another reason.");
}

function humanReason(codes: string[], fallback: string): string {
  // Codes that record a pass are never an explanation for a rejection.
  const failing = codes.filter((code) => code.trim() && !PASSING_REASON_CODES.has(code)
    && !/_(?:qualified|supported|confirmed|matched|within_target)$/.test(code));
  const worded = failing.map((code) => REASON_WORDING[code]).filter((value): value is string => Boolean(value));
  if (worded.length > 0) return [...new Set(worded)].join(" ");
  const first = failing[0];
  if (!first) return fallback;
  // Never surface a raw code: turn it into a sentence and admit it is a general reason.
  const words = first.replace(/_/g, " ").trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
}

function reasonCodes(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function usableEmail(value: string | undefined): string | null {
  const email = (value ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function linkedInProfile(value: unknown): string | null {
  try {
    const url = new URL(String(value ?? ""));
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const path = url.pathname.toLowerCase().replace(/\/+$/, "");
    return url.protocol === "https:" && host === "linkedin.com" && /^\/in\/[^/]+$/.test(path)
      ? `linkedin.com${path}` : null;
  } catch { return null; }
}

/**
 * The eligibility columns the reviewed enrichment and verification processors read.
 *
 * They speak the lead model's vocabulary (`qualification_status`, `suppressed`) while the
 * qualifier writes its own (`initial_qualification_status`). The translation is derived from
 * what the qualifier actually decided rather than asserted: a row that was not shortlisted
 * never reaches these stages, and if one somehow did it would carry its real status.
 */
function emailDomainOf(email: string | undefined): string {
  const at = (email ?? "").lastIndexOf("@");
  return at < 0 ? "" : (email as string).slice(at + 1);
}

function eligibilityColumns(row: CsvRow): CsvRow {
  const shortlisted = row.initial_qualification_status === "shortlisted";
  const status = shortlisted
    ? (row.cui_status === "unknown" ? "qualified_cui_unknown" : "qualified")
    : (row.initial_qualification_status || "pending");
  return {
    qualification_status: row.qualification_status || status,
    suppressed: row.suppressed || "false",
  };
}

/**
 * Where the email being verified came from, recorded so verification can prove the address it
 * checks is one this campaign actually selected.
 *
 * Appended to whatever the earlier processors wrote rather than substituted for it: the
 * employment validator writes an empty list, which is present but says nothing, and treating
 * that as "already recorded" is what left every row without provenance.
 */
function emailProvenance(row: CsvRow, email: string): string {
  let existing: Array<Record<string, unknown>> = [];
  try {
    const parsed = JSON.parse(row.candidate_email_provenance_json || "[]") as unknown;
    if (Array.isArray(parsed)) {
      existing = parsed.filter((entry): entry is Record<string, unknown> =>
        typeof entry === "object" && entry !== null && !Array.isArray(entry));
    }
  } catch {
    existing = [];
  }
  if (existing.some((entry) => String(entry.email ?? "").trim().toLowerCase() === email)) {
    return JSON.stringify(existing);
  }
  // Enrichment records its own status on the row, so the true origin is readable rather than
  // assumed.
  const source = row.email_enrichment_status === "found" ? "email_enrichment" : "source";
  return JSON.stringify([...existing, { email, source }]);
}

function candidateFromRow(row: CsvRow): SourcedCandidate {
  return {
    sourceKey: row.source_key ?? "",
    sourceId: row.source_id ?? "",
    firstName: row.first_name ?? "",
    lastName: row.last_name ?? "",
    jobTitle: row.validated_job_title || row.job_title || "",
    companyName: row.validated_company_name || row.company_name || "",
    companyDomain: (row.validated_company_domain || row.company_domain || "").toLowerCase(),
    linkedinUrl: row.linkedin_url ?? "",
    workEmail: usableEmail(row.selected_work_email || row.email),
    // The whole normalized row travels with the candidate so persistence and the later
    // processors work from what the reviewed normalizer actually produced.
    fields: { ...row },
  };
}

/** The persistence shape the bounded candidate import expects, from a normalized row. */
export function candidateImportFields(candidate: SourcedCandidate): Record<string, unknown> {
  const row = candidate.fields as CsvRow;
  const text = (key: string) => (row[key]?.trim() ? row[key].trim() : undefined);
  const integer = (key: string) => {
    const value = Number(row[key]);
    return row[key]?.trim() && Number.isSafeInteger(value) ? value : undefined;
  };
  return {
    sourceId: candidate.sourceId,
    firstName: text("first_name"), lastName: text("last_name"),
    jobTitle: text("job_title"), companyName: text("company_name"),
    companyDomain: candidate.companyDomain || undefined,
    linkedinUrl: text("linkedin_url"),
    city: text("city"), region: text("region"), country: text("country"),
    companyEmployeeCountRaw: text("company_employee_count_raw"),
    companyEmployeeCountMin: integer("company_employee_count_min"),
    companyEmployeeCountMax: integer("company_employee_count_max"),
    companyRevenueRaw: text("company_revenue_raw"),
    companyRevenueUsdMin: integer("company_revenue_usd_min"),
    companyRevenueUsdMax: integer("company_revenue_usd_max"),
    naicsCode: text("naics_code"), samUei: text("sam_uei"),
    defenseExposureEvidence: text("defense_exposure_evidence"),
    defenseExposureSourceUrl: text("defense_exposure_source_url"),
    cuiStatus: text("cui_status") as "confirmed" | "strong_indicator" | "unknown" | "confirmed_no" | undefined,
    cuiEvidence: text("cui_evidence"), cuiSourceUrl: text("cui_source_url"),
    intentSignals: text("intent_signals"),
    evidenceObservedAt: integer("evidence_observed_at"),
  };
}

/**
 * Where each stage's reviewed output mapping lives.
 *
 * Resolved by convention from the campaign's own lead directory, the same way the
 * single-lead path resolves it. The envelope deliberately does not carry these: which
 * normalization contract applies is a product decision, not a bound the client approves.
 */
const STAGE_MAPPING_FILE: Partial<Record<ProviderStage, string>> = {
  source_leads: "apify-mapping.json",
  employment_validation: "apify-harvest-mapping.json",
};

export class BoundedSourcingLocalProcessors implements BoundedSourcingProcessors {
  private directory: string | null = null;
  /** The normalized row for every candidate this batch has seen, keyed by source key. */
  private readonly rows = new Map<string, CsvRow>();

  constructor(
    private readonly root: string,
    private readonly campaign: CampaignConfig,
    private readonly envelope: SourcingEnvelope,
    private readonly python: PythonRunner = runPython,
  ) {}

  private campaignLeadPath(name: string): string {
    const sourceConfig = this.campaign.references.apify_source_config;
    const slash = sourceConfig.lastIndexOf("/");
    if (slash < 1) throw new BoundedProcessorError("sourcing_campaign_reference_invalid");
    return `${sourceConfig.slice(0, slash)}/${name}`;
  }

  private mappingPath(stage: ProviderStage): string {
    const name = STAGE_MAPPING_FILE[stage];
    if (!name) throw new BoundedProcessorError("sourcing_stage_mapping_unknown");
    return this.campaignLeadPath(name);
  }

  private async path(name: string): Promise<string> {
    this.directory ??= await mkdtemp(join(tmpdir(), "techify-bounded-sourcing-"));
    return join(this.directory, name);
  }

  async dispose(): Promise<void> {
    if (this.directory) await rm(this.directory, { recursive: true, force: true });
    this.directory = null;
  }

  /** Rows a processor wrote, or none if it wrote nothing readable. */
  private async readRows(path: string): Promise<CsvRow[]> {
    try {
      return parseCsv(await readFile(path, "utf8"));
    } catch {
      return [];
    }
  }

  /** The stored row for a candidate, or a refusal: a missing row can never be invented. */
  private storedRow(sourceKey: string): CsvRow {
    const row = this.rows.get(sourceKey);
    if (!row) throw new BoundedProcessorError("sourcing_candidate_row_missing");
    return row;
  }

  async normalize(input: {
    items: Array<Record<string, unknown>>;
    provider: SourcingProviderEntry;
    externalRunId: string;
    datasetId: string;
  }): Promise<SourcedCandidate[]> {
    return this.adoptRows(await this.searchRows({
      items: input.items, actorId: input.provider.actorId, runId: input.externalRunId, datasetId: input.datasetId,
    }));
  }

  /** Normalized rows of a lead search's results, with the campaign's search mapping. */
  async searchRows(input: {
    items: Array<Record<string, unknown>>; actorId: string; runId: string; datasetId: string;
  }): Promise<CsvRow[]> {
    if (input.items.length === 0) return [];
    const itemsPath = await this.path("source-items.json");
    const output = await this.path("source-normalized.csv");
    await writeFile(itemsPath, `${JSON.stringify(input.items)}\n`, "utf8");
    await this.python(this.root, "skills/apify-lead-sourcing/scripts/normalize_apify.py", [
      "--input", itemsPath,
      "--mapping", this.mappingPath("source_leads"),
      "--output", output,
      "--actor-id", input.actorId,
      "--run-id", input.runId,
      "--dataset-id", input.datasetId,
    ]);
    return parseCsv(await readFile(output, "utf8"));
  }

  /**
   * Candidates from normalized rows this batch did not normalize itself: an unsure lead's
   * saved row, read back from Convex when the client releases it.
   */
  adoptRows(rows: CsvRow[]): SourcedCandidate[] {
    return rows.filter((row) => (row.source_key ?? "").trim()).map((row) => {
      this.rows.set(row.source_key, row);
      return candidateFromRow(row);
    });
  }

  /**
   * Rows from the client's own file, normalized with its saved column mapping.
   *
   * The same reviewed normalizer as a lead search, so a file and a search produce the same
   * row shape and pass the same checks. The mapping names the file's columns.
   */
  async normalizeImport(input: {
    items: Array<Record<string, unknown>>; label: string; mappingPath: string; fileSha256: string;
  }): Promise<SourcedCandidate[]> {
    if (input.items.length === 0) return [];
    const itemsPath = await this.path("import-items.json");
    const output = await this.path("import-normalized.csv");
    await writeFile(itemsPath, `${JSON.stringify(input.items)}\n`, "utf8");
    await this.python(this.root, "skills/apify-lead-sourcing/scripts/normalize_apify.py", [
      "--input", itemsPath,
      "--mapping", input.mappingPath,
      "--output", output,
      "--actor-id", `import:${input.label}`,
      "--run-id", `import:${input.fileSha256.slice(0, 16)}`,
      "--dataset-id", `import:${input.label}`,
    ]);
    return this.adoptRows(parseCsv(await readFile(output, "utf8")));
  }

  async qualify(candidates: SourcedCandidate[]): Promise<QualificationOutcome[]> {
    if (candidates.length === 0) return [];
    const input = await this.path("qualify-input.csv");
    const output = await this.path("qualify-output.csv");
    await writeFile(input, toCsv(candidates.map((entry) => this.storedRow(entry.sourceKey))), "utf8");
    await this.python(this.root, "skills/list-optimize/scripts/qualify_candidates.py", [
      "--input", input,
      "--config", this.campaign.references.apify_source_config,
      "--output", output,
      "--review-output", await this.path("qualify-review.csv"),
      "--reject-output", await this.path("qualify-reject.csv"),
    ]);
    const qualified = new Map(parseCsv(await readFile(output, "utf8")).map((row) => [row.source_key, row]));
    const rules = await loadUnsureLeadRules(resolve(this.root, this.campaignLeadPath(UNSURE_RULES_FILE)));
    return candidates.map((entry) => {
      const row = qualified.get(entry.sourceKey);
      if (!row) {
        // No verdict is not a pass. Absence is a rejection with a reason.
        return {
          sourceKey: entry.sourceKey, status: "insufficient_evidence" as const,
          reason: "No qualification result was produced for them.",
          codes: ["no_qualification_result"],
        };
      }
      this.rows.set(entry.sourceKey, row);
      // The codes that decided the status. The full list also records passes, and a pass such
      // as `cui_unknown` once stood in for a missing revenue reason.
      const codes = row.initial_qualification_blocking_codes_json === undefined
        ? reasonCodes(row.initial_qualification_reason_codes_json)
        : reasonCodes(row.initial_qualification_blocking_codes_json);
      const shortlisted = row.initial_qualification_status === "shortlisted";
      // The campaign's reviewed vocabulary calls a pass "shortlisted"; the lead model
      // distinguishes a pass whose sensitive-data status is still unknown.
      const verdict = shortlisted
        ? (row.cui_status === "unknown" ? "qualified_cui_unknown" as const : "qualified" as const)
        : row.initial_qualification_status === "do_not_contact"
          ? "do_not_contact" as const
          : row.initial_qualification_status === "disqualified"
            ? "disqualified" as const
            : "insufficient_evidence" as const;
      const reason = shortlisted
        ? "Fits the campaign's criteria."
        : humanReason(codes, "They were not a fit for this campaign.");
      // An unsure lead follows the client's saved decision for its reasons, or stays held.
      const decision = verdict === "insufficient_evidence" ? unsureVerdict(codes, rules) : null;
      const status = decision === "include"
        ? (row.cui_status === "unknown" ? "qualified_cui_unknown" as const : "qualified" as const)
        : decision === "drop" ? "disqualified" as const : verdict;
      if (decision === "include") {
        // Later stages read the qualifier's verdict, so the client's decision becomes it; the
        // original verdict stays on the row for the record.
        this.rows.set(entry.sourceKey, {
          ...row, initial_qualification_status: "shortlisted",
          unsure_original_status: row.initial_qualification_status, likely_fit: "true",
        });
      }
      return {
        sourceKey: entry.sourceKey,
        status,
        reason: decision === "include" ? `Likely fit, as you chose: ${reason}`
          : decision === "drop" ? `${reason} You chose to leave these out.` : reason,
        ...(shortlisted ? {} : { codes }),
        ...(decision === "include" ? { likelyFit: true } : {}),
        // A do-not-contact verdict from the reviewed qualification means the candidate was
        // already suppressed or previously excluded, which is policy provenance.
        ...(status === "do_not_contact" ? { suppressionSourceKey: entry.sourceKey } : {}),
      };
    });
  }

  async validateEmployment(input: {
    candidates: SourcedCandidate[];
    items: Array<Record<string, unknown>>;
    provider: SourcingProviderEntry;
    externalRunId: string;
  }): Promise<EmploymentOutcome[]> {
    if (input.candidates.length === 0) return [];
    const candidatesPath = await this.path("employment-candidates.csv");
    const resultsPath = await this.path("employment-results.json");
    const output = await this.path("employment-output.csv");
    await writeFile(
      candidatesPath,
      toCsv(input.candidates.map((entry) => this.storedRow(entry.sourceKey))),
      "utf8",
    );
    await writeFile(resultsPath, `${JSON.stringify(input.items)}\n`, "utf8");
    await this.python(this.root, "skills/list-optimize/scripts/validate_current_employment.py", [
      "--candidates", candidatesPath,
      "--harvest-results", resultsPath,
      "--mapping", this.mappingPath("employment_validation"),
      "--source-config", this.campaign.references.apify_source_config,
      "--output", output,
      "--review-output", await this.path("employment-review.csv"),
    ]);
    const validated = new Map(parseCsv(await readFile(output, "utf8")).map((row) => [row.source_key, row]));
    return input.candidates.map((entry) => {
      const row = validated.get(entry.sourceKey);
      if (!row) {
        return {
          sourceKey: entry.sourceKey, status: "unresolved" as const,
          reason: "Their current job could not be checked.",
        };
      }
      this.rows.set(entry.sourceKey, row);
      const codes = reasonCodes(row.employment_reason_codes_json);
      const domain = (row.validated_company_domain ?? "").trim().toLowerCase();
      // Confirmed means all three: the processor confirmed employment, the title gate still
      // passes for the validated title, and a company domain was actually established.
      const confirmed = row.employment_validation_status === "confirmed"
        && row.validated_title_gate_status === "continue"
        && Boolean(domain);
      // LinkedIn shows a current company with the source's company name, but the source gave
      // no company LinkedIn link to prove it is that company, and LinkedIn gives no website
      // that disagrees. The lead is kept with its job not confirmed, at the source's company.
      const sourceDomain = (row.sourced_company_domain || emailDomainOf(row.sourced_email)).trim().toLowerCase();
      if (!confirmed && codes.includes("company_identity_name_only") && !domain && sourceDomain
        && (row.sourced_company_name ?? "").trim()
        && !(row.sourced_company_linkedin_url ?? "").trim() && !(row.sourced_company_linkedin_uid ?? "").trim()) {
        const outcome: EmploymentOutcome = {
          sourceKey: entry.sourceKey, status: "not_checked",
          reason: "Job not confirmed: LinkedIn shows a company with the same name, but the source had no company LinkedIn link to prove it is the same one.",
          ...(row.sourced_job_title ? { currentJobTitle: row.sourced_job_title } : {}),
          currentCompanyName: row.sourced_company_name, currentCompanyDomain: sourceDomain,
          employmentEvidenceKey: `${input.externalRunId}:${row.harvest_profile_id || entry.linkedinUrl}`,
        };
        this.markJobNotChecked([outcome]);
        return outcome;
      }
      if (!confirmed) {
        const status = row.employment_validation_status === "mismatch"
          ? "mismatch" as const
          : row.employment_validation_status === "error"
            ? "error" as const
            : "unresolved" as const;
        return {
          sourceKey: entry.sourceKey, status,
          reason: humanReason(codes, "Their current job could not be confirmed."),
        };
      }
      return {
        sourceKey: entry.sourceKey,
        status: "confirmed" as const,
        reason: "Confirmed in their current role at the company.",
        firstNameTrusted: row.first_name_trusted === "true",
        currentJobTitle: row.validated_job_title || undefined,
        currentCompanyName: row.validated_company_name || undefined,
        currentCompanyDomain: domain,
        currentCompanyLinkedinUrl: row.validated_company_linkedin_url || undefined,
        employmentEvidenceKey: `${input.externalRunId}:${row.harvest_profile_id || entry.linkedinUrl}`,
      };
    });
  }

  markJobNotChecked(outcomes: EmploymentOutcome[]): void {
    for (const outcome of outcomes) {
      const row = this.storedRow(outcome.sourceKey);
      const domain = outcome.currentCompanyDomain ?? "";
      // The same columns a job check writes, so the email check reads one shape. The company
      // is the one the source named, and only its domain is approved for the email.
      this.rows.set(outcome.sourceKey, {
        ...row,
        employment_validation_status: "not_checked",
        current_company_requalification_required: "false",
        validated_job_title: outcome.currentJobTitle ?? row.job_title ?? "",
        validated_company_name: outcome.currentCompanyName ?? "",
        validated_company_domain: domain,
        approved_company_domains_json: JSON.stringify(domain ? [domain] : []),
      });
    }
  }

  async normalizeEnrichment(input: {
    candidates: SourcedCandidate[];
    items: Array<Record<string, unknown>>;
    externalRunId: string;
    datasetId: string;
  }): Promise<EnrichmentOutcome[]> {
    if (input.candidates.length === 0) return [];
    const provider = this.envelope.stages.email_enrichment?.preferred;
    if (!provider || provider.actorId !== "harvestapi/linkedin-profile-scraper") {
      throw new BoundedProcessorError("sourcing_enrichment_not_approved");
    }
    const candidatesPath = await this.path("email-search-candidates.csv");
    const resultsPath = await this.path("email-search-results.json");
    const outputPath = await this.path("email-search-employment.csv");
    await writeFile(candidatesPath, toCsv(input.candidates.map((entry) => this.storedRow(entry.sourceKey))), "utf8");
    await writeFile(resultsPath, `${JSON.stringify(input.items)}\n`, "utf8");
    // A second profile fetch must still refer to the same person and current employer.
    // Reuse the reviewed employment validator rather than treating email-mode output as truth.
    await this.python(this.root, "skills/list-optimize/scripts/validate_current_employment.py", [
      "--candidates", candidatesPath,
      "--harvest-results", resultsPath,
      "--mapping", this.mappingPath("employment_validation"),
      "--source-config", this.campaign.references.apify_source_config,
      "--output", outputPath,
      "--review-output", await this.path("email-search-employment-review.csv"),
    ]);
    const validated = new Map((await this.readRows(outputPath)).map((row) => [row.source_key, row]));
    const byProfile = new Map<string, Array<Record<string, unknown>>>();
    for (const item of input.items) {
      const query = item.originalQuery as Record<string, unknown> | undefined;
      const key = linkedInProfile(query?.url) ?? linkedInProfile(item.linkedinUrl);
      if (key) byProfile.set(key, [...(byProfile.get(key) ?? []), item]);
    }
    return input.candidates.map((entry) => {
      const before = this.storedRow(entry.sourceKey);
      const row = validated.get(entry.sourceKey);
      const matches = byProfile.get(linkedInProfile(entry.linkedinUrl) ?? "") ?? [];
      const previousId = before.harvest_profile_id?.trim();
      const sameEmployment = row?.employment_validation_status === "confirmed"
        && row.validated_title_gate_status === "continue"
        && row.validated_company_domain?.toLowerCase() === entry.companyDomain.toLowerCase()
        && (!previousId || previousId === row.harvest_profile_id?.trim());
      let reason = "No work email was found for them.";
      let selected: string | null = null;
      if (usableEmail(before.selected_work_email || before.email)) {
        reason = "This person already has a work email; another lookup needs review.";
      } else if (matches.length !== 1 || !row || !sameEmployment) {
        reason = "Their current role or identity changed during the email lookup and needs review.";
      } else {
        const rawEmails = matches[0].emails;
        // Harvest writes `emails: null` when it found the person and no email (live run,
        // 2026-10-26), which keeps the default "No work email was found" reason.
        if (rawEmails === null) {
          // Nothing to select.
        } else if (!Array.isArray(rawEmails)) {
          reason = "The email lookup did not return a readable result.";
        } else {
          const acceptable = rawEmails.filter((value): value is Record<string, unknown> =>
            typeof value === "object" && value !== null && !Array.isArray(value))
            .filter((value) => value.status === "valid" && value.deliverable === true
              && value.free === false && value.catchAllDomain === false)
            .map((value) => usableEmail(typeof value.email === "string" ? value.email : undefined))
            .filter((value): value is string => value !== null)
            .filter((value) => value.split("@")[1] === entry.companyDomain.toLowerCase());
          if (acceptable.length === 1) selected = acceptable[0];
          else if (acceptable.length > 1) reason = "Several current-company emails need review.";
        }
      }
      if (row) {
        let provenance: Array<Record<string, unknown>> = [];
        try {
          const parsed = JSON.parse(before.candidate_email_provenance_json || "[]") as unknown;
          if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== "object" || value === null || Array.isArray(value))) {
            throw new Error("invalid provenance");
          }
          provenance = parsed as Array<Record<string, unknown>>;
        } catch {
          selected = null;
          reason = "The existing email history needs review.";
        }
        const origin = selected ? {
          email: selected, source: "email_enrichment", actor_id: provider.actorId,
          build_id: provider.buildId, provider_run_id: input.externalRunId,
          provider_dataset_id: input.datasetId, source_key: entry.sourceKey,
        } : null;
        const recorded = origin ? [...provenance, origin] : provenance;
        this.rows.set(entry.sourceKey, {
          ...row,
          candidate_email_provenance_json: JSON.stringify(recorded),
          selected_email_provenance_json: JSON.stringify(origin ? [origin] : []),
          selected_work_email: selected ?? "", email: selected ?? "",
          email_route: selected ? "email_verification" : "blocked_email_review",
          email_enrichment_status: selected ? "found" : "review_required",
          email_enrichment_reason: selected ? "" : reason,
        });
      }
      return { sourceKey: entry.sourceKey, email: selected, reason: selected ? "Found a current-company work email." : reason };
    });
  }

  async normalizeVerification(input: {
    emails: Array<{ sourceKey: string; email: string }>;
    items: Array<Record<string, unknown>>;
  }): Promise<VerificationOutcome[]> {
    if (input.emails.length === 0) return [];
    const provider = this.envelope.stages.email_verification?.preferred;
    if (!provider) throw new BoundedProcessorError("sourcing_verification_not_approved");
    const candidatesPath = await this.path("verification-candidates.csv");
    const manifest = await this.path("verification-manifest.json");
    const responses = await this.path("verification-responses.json");
    const output = await this.path("verification-output.csv");
    await writeFile(candidatesPath, toCsv(input.emails.map((entry) => {
      const row = this.storedRow(entry.sourceKey);
      // The provenance must actually name the address being verified. An earlier processor
      // writes an empty list, which is present but says nothing, so it is appended to rather
      // than treated as already recorded.
      const provenance = emailProvenance(row, entry.email);
      return {
        ...row,
        ...eligibilityColumns(row),
        email: entry.email,
        selected_work_email: entry.email,
        email_route: "email_verification",
        candidate_email_provenance_json: provenance,
        selected_email_provenance_json: provenance,
      };
    })), "utf8");
    await this.python(this.root, "skills/email-verification/scripts/apify_email_verification.py", [
      "prepare", "--input", candidatesPath, "--output", manifest,
      "--environment", this.campaign.environment,
      "--campaign-slug", this.envelope.campaignSlug,
      "--actor-id", provider.actorId, "--build-id", provider.buildId,
      "--max-records", String(input.emails.length),
      "--max-total-charge-usd", String(provider.costCeilingUsdPerCall),
      // The per-email price, not the batch ceiling: the processor multiplies this by the
      // batch size, so handing it the ceiling would reject every batch beyond one email.
      "--max-cost-per-email-usd", String(providerUnitPriceUsd(
        provider.actorId, provider.costCeilingUsdPerCall, input.emails.length,
      )),
      "--actor-start-cost-usd", String(providerStartPriceUsd(provider.actorId)),
    ]);
    // The reviewed processor may exclude an address the batch sent, for example one whose
    // domain is not the confirmed employer's. Its answer is set aside rather than handed to
    // normalization, which rightly refuses responses it never asked for; the person stays
    // unusable for this batch.
    const { eligible, excluded } = await readVerificationManifest(manifest);
    const items = eligible
      ? input.items.filter((item) => eligible.has(String(item.email ?? "").trim().toLowerCase()))
      : input.items;
    await writeFile(responses, `${JSON.stringify(items)}\n`, "utf8");
    const verifiedAt = Date.now();
    try {
      await this.python(this.root, "skills/email-verification/scripts/apify_email_verification.py", [
        "normalize", "--candidates", candidatesPath, "--manifest", manifest, "--responses", responses,
        "--output", output, "--summary", await this.path("verification-summary.json"),
        "--environment", this.campaign.environment, "--verified-at", String(verifiedAt),
        "--run-id", "pending", "--dataset-id", "pending",
      ]);
    } catch (error) {
      // The reviewed processor exits non-zero when a batch contains a non-deployable
      // result, which is an outcome rather than a failure. Its rows are still authoritative;
      // if it wrote nothing at all, the whole batch is unknown and stays unknown.
      if ((await this.readRows(output)).length === 0) throw error;
    }
    const verified = new Map((await this.readRows(output)).map((row) => [row.source_key, row]));
    return input.emails.map((entry) => {
      const row = verified.get(entry.sourceKey);
      if (!row && excluded.get(entry.sourceKey) === "email_domain_not_approved") {
        return {
          sourceKey: entry.sourceKey, email: entry.email, classification: "unknown" as const,
          providerStatusRaw: "not_checked",
          reason: "Their email address is not at the company we confirmed they work for.",
        };
      }
      if (!row) {
        return {
          sourceKey: entry.sourceKey, email: entry.email, classification: "unknown" as const,
          providerStatusRaw: "unknown", reason: "Their email address could not be checked.",
        };
      }
      const classification = row.verification_status === "safe" && row.deployable_verification?.toLowerCase() === "true"
        ? "safe" as const
        : row.verification_status === "risky"
          ? "risky" as const
          : row.verification_status === "invalid"
            ? "invalid" as const
            : "unknown" as const;
      return {
        sourceKey: entry.sourceKey,
        email: entry.email,
        classification,
        providerStatusRaw: row.verification_status_raw || row.verification_status || "unknown",
        reason: classification === "safe"
          ? "Their email address checks out."
          : classification === "risky"
            ? "Their email address looks risky to send to."
            : classification === "invalid"
              ? "Their email address is not valid."
              : "Their email address could not be confirmed.",
      };
    });
  }
}
