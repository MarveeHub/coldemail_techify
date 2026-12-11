import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { providerAffordableUnits, providerStartPriceUsd, providerUnitPriceUsd } from "./bounded-sourcing-contracts";
import type { ProviderStage } from "./providers/registry";
import type { SourcingEnvelope } from "./sourcing-envelope";

/**
 * Leads from a source other than the lead search: a CSV or JSON file the client exported
 * from another tool, or one a small connector wrote from that tool's API.
 *
 * A file goes through the same checks as searched leads. It is read leniently, because an
 * export from another tool is rarely tidy, and every row it cannot use is counted and named,
 * never dropped in silence. Its columns are matched to the lead fields once, in a mapping
 * saved per source, so the next file from the same tool needs no second look.
 */

export type ImportFile = {
  /** Rows keyed by safe column keys (lowercase, underscores), which the mapping names. */
  rows: Array<Record<string, string>>;
  /** Each safe column key with the header the file actually used. */
  columns: Array<{ key: string; header: string }>;
  /** Rows that could not be read as a row of this file (wrong number of cells). */
  brokenRows: number;
  sha256: string;
};

export class LeadImportError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "LeadImportError";
  }
}

const LABEL = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function assertImportLabel(label: string): string {
  if (!LABEL.test(label)) {
    throw new LeadImportError("import_label_invalid", "Name the lead source in lowercase letters, digits and dashes, for example leadsgorilla.");
  }
  return label;
}

export function columnKey(header: string, index: number): string {
  const key = header.replace(/^﻿/, "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return key || `column_${index + 1}`;
}

/** CSV cells, tolerating quoted commas and line breaks, a byte-order mark and CRLF. */
function csvRecords(text: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const body = text.replace(/^﻿/, "");
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (quoted) {
      if (char === '"' && body[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === "") quoted = true;
    else if (char === ",") { row.push(field); field = ""; }
    else if (char === "\n") { row.push(field.replace(/\r$/, "")); records.push(row); row = []; field = ""; }
    else field += char;
  }
  if (field || row.length) { row.push(field.replace(/\r$/, "")); records.push(row); }
  return records;
}

function flatJson(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row: Record<string, string> = {};
  for (const [header, cell] of Object.entries(value as Record<string, unknown>)) {
    row[header] = cell === null || cell === undefined ? ""
      : typeof cell === "object" ? JSON.stringify(cell) : String(cell);
  }
  return row;
}

export async function readImportFile(path: string): Promise<ImportFile> {
  const raw = await readFile(path, "utf8");
  const sha256 = createHash("sha256").update(raw).digest("hex");
  const lower = path.toLowerCase();
  let headers: string[];
  let records: Array<Record<string, string> | null>;
  if (lower.endsWith(".json") || lower.endsWith(".jsonl")) {
    let values: unknown[];
    try {
      const parsed = lower.endsWith(".jsonl")
        ? raw.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line) as unknown)
        : JSON.parse(raw) as unknown;
      values = Array.isArray(parsed) ? parsed
        : Array.isArray((parsed as { items?: unknown })?.items) ? (parsed as { items: unknown[] }).items : [];
    } catch {
      throw new LeadImportError("import_file_unreadable", "The file is not valid JSON.");
    }
    records = values.map(flatJson);
    headers = [...new Set(records.flatMap((row) => row ? Object.keys(row) : []))];
  } else {
    const table = csvRecords(raw);
    headers = table.shift() ?? [];
    records = table.filter((cells) => cells.some((cell) => cell.trim())).map((cells) =>
      cells.length === headers.length || (cells.length > headers.length && cells.slice(headers.length).every((cell) => !cell.trim()))
        ? Object.fromEntries(headers.map((header, index) => [header, cells[index] ?? ""]))
        : null);
  }
  if (headers.length === 0) throw new LeadImportError("import_file_empty", "The file has no columns.");
  const columns: Array<{ key: string; header: string }> = [];
  const used = new Set<string>();
  for (const [index, header] of headers.entries()) {
    let key = columnKey(header, index);
    for (let suffix = 2; used.has(key); suffix += 1) key = `${columnKey(header, index)}_${suffix}`;
    used.add(key);
    columns.push({ key, header: header.replace(/^﻿/, "").trim() || `Column ${index + 1}` });
  }
  const rows: Array<Record<string, string>> = [];
  let brokenRows = 0;
  for (const record of records) {
    if (!record) { brokenRows += 1; continue; }
    const row: Record<string, string> = {};
    for (const [index, header] of headers.entries()) row[columns[index].key] = (record[header] ?? "").trim();
    rows.push(row);
  }
  return { rows, columns, brokenRows, sha256 };
}

