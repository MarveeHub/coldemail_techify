import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { assertNoQuestionnaireSecrets, normalizeWebsite, slugifyCampaignName } from "./schema.ts";
import {
  normalizeBoldLabelLine,
  readTechifyOfferDocument,
} from "./techify-offer-import.ts";
import {
  interpretEmployeePreferenceText,
  interpretRevenuePreferenceText,
  interpretTargetCompanyText,
} from "./interpretation.ts";
import type {
  ClientFieldResolution,
  ClientFieldResolutionStatus,
  ImportedDocumentContext,
  ImportedDocumentFormat,
  QuestionnaireAnswers,
} from "./types.ts";

const MAX_DOCUMENT_BYTES = 10_000_000;
const MAX_EXTRACTED_CHARACTERS = 1_000_000;
const NO_SETUP_FACTS_WARNING =
  "No setup facts could be read confidently. The document is saved as context, and the questions "
  + "will collect what is needed.";
const DOCUMENT_SECRET_LABEL = /^\s*(?:api[ _-]?key|authorization|credential|password|private[ _-]?key|secret|token)\s*:/im;

export type DocumentImportFileSystem = {
  readFile(path: string): Promise<Uint8Array>;
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<{ isFile(): boolean; size: number }>;
};

const defaultFileSystem: DocumentImportFileSystem = { readFile, realpath, stat };

export type ImportedFieldCandidate = {
  fieldId: keyof QuestionnaireAnswers;
  value?: QuestionnaireAnswers[keyof QuestionnaireAnswers];
  status: ClientFieldResolutionStatus;
  raw: string;
};

export type DocumentImportResult = {
  document: ImportedDocumentContext;
  candidates: ImportedFieldCandidate[];
  warnings: string[];
};

export class DocumentImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentImportError";
  }
}

const LABELS = new Map<string, string>([
  ["brand", "brand"], ["brand name", "brand"], ["public brand", "brand"], ["company name", "brand"],
  ["website", "website"], ["public website", "website"],
  ["sender", "sender"], ["sender name", "sender"], ["sender role", "senderRole"], ["sender title", "senderRole"],
  ["offer", "offer"], ["what we sell", "offer"], ["core offer", "offer"],
  ["outcome", "outcome"], ["primary outcome", "outcome"], ["customer outcome", "outcome"],
  ["cta", "cta"], ["call to action", "cta"], ["next step", "cta"],
  ["target market", "targetMarket"], ["target companies", "targetMarket"],
  ["target geography", "regions"], ["geography", "regions"], ["regions", "regions"],
  ["company types", "companyTypes"], ["company type", "companyTypes"], ["industries", "companyTypes"],
  ["employee range", "employees"], ["employee size", "employees"],
  ["revenue", "revenue"], ["revenue range", "revenue"],
  ["buyer roles", "buyers"], ["buyers", "buyers"], ["job titles", "buyers"],
  ["company exclusions", "companyExclusions"], ["companies to exclude", "companyExclusions"],
  ["must-have rules", "qualification"], ["qualification rules", "qualification"],
  ["approved proof", "approvedClaims"], ["approved claims", "approvedClaims"],
  ["pending proof", "pendingClaims"], ["pending claims", "pendingClaims"],
  ["prohibited claims", "prohibitedClaims"], ["never say", "prohibitedClaims"],
  ["campaign", "campaign"], ["campaign name", "campaign"],
  ["monthly volume", "monthlyVolume"], ["expected monthly volume", "monthlyVolume"],
  ["existing outreach setup", "existingInfrastructure"], ["existing sending infrastructure", "existingInfrastructure"],
]);

function cleanText(value: string): string {
  return value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
}

function cleanValue(value: string): string {
  return value.trim().replace(/[\t ]+/g, " ");
}

function list(value: string): string[] {
  return value.split(/[,;\n]/).map(cleanValue).filter(Boolean);
}

function explicitNone(value: string): boolean {
  return /^(?:none|no|no preference|not relevant|no approved proof yet)[.!]?$/i.test(cleanValue(value));
}

function ignoredExampleLabel(label: string): boolean {
  return /\b(?:example|sample|template|placeholder)\b/i.test(label);
}

