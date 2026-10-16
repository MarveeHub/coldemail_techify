/**
 * Reads a Techify Offer Creator Markdown export into setup field candidates.
 *
 * Why this is a separate parser from the generic labelled-brief reader in `document-import.ts`:
 * the export's labels are globally ambiguous. `Name:` appears under `## Company`, under each
 * `## Service Tiers` tier, and under `## Method to results name`; `Summary:` appears five times
 * inside the internal `## Offer Scorecard` QA section before the one real offer summary. A flat
 * label lookup therefore cannot be made safe at any confidence level, so every read here is scoped
 * to an exact heading path and refuses to answer when more than one line matches.
 *
 * Scope notes:
 * - Markdown is read directly. The document importer preserves HTML headings and promotes exact
 *   Techify section names found as plain selectable PDF text before calling this parser.
 * - Only `**Label:**` / `**Label**:` emphasis is normalised, not `__Label:__`.
 * - `## Offer Scorecard` holds internal scoring, audit findings and coaching. It is never read as a
 *   setup fact. It is still retained verbatim in the saved document text as background context, so
 *   anything reading `client_context.documents` must treat it as commentary, not truth.
 */
import { QUESTIONNAIRE_QUESTIONS } from "./questions.ts";
import { QuestionnaireValidationError, validateQuestionAnswer } from "./schema.ts";
import {
  interpretEmployeePreferenceText,
  interpretRevenuePreferenceText,
  resolveTargetRegions,
} from "./interpretation.ts";
import type { ClientFieldResolutionStatus, QuestionnaireAnswers } from "./types.ts";

const QUESTION_BY_ID = new Map(QUESTIONNAIRE_QUESTIONS.map((question) => [question.id, question]));

export type TechifyOfferCandidate = {
  fieldId: keyof QuestionnaireAnswers;
  value?: QuestionnaireAnswers[keyof QuestionnaireAnswers];
  status: ClientFieldResolutionStatus;
  raw: string;
};

/**
 * Detection status is part of the result so that "not a Techify export" and "a Techify export we
 * could not read" stay distinguishable. The second must never silently present as an ordinary
 * brief.
 */
export type TechifyOfferReadResult =
  | { matched: false }
  | { matched: true; candidates: TechifyOfferCandidate[]; warnings: string[] };

export const TECHIFY_UNREADABLE_WARNING =
  "This looks like a Techify Offer Creator export, but no company or offer details could be read "
  + "from it. The document is saved as context, and the questions will collect what is needed.";

const REQUIRED_SECTIONS = ["company", "the offer"] as const;

/** Heading names the generator emits verbatim. Three co-occurring is a template fingerprint. */
const SIGNATURE_SECTIONS = [
  "the big domino", "method to results name", "guarantee & risk reversal",
  "selling propositions", "offer enhancements", "service tiers",
  "results we're building", "why this works", "marketing summary", "next steps",
] as const;