/**
 * Header names other tools use for each lead field, compared as safe column keys.
 * The draft mapping is a starting point; the agent checks it against the file and edits it.
 */
const FIELD_HEADERS: Record<string, string[]> = {
  linkedin_url: ["linkedin", "linkedin_url", "linkedin_profile", "linkedin_profile_url", "person_linkedin_url", "profile_url", "linkedin_link", "li_url"],
  email: ["email", "work_email", "email_address", "business_email", "professional_email", "contact_email", "verified_email"],
  first_name: ["first_name", "firstname", "first", "given_name"],
  last_name: ["last_name", "lastname", "last", "surname", "family_name"],
  full_name: ["name", "full_name", "contact_name", "person_name", "contact"],
  job_title: ["title", "job_title", "position", "role", "job_position", "designation"],
  headline: ["headline"],
  seniority_level: ["seniority", "seniority_level"],
  company_name: ["company", "company_name", "organization", "organisation", "organization_name", "account_name", "employer", "business_name"],
  company_domain: ["domain", "company_domain", "website_domain", "email_domain"],
  company_website: ["website", "company_website", "company_url", "url", "web", "homepage"],
  company_linkedin_url: ["company_linkedin", "company_linkedin_url", "organization_linkedin_url"],
  city: ["city", "person_city", "location_city"],
  region: ["state", "region", "province", "person_state"],
  country: ["country", "person_country", "location_country"],
  company_country: ["company_country", "organization_country", "hq_country", "company_hq_country", "headquarters_country"],
  company_employee_count_raw: ["employees", "company_size", "employee_count", "number_of_employees", "num_employees", "headcount", "size", "company_employees", "staff_count"],
  company_revenue_raw: ["revenue", "annual_revenue", "company_revenue", "company_annual_revenue", "estimated_revenue"],
  industry: ["industry", "company_industry", "sector"],
  keywords: ["keywords", "tags", "specialties"],
  company_description: ["description", "company_description", "about", "short_description"],
};

/** Fields that read the same column as another field and are filled from it. */
const DERIVED_FIELDS: Record<string, string> = {
  company_employee_count_min: "company_employee_count_raw",
  company_employee_count_max: "company_employee_count_raw",
  company_revenue_usd_min: "company_revenue_raw",
  company_revenue_usd_max: "company_revenue_raw",
};

export type ImportMapping = {
  schema_version: 1;
  provider: "import";
  actor_id: string;
  status: "draft" | "checked";
  observed_output_fields: string[];
  fields: Record<string, string | string[]>;
};

export function draftImportMapping(label: string, file: ImportFile): ImportMapping {
  const keys = new Set(file.columns.map((column) => column.key));
  const fields: Record<string, string | string[]> = {};
  for (const [field, names] of Object.entries(FIELD_HEADERS)) {
    const match = names.find((name) => keys.has(name));
    if (match) fields[field] = match;
  }
  for (const [field, from] of Object.entries(DERIVED_FIELDS)) {
    if (fields[from]) fields[field] = fields[from];
  }
  // A person is told apart by their LinkedIn profile first, then their email.
  const identity = [fields.linkedin_url, fields.email].filter((value): value is string => typeof value === "string");
  if (identity.length > 0) fields.source_id = identity;
  return {
    schema_version: 1, provider: "import", actor_id: `import:${label}`, status: "draft",
    observed_output_fields: file.columns.map((column) => column.key), fields,
  };
}