const DOCUMENT_SECTION_HEADING = /^(?:business|business identity|offer|target market|target companies|buyers|buyer roles|qualification|proof|claims|outreach|campaign|sending plan|outreach setup)$/i;

function removeExampleSections(text: string): string {
  const withoutFences = text.replace(/```[\s\S]*?```/g, "");
  const lines = withoutFences.split("\n");
  const kept: string[] = [];
  let skipExampleSection = false;
  for (const line of lines) {
    const markdownHeading = line.match(/^\s{0,3}#{1,6}\s+(.+)$/)?.[1]?.trim();
    const plainHeading = line.trim().replace(/:$/, "");
    const heading = markdownHeading ?? (/^[A-Z][A-Z\s/&-]{2,50}:?$/.test(line.trim()) || DOCUMENT_SECTION_HEADING.test(plainHeading)
      ? plainHeading : undefined);
    if (heading !== undefined) {
      skipExampleSection = ignoredExampleLabel(heading);
      if (skipExampleSection) continue;
    }
    if (!skipExampleSection) kept.push(line);
  }
  return kept.join("\n");
}

function labeledValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  const source = removeExampleSections(text);
  const lines = source.split("\n").map((line) => normalizeBoldLabelLine(line.trim())).filter(Boolean);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const inline = line.match(/^(?:[-*]\s*)?([^:#]{2,50})\s*:\s*(.+)$/);
    if (inline) {
      const label = inline[1].trim().toLowerCase();
      if (ignoredExampleLabel(label)) continue;
      const canonical = LABELS.get(label);
      if (canonical && !values.has(canonical)) values.set(canonical, cleanValue(inline[2]));
      continue;
    }
    const heading = line.replace(/^#{1,6}\s*/, "").replace(/:$/, "").trim().toLowerCase();
    if (ignoredExampleLabel(heading)) continue;
    const canonical = LABELS.get(heading);
    if (canonical && !values.has(canonical) && lines[index + 1] && !/^[^:#]{2,50}:\s*.+$/.test(lines[index + 1])) {
      values.set(canonical, cleanValue(lines[index + 1]));
    }
  }
  return values;
}

function candidate(
  fieldId: keyof QuestionnaireAnswers,
  value: QuestionnaireAnswers[keyof QuestionnaireAnswers] | undefined,
  raw: string,
  status: ClientFieldResolutionStatus = value === undefined ? "ambiguous" : "confirmed",
): ImportedFieldCandidate {
  return { fieldId, value, raw, status };
}

function candidatesFromLabels(values: Map<string, string>): ImportedFieldCandidate[] {
  const result: ImportedFieldCandidate[] = [];
  const addText = (label: string, field: keyof QuestionnaireAnswers) => {
    const raw = values.get(label);
    if (raw !== undefined) result.push(candidate(field, raw, raw));
  };
  addText("brand", "publicBrandName");
  const website = values.get("website");
  if (website !== undefined) {
    try {
      result.push(candidate("website", normalizeWebsite(website), website));
    } catch {
      result.push(candidate("website", undefined, website));
    }
  }
  const sender = values.get("sender");
  if (sender !== undefined) {
    const combined = sender.match(/^(.+?)\s+(?:[-–—]|as)\s+(.+)$/i);
    result.push(candidate("senderFullName", combined?.[1] ?? sender, sender));
    if (combined?.[2]) result.push(candidate("senderRole", combined[2], sender));
  }
  addText("senderRole", "senderRole");
  addText("offer", "offerDescription");
  addText("outcome", "primaryOutcome");
  addText("cta", "desiredCta");

  const target = values.get("targetMarket");
  if (target !== undefined) {
    const interpreted = interpretTargetCompanyText(target);
    for (const [fieldId, value] of Object.entries(interpreted.values)) {
      result.push(candidate(fieldId as keyof QuestionnaireAnswers, value, target));
    }
    for (const missing of interpreted.needsFollowUp) {
      const fieldId = missing === "Location" ? "targetRegions"
        : missing === "Company type" ? "targetCompanyTypes"
          : missing.includes("Employee") ? "employeePreference" : undefined;
      if (fieldId && !result.some((entry) => entry.fieldId === fieldId)) result.push(candidate(fieldId, undefined, target));
    }
  }
  const regions = values.get("regions");
  if (regions !== undefined) result.push(candidate("targetRegions", list(regions), regions));
  const companyTypes = values.get("companyTypes");
  if (companyTypes !== undefined) result.push(candidate("targetCompanyTypes", list(companyTypes), companyTypes));
  const employees = values.get("employees");
  if (employees !== undefined) {
    const interpreted = interpretEmployeePreferenceText(employees);
    if (Object.keys(interpreted.values).length === 0) result.push(candidate("employeePreference", undefined, employees));
    for (const [fieldId, value] of Object.entries(interpreted.values)) {
      result.push(candidate(fieldId as keyof QuestionnaireAnswers, value, employees,
        value === "no_preference" ? "no_preference" : "confirmed"));
    }
  }
  const revenue = values.get("revenue");
  if (revenue !== undefined) {
    const interpreted = interpretRevenuePreferenceText(revenue.replace(/\bUS\$/gi, "$"));
    if (Object.keys(interpreted.values).length === 0) result.push(candidate("revenueRelevant", undefined, revenue));
    for (const [fieldId, value] of Object.entries(interpreted.values)) {
      result.push(candidate(fieldId as keyof QuestionnaireAnswers, value, revenue,
        fieldId === "revenueRelevant" && value === false ? "no_preference" : "confirmed"));
    }
  }
  const buyers = values.get("buyers");
  if (buyers !== undefined) result.push(candidate("buyerRoleCategories", list(buyers), buyers));
  for (const [label, field] of [
    ["companyExclusions", "companyExclusions"],
    ["prohibitedClaims", "prohibitedClaims"],
  ] as const) {
    const raw = values.get(label);
    if (raw !== undefined) result.push(candidate(field, explicitNone(raw) ? [] : list(raw), raw,
      explicitNone(raw) ? "explicitly_none" : "confirmed"));
  }
  const qualification = values.get("qualification");
  if (qualification !== undefined) {
    result.push(candidate("qualificationConditions", explicitNone(qualification) ? [] : list(qualification).map((condition) => ({
      condition,
      unknownEvidencePolicy: "continue_provisionally" as const,
    })), qualification, explicitNone(qualification) ? "explicitly_none" : "confirmed"));
  }
  for (const [label, field] of [["approvedClaims", "approvedClaims"], ["pendingClaims", "pendingClaims"]] as const) {
    const raw = values.get(label);
    if (raw !== undefined) result.push(candidate(field, explicitNone(raw) ? [] : list(raw).map((claim) => ({ claim })), raw,
      explicitNone(raw) ? "explicitly_none" : "confirmed"));
  }
  const campaign = values.get("campaign");
  if (campaign !== undefined) {
    result.push(candidate("campaignName", campaign, campaign));
    try {
      result.push(candidate("campaignSlug", slugifyCampaignName(campaign), campaign));
    } catch {
      result.push(candidate("campaignSlug", undefined, campaign));
    }
  }
  const volume = values.get("monthlyVolume");
  if (volume !== undefined) {
    const parsed = Number(volume.replace(/[^\d]/g, ""));
    result.push(candidate("expectedMonthlyVolume", Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined, volume));
  }
  const infrastructure = values.get("existingInfrastructure");
  if (infrastructure !== undefined) {
    const status = /^(?:no|none)$/i.test(infrastructure) ? "none"
      : /(?:not sure|unknown|not confirmed)/i.test(infrastructure) ? "not_confirmed"
        : /^(?:yes|available)/i.test(infrastructure) ? "available" : undefined;
    result.push(candidate("existingInfrastructureStatus", status, infrastructure, status ? "confirmed" : "ambiguous"));
    if (status === "none") {
      result.push(candidate("existingSendingDomains", [], infrastructure, "explicitly_none"));
      result.push(candidate("existingMailboxCount", 0, infrastructure));
    }
  }
  return result;
}

function humanizeJsonKey(key: string): string {
  const words = key.replace(/^s-/, "").replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : key;
}

function renderTechifyJsonValue(value: unknown, level: number, label?: string): string[] {
  if (value === null || value === undefined || value === "") return [];
  if (["string", "number", "boolean"].includes(typeof value)) {
    return label ? [`- **${humanizeJsonKey(label)}:** ${String(value)}`] : [String(value)];
  }
  if (Array.isArray(value)) {
    const heading = label ? [`${"#".repeat(Math.min(6, level))} ${humanizeJsonKey(label)}`] : [];
    return [...heading, ...value.flatMap((item, index) =>
      typeof item === "object" && item !== null
        ? [`${"#".repeat(Math.min(6, level + 1))} Item ${index + 1}`, ...renderTechifyJsonValue(item, level + 2)]
        : [`- ${String(item)}`])];
  }
  if (typeof value === "object") {
    const heading = label ? [`${"#".repeat(Math.min(6, level))} ${humanizeJsonKey(label)}`] : [];
    const record = value as Record<string, unknown>;
    const scalar = Object.entries(record).flatMap(([key, child]) =>
      child !== null && ["string", "number", "boolean"].includes(typeof child)
        ? renderTechifyJsonValue(child, level + 1, key) : []);
    const nested = Object.entries(record).flatMap(([key, child]) =>
      child !== null && typeof child === "object" ? renderTechifyJsonValue(child, level + 1, key) : []);
    return [...heading, ...scalar, ...nested];
  }
  return [];
}

function techifyJsonMarkdown(record: Record<string, unknown>): string | undefined {
  if (!Array.isArray(record.sections)) return undefined;
  const blocks = record.sections.flatMap((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const section = raw as Record<string, unknown>;
    const title = typeof section.title === "string" && section.title.trim()
      ? section.title.trim()
      : typeof section.id === "string" ? humanizeJsonKey(section.id) : undefined;
    if (!title) return [];
    return [`## ${title}`, ...renderTechifyJsonValue(section.content, 3)];
  });
  return blocks.length > 0 ? blocks.join("\n") : undefined;
}

function importedJsonCandidates(text: string): ImportedFieldCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DocumentImportError("That JSON file is not valid.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DocumentImportError("The JSON document must contain one setup object.");
  }
  const record = parsed as Record<string, unknown>;
  try {
    assertNoQuestionnaireSecrets(record);
  } catch {
    throw new DocumentImportError("That JSON document appears to contain a credential or secret. Remove it before importing.");
  }
  if (["__proto__", "prototype", "constructor"].some((key) => Object.prototype.hasOwnProperty.call(record, key))) {
    throw new DocumentImportError("The JSON document contains unsupported keys.");
  }
  const techifyMarkdown = techifyJsonMarkdown(record);
  if (techifyMarkdown) {
    const techify = readTechifyOfferDocument(techifyMarkdown);
    if (techify.matched && techify.candidates.length > 0) return techify.candidates;
  }
  const values = new Map<string, string>();
  for (const [rawKey, value] of Object.entries(record)) {
    const canonical = LABELS.get(rawKey.replaceAll("_", " ").toLowerCase());
    if (!canonical || value === undefined || value === null) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") values.set(canonical, String(value));
    else if (Array.isArray(value) && value.every((item) => typeof item === "string")) values.set(canonical, value.join(", "));
  }
  if (record.schema_version === 2 && typeof record.business_identity === "object" && record.business_identity !== null) {
    const business = record.business_identity as Record<string, unknown>;
    const offer = record.offer as Record<string, unknown> | undefined;
    const target = record.target_companies as Record<string, unknown> | undefined;
    const buyers = record.buyer_roles as Record<string, unknown> | undefined;
    const outreach = record.outreach as Record<string, unknown> | undefined;
    if (typeof business.public_brand_name === "string") values.set("brand", business.public_brand_name);
    if (typeof business.website === "string") values.set("website", business.website);
    if (typeof business.sender_full_name === "string") values.set("sender", business.sender_full_name);
    if (typeof business.sender_role === "string") values.set("senderRole", business.sender_role);
    if (typeof offer?.description === "string") values.set("offer", offer.description);
    if (typeof offer?.primary_outcome === "string") values.set("outcome", offer.primary_outcome);
    if (typeof offer?.desired_cta === "string") values.set("cta", offer.desired_cta);
    if (Array.isArray(target?.regions)) values.set("regions", target.regions.join(", "));
    if (Array.isArray(target?.company_types)) values.set("companyTypes", target.company_types.join(", "));
    if (Array.isArray(buyers?.categories)) values.set("buyers", buyers.categories.join(", "));
    if (typeof outreach?.campaign_name === "string") values.set("campaign", outreach.campaign_name);
  } else if (record.schema_version !== undefined) {
    throw new DocumentImportError("That JSON setup version is not supported.");
  }
  const candidates = candidatesFromLabels(values);
  if (candidates.length === 0) throw new DocumentImportError("No supported setup fields were found in that JSON document.");
  return candidates;
}

async function extractDocx(bytes: Uint8Array): Promise<string> {
  const imported = await import("mammoth");
  const mammoth = ("default" in imported ? imported.default : imported) as {
    extractRawText(input: { buffer: Uint8Array }): Promise<{ value: string; messages: Array<{ type: string }> }>;
  };
  const result = await mammoth.extractRawText({ buffer: bytes });
  if (result.messages.some((message) => message.type === "error")) throw new DocumentImportError("That Word document could not be read safely.");
  return result.value;
}

async function extractPdf(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const data = new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const loadingTask = pdfjs.getDocument({ data, useWorkerFetch: false });
  const document = await loadingTask.promise;
  const pages: string[] = [];
  try {
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const lines: string[] = [];
      let line = "";
      let previousY: number | undefined;
      for (const item of content.items) {
        if (!("str" in item) || !item.str) continue;
        const transform = "transform" in item && Array.isArray(item.transform) ? item.transform : undefined;
        const y = typeof transform?.[5] === "number" ? transform[5] : previousY;
        if (line && previousY !== undefined && y !== undefined && Math.abs(y - previousY) > 2) {
          lines.push(line.trim());
          line = "";
        }
        line += `${line ? " " : ""}${item.str}`;
        if (("hasEOL" in item && item.hasEOL) || item.str.endsWith("\n")) {
          lines.push(line.trim());
          line = "";
        }
        previousY = y;
      }
      if (line.trim()) lines.push(line.trim());
      pages.push(lines.join("\n"));
    }
  } finally {
    await loadingTask.destroy();
  }
  return pages.join("\n");
}

function decodeHtmlEntities(value: string): string {
  const named: Record<string, string> = {
    amp: "&", apos: "'", gt: ">", lt: "<", nbsp: " ", quot: '"',
  };
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
    if (code[0] !== "#") return named[code.toLowerCase()] ?? entity;
    const radix = code[1]?.toLowerCase() === "x" ? 16 : 10;
    const digits = radix === 16 ? code.slice(2) : code.slice(1);
    const point = Number.parseInt(digits, radix);
    return Number.isSafeInteger(point) && point >= 0 && point <= 0x10ffff
      ? String.fromCodePoint(point)
      : entity;
  });
}

