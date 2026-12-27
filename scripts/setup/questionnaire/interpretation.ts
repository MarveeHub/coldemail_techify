import { assertNoQuestionnaireSecrets, QuestionnaireValidationError } from "./schema.ts";
import type { BoundaryStyle, ClientFieldResolution, QuestionnaireAnswers } from "./types.ts";

export type InterpretedFactStatus = "confirmed" | "missing" | "ambiguous" | "no_preference" | "not_relevant";

export type InterpretedFact = {
  label: string;
  status: InterpretedFactStatus;
  displayValue?: string;
};

export type NaturalLanguageInterpretation = {
  rawAnswer: string;
  values: Partial<QuestionnaireAnswers>;
  facts: InterpretedFact[];
  needsFollowUp: string[];
};

export type ClientMessageIntent = "answer" | "help" | "pause" | "resume" | "uncertain";

export const SETUP_REASSURANCE = [
  "Let's set up your outreach.",
  "",
  "You don't need to know any technical terms or use perfect wording. Just explain it naturally. Short answers are fine.",
  "",
  "We'll organize what we can, ask if anything important is unclear, and show you what we understood before it is saved.",
  "",
  "Nothing will be bought, connected, uploaded, activated, or sent during these questions.",
].join("\n");

export const NATURAL_LANGUAGE_INTERPRETATION_CONTRACT = {
  requiresAiCredential: false,
  retainsRawAnswers: true,
  inventsMissingFacts: false,
  confirmsBeforeTruth: true,
  acceptedExplicitAbsenceAnswers: ["no preference", "none", "not relevant"],
} as const;