export async function loadImportMapping(path: string, label: string): Promise<ImportMapping> {
  let mapping: ImportMapping;
  try {
    mapping = JSON.parse(await readFile(path, "utf8")) as ImportMapping;
  } catch {
    throw new LeadImportError("import_mapping_missing", "This lead source's columns have not been matched yet. Profile the file first.");
  }
  if (mapping.actor_id !== `import:${label}` || typeof mapping.fields !== "object" || !mapping.fields?.source_id) {
    throw new LeadImportError("import_mapping_invalid", "The saved column matching for this lead source needs a LinkedIn or email column to tell people apart.");
  }
  return mapping;
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

/** How full each matched field is, for the profile the client sees. */
export function fieldFillRates(file: ImportFile, mapping: ImportMapping): Array<{ field: string; filled: number }> {
  return Object.entries(mapping.fields)
    .filter(([field]) => field !== "source_id" && !(field in DERIVED_FIELDS))
    .map(([field, paths]) => {
      const list = typeof paths === "string" ? [paths] : paths;
      return { field, filled: file.rows.filter((row) => list.some((key) => (row[key] ?? "").trim())).length };
    });
}

const FIELD_WORDS: Record<string, string> = {
  linkedin_url: "LinkedIn", email: "email", first_name: "first name", last_name: "last name",
  full_name: "name", job_title: "job title", headline: "headline", seniority_level: "seniority",
  company_name: "company", company_domain: "company domain", company_website: "website",
  company_linkedin_url: "company LinkedIn", city: "city", region: "state", country: "country",
  company_country: "company country", company_employee_count_raw: "company size",
  company_revenue_raw: "revenue", industry: "industry", keywords: "keywords",
  company_description: "company description",
};

export function fieldWords(field: string): string {
  return FIELD_WORDS[field] ?? field.replace(/_/g, " ");
}

export type ImportCost = {
  people: number; batches: number; batchSize: number; perPersonUsd: number; estimateUsd: number;
};

/**
 * What checking the leads that passed the free checks costs, at the observed per-person
 * prices, as if every one needed every paid check (the email lookup only runs where the
 * source gave no email, so the real cost is lower). The per-call ceilings are safety caps,
 * not prices, and the campaign budget is the hard limit on every call.
 */
export function importCostEstimate(envelope: SourcingEnvelope, people: number): ImportCost {
  const batchSize = paidBatchSize(envelope);
  const batches = Math.ceil(people / batchSize);
  let perPersonUsd = 0;
  let perBatchUsd = 0;
  for (const [stage, plan] of Object.entries(envelope.stages)) {
    if (!plan || stage === "source_leads") continue;
    const provider = plan.preferred;
    perPersonUsd += providerUnitPriceUsd(provider.actorId, provider.costCeilingUsdPerCall,
      provider.maxRecordsPerCall, stage as ProviderStage);
    perBatchUsd += providerStartPriceUsd(provider.actorId);
  }
  const estimateUsd = Math.ceil((people * perPersonUsd + batches * perBatchUsd) * 100) / 100;
  return { people, batches, batchSize, perPersonUsd, estimateUsd };
}

export type ImportApproval = {
  schema_version: 1;
  file_sha256: string;
  label: string;
  rows: number;
  /** Leads that passed the free checks when the client approved. */
  people: number;
  estimate_usd: number;
  approval_statement: string;
  approved_at: string;
};

/** The saved approval, or null when there is none or it predates the lead count and estimate. */
export async function loadImportApproval(path: string): Promise<ImportApproval | null> {
  try {
    const approval = JSON.parse(await readFile(path, "utf8")) as Partial<ImportApproval>;
    return typeof approval.people === "number" && typeof approval.estimate_usd === "number"
      ? approval as ImportApproval : null;
  } catch {
    return null;
  }
}

/** One batch of a file: its rows are the same on every run, so a resumed batch has the same leads. */
export function importBatchKey(input: {
  environment: string; campaignSlug: string; fileSha256: string; part: number;
}): string {
  return ["import", input.environment, input.campaignSlug, input.fileSha256.slice(0, 16), `part-${input.part}`].join(":");
}

/**
 * How many fit leads one batch sends into the paid checks: as many as the smallest paid
 * check takes in one call, so every lead a batch takes on is checked by that batch. Fit
 * leads beyond this wait, saved, for the next run.
 */
export function paidBatchSize(envelope: SourcingEnvelope): number {
  const limits = Object.entries(envelope.stages).flatMap(([stage, plan]) => {
    if (!plan || stage === "source_leads") return [];
    const provider = plan.preferred;
    return [plan.recordLimit, providerAffordableUnits(
      provider.actorId, provider.costCeilingUsdPerCall, provider.maxRecordsPerCall, stage as ProviderStage,
    )];
  });
  return Math.max(1, Math.min(1000, ...limits));
}