function extractHtml(bytes: Uint8Array): string {
  const html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return decodeHtmlEntities(html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<h([1-6])\b[^>]*>/gi, (_tag, level: string) => `\n${"#".repeat(Number(level))} `)
    .replace(/<strong\b[^>]*>/gi, "- **")
    .replace(/<\/strong\s*>/gi, "**")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:address|article|aside|blockquote|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, ""));
}

const TECHIFY_PLAIN_HEADINGS = new Set([
  "company", "the offer", "the big domino", "method to results name",
  "guarantee & risk reversal", "selling propositions", "offer enhancements",
  "service tiers", "results we're building", "why this works", "marketing summary",
  "next steps", "target market", "offer scorecard",
]);

function promoteTechifyPlainHeadings(text: string): string {
  return text.split("\n").map((line) => {
    const trimmed = line.trim();
    return !trimmed.startsWith("#") && TECHIFY_PLAIN_HEADINGS.has(trimmed.toLowerCase())
      ? `## ${trimmed}`
      : line;
  }).join("\n");
}

function formatFor(extension: string): ImportedDocumentFormat {
  if (extension === ".docx") return "docx";
  if (extension === ".pdf") return "pdf";
  if (extension === ".html" || extension === ".htm") return "html";
  if (extension === ".txt") return "txt";
  if (extension === ".md") return "md";
  if (extension === ".json") return "json";
  if (extension === ".doc") throw new DocumentImportError("Older .doc files are not supported safely. Save it as .docx or PDF, or answer the questions instead.");
  throw new DocumentImportError("Use an .html, .docx, text-based .pdf, .txt, .md, or .json document.");
}