const APPROXIMATE = /\b(?:about|around|approx(?:imately)?|roughly|usually|probably|estimated?|i\s+(?:assume|guess|think))\b/i;
const NO_PREFERENCE = /(?:^|\b)(?:no preference|does(?:n't| not) matter|not relevant|none)\s*[.!]?\s*$/i;
const US = /\b(?:US|U\.S\.|USA|United States|United States of America)\b/i;
const CANADA = /\bCanada\b/i;
const UK = /\b(?:UK|U\.K\.|United Kingdom)\b/i;
const DACH = /\bDACH\b/i;

function cleanRaw(rawAnswer: string): string {
  const raw = rawAnswer.trim();
  if (!raw) throw new QuestionnaireValidationError("Please enter an answer before continuing.");
  assertNoQuestionnaireSecrets({ rawAnswer: raw });
  return raw;
}

function integer(value: string): number {
  return Number(value.replaceAll(",", ""));
}

function money(value: string, suffix: string | undefined): number {
  const amount = Number(value.replaceAll(",", ""));
  if (suffix?.toLowerCase() === "k") return amount * 1_000;
  if (suffix?.toLowerCase() === "m") return amount * 1_000_000;
  if (suffix?.toLowerCase() === "b") return amount * 1_000_000_000;
  return amount;
}

function removeNumericGroupingSpaces(value: string): string {
  let normalized = value.replace(/\u00a0/g, " ");
  for (;;) {
    const next = normalized.replace(/(\d)[ ](?=\d{3}(?:\D|$))/g, "$1");
    if (next === normalized) return normalized;
    normalized = next;
  }
}

function expandedMoney(value: string, suffix: string | undefined): number {
  return money(value, suffix);
}

const PAUSE_MESSAGES = new Set([
  "pause",
  "pause setup",
  "pause for now",
  "save this and continue later",
  "i want to stop for now",
  "let's continue later",
  "lets continue later",
]);

const RESUME_MESSAGES = new Set(["continue my setup", "resume setup", "resume my setup"]);
const HELP_MESSAGES = [
  /^(?:what do you mean|what does that mean)(?:\s+.+)?\??$/i,
  /^(?:can you|could you|please) explain(?:\s+.+)?\??$/i,
  /^(?:can you|could you) give me (?:an example|examples)\??$/i,
  /^(?:i do not|i don't|i dont) understand(?: this| the question)?[.!?]?$/i,
  /^help me (?:understand|figure this out)[.!?]?$/i,
];

/**
 * A deliberately small fail-safe. The coding assistant handles conversation;
 * this only prevents obvious help/control phrases from becoming campaign data.
 */
export function classifyObviousClientMessage(
  rawAnswer: string,
  promptId?: string,
): ClientMessageIntent {
  const normalized = rawAnswer.trim().replace(/[\t ]+/g, " ").toLowerCase().replace(/[.!]+$/g, "");
  if (PAUSE_MESSAGES.has(normalized)) return "pause";
  if (RESUME_MESSAGES.has(normalized)) return "resume";
  if (HELP_MESSAGES.some((pattern) => pattern.test(rawAnswer.trim()))) return "help";
  if (/^(?:i(?:'m| am) not sure|not sure|unsure)$/i.test(normalized)
    && promptId !== "existing_infrastructure") return "uncertain";
  return "answer";
}

function regions(raw: string): string[] {
  const found: string[] = [];
  if (US.test(raw)) found.push("United States");
  if (CANADA.test(raw)) found.push("Canada");
  if (UK.test(raw)) found.push("United Kingdom");
  if (DACH.test(raw)) found.push("DACH");
  return found;
}

/**
 * Resolves a plain region list with no inference. `fullyResolved` is true only when the whole
 * source value is accounted for by recognised region names plus connector words, so a caller can
 * refuse to confirm a partially understood value such as
 * "United States and English-speaking markets" instead of silently narrowing it.
 *
 * Total by design: it never calls cleanRaw, so an empty value returns an unresolved result rather
 * than throwing into a caller that has no validation-error path.
 */
export function resolveTargetRegions(raw: string): { regions: string[]; fullyResolved: boolean } {
  const source = raw.trim();
  const found = regions(source);
  let residual = source;
  for (const pattern of [US, CANADA, UK, DACH]) {
    const everyOccurrence = new RegExp(pattern.source, "gi");
    residual = residual.replace(everyOccurrence, " ");
  }
  residual = residual
    // US matches "United States" before "United States of America" (ordered alternation), so the
    // longer form leaves this tail behind. Nothing else in a region list reads as "of America".
    .replace(/\bof America\b/gi, " ")
    .replace(/\b(?:and|or|plus)\b/gi, " ")
    .replace(/[,;&+/.\-\u2013\u2014]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { regions: found, fullyResolved: found.length > 0 && residual === "" };
}

/** The shape of an employee-size phrase, e.g. "50-500 employees" or "20 to 200 staff". */
const EMPLOYEE_RANGE_PHRASE_SOURCE =
  String.raw`(\d[\d,]*)\s*(?:-|–|—|to)\s*(\d[\d,]*)\s*(?:employees|staff|people)`;
const EMPLOYEE_RANGE_PHRASE = new RegExp(String.raw`\b${EMPLOYEE_RANGE_PHRASE_SOURCE}\b`, "i");
/** Same phrase, for removing every occurrence from surrounding prose. */
const EVERY_EMPLOYEE_RANGE_PHRASE = new RegExp(
  String.raw`\b(?:(?:about|around|approximately|roughly|usually)\s+)?${EMPLOYEE_RANGE_PHRASE_SOURCE}\b`,
  "gi",
);

function companyType(raw: string): string | undefined {
  const withoutRegion = raw
    .replace(US, "")
    .replace(CANADA, "")
    .replace(UK, "")
    .replace(DACH, "")
    .replace(/[\t ]+/g, " ")
    .trim();
  const beforeSize = withoutRegion.split(/\s+(?:with|of)\s+(?:(?:about|around|approximately|roughly|usually)\s+)?\d/i)[0]
    // A size the interpreter already read as the employee range is not also a company type. The
    // split above only catches "<type> with <n>"; a comma-separated "<type>, 50-500 employees"
    // reached here intact and was saved as part of the company name.
    ?.replace(EVERY_EMPLOYEE_RANGE_PHRASE, " ")
    // Removing a region or a size leaves its punctuation and joining word behind.
    .replace(/\s*,\s*(?=,)/g, "")
    .replace(/^[,;:\-\s]+|[,;:\-\s]+$/g, "")
    .replace(/^(?:and|or|plus)\b\s*[,;:\-]?\s*/i, "")
    .replace(/\s*[,;:\-]?\s*\b(?:and|or|plus)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!beforeSize || beforeSize.split(/\s+/).length > 12 || /^(?:companies|businesses|firms)$/i.test(beforeSize)) return undefined;
  return beforeSize;
}

function explicitPracticeTypes(raw: string): string[] {
  const reception = raw.match(/\b(?:between\s+)?(\d+)\s*(?:-|–|—|to)\s*(\d+)\s+rotating\s+reception\s+staff\b/i);
  const qualifier = reception ? ` with ${integer(reception[1])}-${integer(reception[2])} rotating reception staff` : "";
  const types: string[] = [];
  if (/\b(?:doctors?|medical\s+practices?)\b/i.test(raw)) types.push(`Medical practices${qualifier}`);
  if (/\b(?:dentists?|dental\s+practices?)\b/i.test(raw)) types.push(`Dental practices${qualifier}`);
  return types;
}

function employeeRange(raw: string): { minimum: number; maximum: number } | null {
  const direct = raw.match(EMPLOYEE_RANGE_PHRASE);
  if (direct) return { minimum: integer(direct[1]), maximum: integer(direct[2]) };
  const maxThenMin = raw.match(/\btotal\s+(?:staff|employees|people)\b[\s\S]{0,100}?\bmax(?:imum)?\s*(\d[\d,]*)[\s\S]{0,60}?\bmin(?:imum)?\s*(\d[\d,]*)/i);
  if (maxThenMin) return { minimum: integer(maxThenMin[2]), maximum: integer(maxThenMin[1]) };
  const minThenMax = raw.match(/\btotal\s+(?:staff|employees|people)\b[\s\S]{0,100}?\bmin(?:imum)?\s*(\d[\d,]*)[\s\S]{0,60}?\bmax(?:imum)?\s*(\d[\d,]*)/i);
  if (minThenMax) return { minimum: integer(minThenMax[1]), maximum: integer(minThenMax[2]) };
  return null;
}

export function interpretTargetCompanyText(rawAnswer: string): NaturalLanguageInterpretation {
  const raw = cleanRaw(rawAnswer);
  const foundRegions = regions(raw);
  const practiceTypes = explicitPracticeTypes(raw);
  const fallbackType = practiceTypes.length === 0 ? companyType(raw) : undefined;
  const companyTypes = practiceTypes.length > 0 ? practiceTypes : fallbackType ? [fallbackType] : [];
  const employee = employeeRange(raw);
  const values: Partial<QuestionnaireAnswers> = {};
  if (foundRegions.length > 0) values.targetRegions = foundRegions;
  if (companyTypes.length > 0) values.targetCompanyTypes = companyTypes;
  if (employee) {
    values.employeePreference = "range";
    values.employeeMinimum = employee.minimum;
    values.employeeMaximum = employee.maximum;
    if (APPROXIMATE.test(raw)) values.employeeBoundary = "approximate";
  }
  const facts: InterpretedFact[] = [
    { label: "Location", status: foundRegions.length ? "confirmed" : "missing", displayValue: foundRegions.join(", ") || undefined },
    { label: "Company type", status: companyTypes.length ? "confirmed" : "ambiguous", displayValue: companyTypes.join(", ") || undefined },
    { label: "Employee range", status: employee ? "confirmed" : "missing", displayValue: employee ? `${employee.minimum}-${employee.maximum}` : undefined },
  ];
  if (employee && values.employeeBoundary === undefined) {
    facts.push({ label: "How closely to follow the employee range", status: "missing" });
  }
  return {
    rawAnswer: raw,
    values,
    facts,
    needsFollowUp: facts.filter((fact) => fact.status === "missing" || fact.status === "ambiguous").map((fact) => fact.label),
  };
}

export function interpretEmployeePreferenceText(rawAnswer: string): NaturalLanguageInterpretation {
  const raw = cleanRaw(rawAnswer);
  if (NO_PREFERENCE.test(raw)) {
    return {
      rawAnswer: raw,
      values: { employeePreference: "no_preference" },
      facts: [{ label: "Employee size", status: "no_preference", displayValue: "No preference" }],
      needsFollowUp: [],
    };
  }
  const range = raw.match(/\b(\d[\d,]*)\s*(?:-|–|—|to)\s*(\d[\d,]*)\s*(?:employees|staff|people)?\b/i);
  if (!range) return { rawAnswer: raw, values: {}, facts: [{ label: "Employee size", status: "ambiguous" }], needsFollowUp: ["Employee size"] };
  const boundary: BoundaryStyle | undefined = APPROXIMATE.test(raw) ? "approximate" : /\b(?:strict|hard)\b/i.test(raw) ? "hard" : undefined;
  return {
    rawAnswer: raw,
    values: {
      employeePreference: "range",
      employeeMinimum: integer(range[1]),
      employeeMaximum: integer(range[2]),
      employeeBoundary: boundary,
    },
    facts: [
      { label: "Employee range", status: "confirmed", displayValue: `${integer(range[1])}-${integer(range[2])}` },
      { label: "How closely to follow it", status: boundary ? "confirmed" : "missing", displayValue: boundary },
    ],
    needsFollowUp: boundary ? [] : ["How closely to follow the employee range"],
  };
}

export function interpretRevenuePreferenceText(rawAnswer: string): NaturalLanguageInterpretation {
  const raw = cleanRaw(rawAnswer);
  if (NO_PREFERENCE.test(raw)) {
    return {
      rawAnswer: raw,
      values: { revenueRelevant: false },
      facts: [{ label: "Revenue", status: "no_preference", displayValue: "No preference" }],
      needsFollowUp: [],
    };
  }
  const numeric = removeNumericGroupingSpaces(raw);
  const range = numeric.match(/\$?\s*([\d,.]+)\s*([kmb])?\s*(?:-|–|—|to)\s*\$?\s*([\d,.]+)\s*([kmb])?/i);
  const under = numeric.match(/\b(?:under|below|up to|less than)\s*\$?\s*([\d,.]+)\s*([kmb])?/i);
  // An open-ended floor ("over $500K", ">500K", "$500K+") is a minimum with no maximum.
  const over = range || under ? null
    : numeric.match(/(?:\b(?:over|above|more than|greater than|at least|minimum(?: of)?)|>=?)\s*\$?\s*([\d,.]+)\s*([kmb])?/i)
      ?? numeric.match(/\$?\s*([\d,.]+)\s*([kmb])?\s*\+/i);
  if (over) {
    const boundary: BoundaryStyle = /\b(?:strict|hard)\b/i.test(raw) ? "hard" : "approximate";
    const minimum = expandedMoney(over[1], over[2]);
    if (!over[2] && minimum < 1_000) {
      return { rawAnswer: raw, values: {}, facts: [{ label: "Yearly revenue", status: "ambiguous" }], needsFollowUp: ["Yearly revenue"] };
    }
    return {
      rawAnswer: raw,
      values: { revenueRelevant: true, revenueMinimumUsd: minimum, revenueBoundary: boundary },
      facts: [
        { label: "Yearly revenue", status: "confirmed", displayValue: `${minimum} or more` },
        { label: "How closely to follow it", status: "confirmed", displayValue: boundary },
      ],
      needsFollowUp: [],
    };
  }
  if (!range && !under) return { rawAnswer: raw, values: {}, facts: [{ label: "Yearly revenue", status: "ambiguous" }], needsFollowUp: ["Yearly revenue"] };
  const boundary: BoundaryStyle = /\b(?:strict|hard)\b/i.test(raw) ? "hard" : "approximate";
  let leftSuffix = range?.[2];
  let rightSuffix = range?.[4];
  if (range && !leftSuffix && rightSuffix) leftSuffix = rightSuffix;
  if (range && leftSuffix && !rightSuffix) rightSuffix = leftSuffix;
  const minimum = range ? expandedMoney(range[1], leftSuffix) : undefined;
  const maximum = range ? expandedMoney(range[3], rightSuffix) : expandedMoney(under![1], under![2]);
  if (range && !leftSuffix && !rightSuffix && minimum! < 1_000 && maximum < 1_000) {
    return { rawAnswer: raw, values: {}, facts: [{ label: "Yearly revenue", status: "ambiguous" }], needsFollowUp: ["Yearly revenue"] };
  }
  return {
    rawAnswer: raw,
    values: { revenueRelevant: true, revenueMinimumUsd: minimum, revenueMaximumUsd: maximum, revenueBoundary: boundary },
    facts: [
      { label: "Yearly revenue", status: "confirmed", displayValue: minimum === undefined ? `Up to ${maximum}` : `${minimum}-${maximum}` },
      { label: "How closely to follow it", status: "confirmed", displayValue: boundary },
    ],
    needsFollowUp: [],
  };
}

const REQUIRED_VALUE_LABELS: Array<[keyof QuestionnaireAnswers, string]> = [
  ["publicBrandName", "public brand name"], ["website", "public website"],
  ["senderFullName", "sender name"], ["senderRole", "sender job title"],
  ["offerDescription", "offer"], ["primaryOutcome", "customer outcome"], ["desiredCta", "next step"],
  ["targetRegions", "target location"], ["targetCompanyTypes", "target company type"],
  ["employeePreference", "employee-size preference"], ["revenueRelevant", "revenue preference"],
  ["buyerRoleCategories", "buyer job titles"], ["multipleContactsPerCompany", "contacts-per-company choice"],
  ["companyExclusions", "company exclusions or an explicit none"],
  ["qualificationConditions", "other must-have rules or an explicit none"],
  ["approvedClaims", "approved proof or an explicit none"],
  ["pendingClaims", "proof that is not ready or an explicit none"],
  ["prohibitedClaims", "claims never to use or an explicit none"],
  ["personalizationMode", "email-tailoring choice"], ["campaignName", "campaign name"],
  ["campaignSlug", "campaign folder name"], ["sequenceSteps", "email sequence"],
  ["timezone", "time zone"], ["sendingWeekdays", "sending days"],
  ["sendingWindowStart", "daily start time"], ["sendingWindowEnd", "daily end time"],
  ["expectedMonthlyVolume", "monthly outreach volume"],
  ["existingInfrastructureStatus", "whether a dedicated outreach setup already exists"],
];

export function missingRequiredClientInformation(
  answers: Partial<QuestionnaireAnswers>,
  resolutions: ClientFieldResolution[] = [],
): string[] {
  const resolutionByField = new Map(resolutions.map((entry) => [entry.field_id, entry.status]));
  const missing = REQUIRED_VALUE_LABELS.filter(([id]) => {
    const value = answers[id];
    if (value === undefined || value === null || value === "") return true;
    if (Array.isArray(value) && value.length === 0) {
      return !["explicitly_none", "no_preference", "not_relevant"].includes(resolutionByField.get(id) ?? "");
    }
    return ["missing", "ambiguous"].includes(resolutionByField.get(id) ?? "");
  }).map(([, label]) => label);
  if (answers.employeePreference === "range") {
    if (answers.employeeMinimum === undefined && answers.employeeMaximum === undefined) missing.push("employee range");
    if (answers.employeeBoundary === undefined) missing.push("whether the employee range is rough or strict");
  }
  if (answers.revenueRelevant === true) {
    if (answers.revenueMinimumUsd === undefined && answers.revenueMaximumUsd === undefined) missing.push("revenue range");
    if (answers.revenueBoundary === undefined) missing.push("whether the revenue range is rough or strict");
  }
  if (answers.personalizationMode !== undefined && answers.personalizationMode !== "disabled"
    && !answers.personalizationFallback?.trim()) missing.push("general fallback message");
  if (answers.existingInfrastructureStatus === "available"
    && (answers.existingSendingDomains?.length ?? 0) === 0
    && answers.existingMailboxCount === undefined) {
    missing.push("a known outreach domain or number of sending addresses");
  }
  return [...new Set(missing)];
}