const BOLD_RECORD = /^[\t ]*[-*+][\t ]+\*\*[^*\n]{1,80}\*\*:?[\t ]*\S/gm;
const PLAIN_RECORD = /^[\t ]*(?:[-*+][\t ]+)?[^:#*\n]{2,60}:[\t ]*\S/gm;
const MINIMUM_LABEL_RECORDS = 8;
const MINIMUM_SIGNATURE_SECTIONS = 3;

const HEADING = /^(#{1,6})[\t ]+(.+?)[\t ]*$/;
const LABEL_LINE = /^(?:[-*+][\t ]+)?([^:#*]{2,60}?)[\t ]*:[\t ]*(.+)$/;
const BOLD_LABEL_LINE = /^(\s*(?:[-*+]\s+)?)\*\*([^*\n]{1,80})\*\*(:?)[\t ]*(.*)$/;
const FENCED_BLOCK = /```[\s\S]*?```/g;

/** Sections read as internal commentary rather than client facts. */
const EXCLUDED_SECTIONS = new Set(["offer scorecard"]);

/** Mirrors document-import's example filter so a template block is never read as truth. */
const IGNORED_LABEL = /\b(?:example|sample|template|placeholder)\b/i;

function normalizeHeading(value: string): string {
  return value.trim().toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ");
}

/**
 * Rewrites `- **Label:** value` and `- **Label**: value` to `- Label: value`, and nothing else.
 * A colon must already be present, inside the emphasis or immediately after it — without that
 * guard `- **Heads up** read this` would be rewritten into an invented label and value.
 */
export function normalizeBoldLabelLine(line: string): string {
  const match = BOLD_LABEL_LINE.exec(line);
  if (!match) return line;
  const [, bullet, bold, colonAfter, rest] = match;
  if (!/:[\t ]*$/.test(bold) && colonAfter !== ":") return line;
  const label = bold.replace(/:[\t ]*$/, "").trim();
  if (!label) return line;
  return `${bullet}${label}: ${rest.trim()}`;
}

export function isTechifyOfferDocument(text: string): boolean {
  const headings = new Set<string>();
  for (const line of text.split("\n")) {
    const match = HEADING.exec(line);
    if (match && match[1].length === 2) headings.add(normalizeHeading(match[2]));
  }
  if (!REQUIRED_SECTIONS.every((name) => headings.has(name))) return false;
  const signatures = SIGNATURE_SECTIONS.filter((name) => headings.has(name)).length;
  if (signatures < MINIMUM_SIGNATURE_SECTIONS) return false;
  return Math.max(text.match(BOLD_RECORD)?.length ?? 0, text.match(PLAIN_RECORD)?.length ?? 0)
    >= MINIMUM_LABEL_RECORDS;
}

type Entry = {
  h2: string;
  h4?: string;
  h5?: string;
  label: string;
  value: string;
};

/**
 * One forward walk. A heading at level n clears every deeper level, and an excluded or
 * example-labelled heading skips its whole subtree rather than only the lines until the next
 * heading of any level — level-aware skipping is required here, because dropping only to the next
 * heading would re-parent a section's deeper children onto the previous section.
 */
function readEntries(text: string): Entry[] {
  const entries: Entry[] = [];
  const path = new Map<number, string>();
  let skipDepth: number | undefined;
  for (const rawLine of text.replace(FENCED_BLOCK, "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1].length;
      if (skipDepth !== undefined && level > skipDepth) continue;
      skipDepth = undefined;
      const name = normalizeHeading(heading[2]);
      for (const key of [...path.keys()]) if (key >= level) path.delete(key);
      path.set(level, name);
      if ((level === 2 && EXCLUDED_SECTIONS.has(name)) || IGNORED_LABEL.test(name)) skipDepth = level;
      continue;
    }
    if (skipDepth !== undefined) continue;
    const h2 = path.get(2);
    if (h2 === undefined) continue;
    const labelled = LABEL_LINE.exec(normalizeBoldLabelLine(line));
    if (!labelled) continue;
    const label = labelled[1].trim().toLowerCase();
    if (!label || IGNORED_LABEL.test(label)) continue;
    entries.push({
      h2,
      ...(path.get(4) !== undefined ? { h4: path.get(4) } : {}),
      ...(path.get(5) !== undefined ? { h5: path.get(5) } : {}),
      label,
      value: labelled[2].trim().replace(/[\t ]+/g, " "),
    });
  }
  return entries;
}

/** Returns the single matching value, or undefined when zero or several lines match. */
function exactlyOne(entries: Entry[], predicate: (entry: Entry) => boolean): string | undefined {
  const found = entries.filter(predicate);
  return found.length === 1 ? found[0].value : undefined;
}

function primaryCallToAction(entries: Entry[]): string | undefined {
  const levels = entries.filter((entry) => ["next steps", "call to action"].includes(entry.h2)
    && entry.h5 !== undefined);
  const primary = [...new Set(levels
    .filter((entry) => entry.label === "level" && entry.value.trim().toLowerCase() === "primary")
    .map((entry) => entry.h5!))];
  if (primary.length !== 1) return undefined;
  return exactlyOne(levels, (entry) => entry.h5 === primary[0] && entry.label === "headline");
}

function splitHumanList(value: string, sharedSuffix?: string): string[] {
  const items = value.split(/,|\band\b/i).map((entry) => entry.trim()).filter(Boolean);
  if (!sharedSuffix || !items.some((entry) => entry.toLowerCase().endsWith(sharedSuffix))) return items;
  return items.map((entry) => entry.toLowerCase().endsWith(sharedSuffix) ? entry : `${entry} ${sharedSuffix}`);
}

function sectionBullets(text: string, section: string, subsection: string): string[] {
  const bullets: string[] = [];
  let h2 = "";
  let h4 = "";
  for (const rawLine of text.replace(FENCED_BLOCK, "").split("\n")) {
    const line = rawLine.trim();
    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1].length;
      const name = normalizeHeading(heading[2]);
      if (level === 2) { h2 = name; h4 = ""; }
      else if (level === 4) h4 = name;
      continue;
    }
    if (h2 !== section || h4 !== subsection || !/^[-*+]\s+/.test(line)) continue;
    const value = line.replace(/^[-*+]\s+/, "").trim();
    if (value && !LABEL_LINE.test(normalizeBoldLabelLine(line))) bullets.push(value);
  }
  return bullets;
}

function demographic(entries: Entry[], subsection: string): string | undefined {
  return exactlyOne(entries, (entry) => entry.h2 === "target market"
    && entry.h4 === "demographics" && entry.h5 === subsection && entry.label === "value");
}

export function readTechifyOfferDocument(text: string): TechifyOfferReadResult {
  if (!isTechifyOfferDocument(text)) return { matched: false };
  const entries = readEntries(text);
  const candidates: TechifyOfferCandidate[] = [];
  const warnings: string[] = [];

  /** A confirmed value that fails its own field validation fails closed: no candidate at all. */
  const confirm = (fieldId: keyof QuestionnaireAnswers, value: unknown, raw: string): void => {
    const question = QUESTION_BY_ID.get(fieldId);
    if (!question) return;
    try {
      validateQuestionAnswer(fieldId, value, question.optional);
    } catch (error) {
      if (!(error instanceof QuestionnaireValidationError)) throw error;
      warnings.push(`The ${fieldId} value in that document could not be used, so the questions will ask for it.`);
      return;
    }
    candidates.push({
      fieldId,
      value: value as QuestionnaireAnswers[keyof QuestionnaireAnswers],
      status: "confirmed",
      raw,
    });
  };

  const brand = exactlyOne(entries, (entry) =>
    entry.h2 === "company" && entry.h5 === undefined && entry.label === "name");
  if (brand !== undefined) confirm("publicBrandName", brand, brand);

  const summary = exactlyOne(entries, (entry) => entry.h2 === "the offer" && entry.label === "summary");
  if (summary !== undefined) confirm("offerDescription", summary, summary);

  const cta = primaryCallToAction(entries);
  if (cta !== undefined) confirm("desiredCta", cta, cta);

  const preparedFor = exactlyOne(entries, (entry) =>
    entry.h2 === "company" && entry.h5 === undefined && entry.label === "prepared for");
  if (preparedFor !== undefined) confirm("senderFullName", preparedFor, preparedFor);

  const corePromise = exactlyOne(entries, (entry) =>
    entry.h2 === "the offer" && entry.label === "core promise");
  if (corePromise !== undefined) confirm("primaryOutcome", corePromise, corePromise);

  const industries = demographic(entries, "business type") ?? demographic(entries, "core industries");
  if (industries !== undefined) {
    confirm("targetCompanyTypes", splitHumanList(industries, "agencies"), industries);
  }

  const geography = demographic(entries, "geography");
  if (geography !== undefined) {
    const resolved = resolveTargetRegions(geography);
    if (resolved.fullyResolved) confirm("targetRegions", resolved.regions, geography);
    else warnings.push("The document's geography was not specific enough to use, so setup will ask for it.");
  }

  const teamProfile = demographic(entries, "team profile");
  if (teamProfile !== undefined) {
    const interpreted = interpretEmployeePreferenceText(teamProfile);
    for (const [fieldId, value] of Object.entries(interpreted.values)) {
      if (value === undefined) continue;
      confirm(fieldId as keyof QuestionnaireAnswers, value, teamProfile);
    }
    if (interpreted.values.employeePreference === "range" && interpreted.values.employeeBoundary === undefined) {
      confirm("employeeBoundary", "approximate", teamProfile);
    }
  }

  const monthlyRevenue = demographic(entries, "monthly revenue");
  if (monthlyRevenue !== undefined) {
    const annual = monthlyRevenue.match(/\(([^)]*annual[^)]*)\)/i)?.[1] ?? monthlyRevenue;
    const interpreted = interpretRevenuePreferenceText(annual);
    for (const [fieldId, value] of Object.entries(interpreted.values)) {
      if (value === undefined) continue;
      confirm(fieldId as keyof QuestionnaireAnswers, value, monthlyRevenue);
    }
    if (interpreted.values.revenueRelevant === true && interpreted.values.revenueBoundary === undefined) {
      confirm("revenueBoundary", "approximate", monthlyRevenue);
    }
  }

  const decisionMaker = demographic(entries, "decision maker");
  if (decisionMaker !== undefined) {
    confirm("buyerRoleCategories", splitHumanList(decisionMaker), decisionMaker);
  }

  const proof = sectionBullets(text, "target market", "supporting evidence");
  if (proof.length > 0) confirm("approvedClaims", proof.map((claim) => ({ claim })), proof.join("\n"));

  if (candidates.length === 0) warnings.push(TECHIFY_UNREADABLE_WARNING);
  return { matched: true, candidates, warnings };
}