export async function importQuestionnaireDocument(options: {
  filePath: string;
  importedAt?: Date;
  fileSystem?: DocumentImportFileSystem;
}): Promise<DocumentImportResult> {
  const fileSystem = options.fileSystem ?? defaultFileSystem;
  let resolvedPath: string;
  let file: { isFile(): boolean; size: number };
  try {
    resolvedPath = await fileSystem.realpath(options.filePath);
    file = await fileSystem.stat(resolvedPath);
  } catch {
    throw new DocumentImportError("That document could not be found or opened.");
  }
  if (!file.isFile()) throw new DocumentImportError("Choose a document file, not a folder.");
  if (file.size > MAX_DOCUMENT_BYTES) throw new DocumentImportError("That document is larger than the 10 MB setup limit.");
  const extension = extname(resolvedPath).toLowerCase();
  const format = formatFor(extension);
  const bytes = await fileSystem.readFile(resolvedPath);
  let extracted: string;
  try {
    extracted = format === "docx" ? await extractDocx(bytes)
      : format === "pdf" ? await extractPdf(bytes)
        : format === "html" ? extractHtml(bytes)
        : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof DocumentImportError) throw error;
    throw new DocumentImportError(format === "pdf"
      ? "No usable selectable text was found. Scanned PDFs need to be converted or entered through the questions."
      : "That document could not be read safely.");
  }
  extracted = cleanText(extracted);
  if (!extracted) throw new DocumentImportError("No usable text was found in that document.");
  if (extracted.length > MAX_EXTRACTED_CHARACTERS) throw new DocumentImportError("That document contains more text than the 1 MB setup limit.");
  try {
    // Screening only: DOCUMENT_SECRET_LABEL anchors on start-of-line, so a labelled secret written
    // as a markdown list item escapes it in both plain and bold form. Flatten emphasis and the
    // bullet before testing. This never feeds the parsers.
    const normalizedForScreening = extracted.split("\n")
      .map((line) => normalizeBoldLabelLine(line).replace(/^\s*[-*+][\t ]+/, ""))
      .join("\n");
    if (DOCUMENT_SECRET_LABEL.test(extracted) || DOCUMENT_SECRET_LABEL.test(normalizedForScreening)) {
      throw new Error("secret label");
    }
    assertNoQuestionnaireSecrets({ extractedText: extracted });
  } catch {
    throw new DocumentImportError("That document appears to contain a credential or secret. Remove it before importing.");
  }
  const importedAt = options.importedAt ?? new Date();
  const documentId = randomUUID();
  const document: ImportedDocumentContext = {
    document_id: documentId,
    file_name: basename(resolvedPath),
    format,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    imported_at: importedAt.toISOString(),
    extracted_text: extracted,
  };
  let candidates: ImportedFieldCandidate[];
  let techifyWarnings: string[] = [];
  if (format === "json") {
    candidates = importedJsonCandidates(extracted);
  } else {
    const techify = readTechifyOfferDocument(promoteTechifyPlainHeadings(extracted));
    if (techify.matched) {
      // A recognised export is read only by its own scoped parser, even when that yields nothing.
      // Falling back here would let the generic flat-label reader mine ambiguous labels.
      candidates = techify.candidates;
      techifyWarnings = techify.warnings;
    } else {
      candidates = candidatesFromLabels(labeledValues(extracted));
    }
  }
  return {
    document,
    candidates,
    warnings: techifyWarnings.length > 0 ? techifyWarnings
      : candidates.length === 0 ? [NO_SETUP_FACTS_WARNING]
        : [],
  };
}

export function documentCandidateResolutions(
  document: ImportedDocumentContext,
  candidates: ImportedFieldCandidate[],
): ClientFieldResolution[] {
  return candidates.map((entry) => ({
    field_id: entry.fieldId,
    status: entry.status,
    source: "document",
    source_ref: document.document_id,
  }));
}
