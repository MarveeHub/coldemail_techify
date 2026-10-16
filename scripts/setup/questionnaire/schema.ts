import type {
  BoundaryStyle,
  CampaignIntake,
  ClientFieldResolution,
  ClientRawAnswer,
  ClaimInput,
  ImportedDocumentContext,
  PersonalizationMode,
  PriorContactPolicy,
  QualificationConditionInput,
  QuestionnaireAnswers,
  SequenceStepInput,
  UnknownEvidencePolicy,
} from "./types.ts";

export class QuestionnaireValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuestionnaireValidationError";
  }
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const WEEKDAY_VALUES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
const WEEKDAYS = new Set<string>(WEEKDAY_VALUES);

export const QUESTIONNAIRE_ALLOWED_VALUES = {
  employeePreference: ["range", "no_preference"],
  employeeBoundary: ["hard", "approximate"],
  revenueRelevant: [true, false],
  revenueBoundary: ["hard", "approximate"],
  multipleContactsPerCompany: [true, false],
  priorContactPolicy: ["suppress", "hold_for_review", "allow_if_not_suppressed"],
  personalizationMode: ["disabled", "category_level", "prospect_specific"],
  prospectSpecificProvenanceAccepted: [true, false],
  sendingWeekdays: WEEKDAY_VALUES,
  abTesting: [true, false],
  existingInfrastructureStatus: ["none", "available", "not_confirmed"],
} as const satisfies Partial<Record<keyof QuestionnaireAnswers, readonly (string | boolean)[]>>;
const SECRET_VALUE_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bii_live_[A-Za-z0-9_-]{8,}\b/,
  /\bapify_api_[A-Za-z0-9_-]{8,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._|-]{16,}\b/i,
  /\b(?:dev|prod):[a-z0-9-]+\|[A-Za-z0-9._-]{8,}\b/i,
];
const SECRET_KEY_PATTERN = /(?:api.?key|authorization|credential|password|private.?key|secret|token)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertNoQuestionnaireSecrets(value: unknown, path = "questionnaire"): void {
  if (typeof value === "string") {
    if (SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))) {
      throw new QuestionnaireValidationError("A credential-like value was detected. Remove secrets before saving the questionnaire.");
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoQuestionnaireSecrets(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      throw new QuestionnaireValidationError("Questionnaire answers cannot contain credential fields.");
    }
    assertNoQuestionnaireSecrets(child, `${path}.${key}`);
  }
}

function text(value: unknown, label: string, maximum = 2_000): string {
  if (typeof value !== "string" || !value.trim()) throw new QuestionnaireValidationError(`${label} is required.`);
  const normalized = value.trim().replace(/[\t ]+/g, " ");
  if (normalized.length > maximum) throw new QuestionnaireValidationError(`${label} is too long.`);
  return normalized;
}

export function normalizeWebsite(value: string): string {
  const entered = value.trim();
  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(entered) ? entered : `https://${entered}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new QuestionnaireValidationError("Enter a website such as example.com.");
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || !parsed.hostname.includes(".")) {
    throw new QuestionnaireValidationError("Enter a website such as example.com.");
  }
  if (parsed.pathname === "/" && !parsed.search && !parsed.hash) return `${parsed.protocol}//${parsed.host}`;
  return parsed.toString();
}

function optionalText(value: unknown, label: string, maximum = 2_000): string | null {
  if (value === undefined || value === null || value === "") return null;
  return text(value, label, maximum);
}

function uniqueTexts(value: unknown, label: string, required: boolean): string[] {
  if (value === undefined || value === null) {
    if (required) throw new QuestionnaireValidationError(`${label} is required.`);
    return [];
  }
  if (!Array.isArray(value)) throw new QuestionnaireValidationError(`${label} must be a list.`);
  const normalized = value.map((item) => text(item, label, 300));
  const seen = new Set<string>();
  const unique = normalized.filter((item) => {
    const key = item.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (required && unique.length === 0) throw new QuestionnaireValidationError(`${label} requires at least one answer.`);
  return unique;
}

function optionalNumber(value: unknown, label: string, integer = false): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) {
    throw new QuestionnaireValidationError(`${label} must be a non-negative ${integer ? "whole number" : "number"}.`);
  }
  return value;
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new QuestionnaireValidationError(`${label} must be answered yes or no.`);
  return value;
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new QuestionnaireValidationError(`${label} has an unsupported answer.`);
  }
  return value as T;
}

function claims(value: unknown, label: string): Array<{ claim: string; source: string | null }> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new QuestionnaireValidationError(`${label} must be a list.`);
  return value.map((item) => {
    if (!isRecord(item)) throw new QuestionnaireValidationError(`${label} contains an invalid entry.`);
    return { claim: text(item.claim, `${label} claim`), source: optionalText(item.source, `${label} source`, 1_000) };
  });
}

function conditions(value: unknown): Array<{ condition: string; unknown_evidence_policy: UnknownEvidencePolicy }> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new QuestionnaireValidationError("Qualification conditions must be a list.");
  return value.map((item) => {
    if (!isRecord(item)) throw new QuestionnaireValidationError("A qualification condition is invalid.");
    return {
      condition: text(item.condition, "Qualification condition"),
      unknown_evidence_policy: enumValue(
        item.unknownEvidencePolicy,
        ["continue_provisionally", "hold", "reject"] as const,
        "Unknown-evidence choice",
      ),
    };
  });
}

function steps(value: unknown): CampaignIntake["outreach"]["sequence_steps"] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) {
    throw new QuestionnaireValidationError("The sequence must contain between 1 and 10 steps.");
  }
  return value.map((item, index) => {
    if (!isRecord(item)) throw new QuestionnaireValidationError(`Sequence step ${index + 1} is invalid.`);
    const delay = optionalNumber(item.delayDays, `Sequence step ${index + 1} delay`, true);
    if (delay === null) throw new QuestionnaireValidationError(`Sequence step ${index + 1} delay is required.`);
    if (index === 0 && delay !== 0) throw new QuestionnaireValidationError("The first sequence step must start on day 0.");
    return { position: index + 1, purpose: text(item.purpose, `Sequence step ${index + 1} purpose`, 300), delay_days: delay };
  });
}

function assertRange(minimum: number | null, maximum: number | null, label: string): void {
  if (minimum === null && maximum === null) throw new QuestionnaireValidationError(`${label} needs a minimum or maximum.`);
  if (minimum !== null && maximum !== null && minimum > maximum) {
    throw new QuestionnaireValidationError(`${label} minimum cannot exceed its maximum.`);
  }
}

export function slugifyCampaignName(name: string): string {
  const slug = name.normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  if (!slug || !SLUG.test(slug)) throw new QuestionnaireValidationError("The campaign name cannot produce a safe folder name.");
  return slug;
}

export function validateQuestionAnswer(id: keyof QuestionnaireAnswers, value: unknown, optional: boolean): void {
  assertNoQuestionnaireSecrets({ [id]: value });
  if ((value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) && !optional) {
    throw new QuestionnaireValidationError("This question needs an answer before continuing.");
  }
  if (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)) return;

  if ([
    "publicBrandName", "senderRole", "offerDescription", "primaryOutcome", "deliveryModel", "desiredCta",
    "personalizationFallback", "campaignName", "desiredLaunchWindow",
  ].includes(id)) {
    text(value, "This answer");
    return;
  }
  if (id === "website") {
    normalizeWebsite(text(value, "Website", 500));
    return;
  }
  if (id === "senderFullName") {
    if (text(value, "Sender full name", 200).split(/\s+/).length < 2) {
      throw new QuestionnaireValidationError("Sender full name needs a first and last name.");
    }
    return;
  }
  if ([
    "prohibitedExternalIdentities", "targetRegions", "targetCompanyTypes", "classificationCodes",
    "companyExclusions", "buyerRoleCategories", "acceptableTitleVariants", "excludedBuyerRoles",
    "contactExclusions", "prohibitedClaims",
  ].includes(id)) {
    uniqueTexts(value, "This answer", !optional);
    return;
  }
  if (id === "existingSendingDomains") {
    const domains = uniqueTexts(value, "Existing sending domains", false);
    if (domains.some((domain) => !DOMAIN.test(domain))) {
      throw new QuestionnaireValidationError("Existing sending domains contains an invalid domain.");
    }
    return;
  }
  if (["employeeMinimum", "employeeMaximum", "expectedMonthlyVolume", "existingMailboxCount"].includes(id)) {
    optionalNumber(value, "This answer", true);
    return;
  }
  if (["revenueMinimumUsd", "revenueMaximumUsd", "infrastructureBudgetAmount"].includes(id)) {
    optionalNumber(value, "This answer");
    return;
  }
  if (id === "employeeBoundary" || id === "revenueBoundary") {
    enumValue(value, QUESTIONNAIRE_ALLOWED_VALUES.employeeBoundary, "Boundary choice");
    return;
  }
  if (id === "employeePreference") {
    enumValue(value, QUESTIONNAIRE_ALLOWED_VALUES.employeePreference, "Company-size preference");
    return;
  }
  if (id === "existingInfrastructureStatus") {
    enumValue(value, QUESTIONNAIRE_ALLOWED_VALUES.existingInfrastructureStatus, "Existing outreach setup");
    return;
  }
  if (id === "personalizationMode") {
    enumValue(value, QUESTIONNAIRE_ALLOWED_VALUES.personalizationMode, "Personalization mode");
    return;
  }
  if (id === "priorContactPolicy") {
    enumValue(value, QUESTIONNAIRE_ALLOWED_VALUES.priorContactPolicy, "Prior-contact policy");
    return;
  }
  if (["revenueRelevant", "multipleContactsPerCompany", "prospectSpecificProvenanceAccepted", "abTesting"].includes(id)) {
    booleanValue(value, "This answer");
    return;
  }
  if (id === "qualificationConditions") {
    conditions(value);
    return;
  }
  if (id === "approvedClaims" || id === "pendingClaims") {
    claims(value, "Claims");
    return;
  }
  if (id === "campaignSlug") {
    const slug = text(value, "Campaign folder name", 63).toLowerCase();
    if (!SLUG.test(slug)) {
      throw new QuestionnaireValidationError("Campaign folder name must use lowercase letters, numbers, and hyphens only.");
    }
    return;
  }
  if (id === "sequenceSteps") {
    steps(value);
    return;
  }
  if (id === "timezone") {
    const timezone = text(value, "Timezone", 100);
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
    } catch {
      throw new QuestionnaireValidationError("Timezone must be a valid name such as America/Chicago.");
    }
    return;
  }
  if (id === "sendingWeekdays") {
    const weekdays = uniqueTexts(value, "Sending weekdays", true);
    if (weekdays.some((day) => !WEEKDAYS.has(day))) {
      throw new QuestionnaireValidationError("Sending weekdays contain an unsupported day.");
    }
    return;
  }
  if (id === "sendingWindowStart" || id === "sendingWindowEnd") {
    if (!TIME.test(text(value, "Sending time", 5))) {
      throw new QuestionnaireValidationError("Sending time must use 24-hour HH:MM format.");
    }
    return;
  }
  if (id === "infrastructureBudgetCurrency") {
    if (!/^[A-Za-z]{3}$/.test(text(value, "Infrastructure budget currency", 3))) {
      throw new QuestionnaireValidationError("Infrastructure budget currency must be a three-letter code such as USD.");
    }
  }
}

export function normalizeQuestionnaireAnswers(
  answers: QuestionnaireAnswers,
  generatedAt = new Date(),
  rawAnswers: ClientRawAnswer[] = [],
  documents: ImportedDocumentContext[] = [],
  fieldResolutions: ClientFieldResolution[] = [],
): CampaignIntake {
  assertNoQuestionnaireSecrets(answers);
  assertNoQuestionnaireSecrets(rawAnswers);
  if (!isRecord(answers)) throw new QuestionnaireValidationError("Questionnaire answers are invalid.");
  const campaignName = text(answers.campaignName, "Campaign name", 200);
  const campaignSlug = text(answers.campaignSlug, "Campaign folder name", 63).toLowerCase();
  if (!SLUG.test(campaignSlug)) throw new QuestionnaireValidationError("Campaign folder name must use lowercase letters, numbers, and hyphens only.");
  const website = normalizeWebsite(text(answers.website, "Website", 500));
  const senderFullName = text(answers.senderFullName, "Sender full name", 200);
  if (senderFullName.split(/\s+/).length < 2) throw new QuestionnaireValidationError("Sender full name needs a first and last name.");

  const employeePreference = enumValue(answers.employeePreference, ["range", "no_preference"] as const, "Company-size preference");
  const employeeMinimum = optionalNumber(answers.employeeMinimum, "Employee minimum", true);
  const employeeMaximum = optionalNumber(answers.employeeMaximum, "Employee maximum", true);
  let employeeSize: CampaignIntake["target_companies"]["employee_size"] = null;
  if (employeePreference === "range") {
    assertRange(employeeMinimum, employeeMaximum, "Employee target");
    employeeSize = {
      minimum: employeeMinimum,
      maximum: employeeMaximum,
      boundary: enumValue<BoundaryStyle>(answers.employeeBoundary, ["hard", "approximate"], "Employee boundary"),
    };
  } else if (employeeMinimum !== null || employeeMaximum !== null || answers.employeeBoundary !== undefined) {
    throw new QuestionnaireValidationError("Remove employee limits or choose an employee-size range.");
  }

  const revenueRelevant = booleanValue(answers.revenueRelevant, "Revenue relevance");
  const revenueMinimum = optionalNumber(answers.revenueMinimumUsd, "Revenue minimum");
  const revenueMaximum = optionalNumber(answers.revenueMaximumUsd, "Revenue maximum");
  let annualRevenue: CampaignIntake["target_companies"]["annual_revenue_usd"] = null;
  if (revenueRelevant) {
    assertRange(revenueMinimum, revenueMaximum, "Revenue target");
    annualRevenue = {
      minimum: revenueMinimum,
      maximum: revenueMaximum,
      boundary: enumValue<BoundaryStyle>(answers.revenueBoundary, ["hard", "approximate"], "Revenue boundary"),
    };
  } else if (revenueMinimum !== null || revenueMaximum !== null || answers.revenueBoundary !== undefined) {
    throw new QuestionnaireValidationError("Remove revenue limits or mark revenue as relevant.");
  }

  const personalizationMode = enumValue<PersonalizationMode>(
    answers.personalizationMode,
    ["disabled", "category_level", "prospect_specific"],
    "Personalization mode",
  );
  const fallback = optionalText(answers.personalizationFallback, "Personalization fallback");
  if (personalizationMode !== "disabled" && fallback === null) {
    throw new QuestionnaireValidationError("Enabled personalization requires a truthful category-level fallback.");
  }
  if (personalizationMode === "prospect_specific" && answers.prospectSpecificProvenanceAccepted !== true) {
    throw new QuestionnaireValidationError("Prospect-specific personalization requires retained source evidence.");
  }

  const weekdays = uniqueTexts(answers.sendingWeekdays, "Sending weekdays", true);
  if (weekdays.some((day) => !WEEKDAYS.has(day))) throw new QuestionnaireValidationError("Sending weekdays contain an unsupported day.");
  const windowStart = text(answers.sendingWindowStart, "Sending window start", 5);
  const windowEnd = text(answers.sendingWindowEnd, "Sending window end", 5);
  if (!TIME.test(windowStart) || !TIME.test(windowEnd) || windowStart >= windowEnd) {
    throw new QuestionnaireValidationError("Sending window must use valid 24-hour times with the start before the end.");
  }
  const timezone = text(answers.timezone, "Timezone", 100);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(generatedAt);
  } catch {
    throw new QuestionnaireValidationError("Timezone must be a valid name such as America/Chicago.");
  }

  const domains = uniqueTexts(answers.existingSendingDomains, "Existing sending domains", false)
    .map((domain) => domain.toLowerCase());
  if (domains.some((domain) => !DOMAIN.test(domain))) throw new QuestionnaireValidationError("Existing sending domains contains an invalid domain.");
  const existingInfrastructureStatus = enumValue(
    answers.existingInfrastructureStatus,
    ["none", "available", "not_confirmed"] as const,
    "Existing outreach setup",
  );
  const existingMailboxCount = optionalNumber(answers.existingMailboxCount, "Existing mailbox count", true);
  if (existingInfrastructureStatus === "none" && (domains.length > 0 || (existingMailboxCount ?? 0) > 0)) {
    throw new QuestionnaireValidationError("Remove existing outreach details or choose that an outreach setup is available.");
  }
  if (existingInfrastructureStatus === "available" && domains.length === 0 && existingMailboxCount === null) {
    throw new QuestionnaireValidationError("Add at least one known domain or sending-address count.");
  }
  const budgetAmount = optionalNumber(answers.infrastructureBudgetAmount, "Infrastructure budget");
  const budget = budgetAmount === null ? null : {
    amount: budgetAmount,
    currency: text(answers.infrastructureBudgetCurrency, "Infrastructure budget currency", 3).toUpperCase(),
  };
  if (budget && !/^[A-Z]{3}$/.test(budget.currency)) {
    throw new QuestionnaireValidationError("Infrastructure budget currency must be a three-letter code such as USD.");
  }

  return {
    schema_version: 2,
    campaign_slug: campaignSlug,
    generated_at: generatedAt.toISOString(),
    business_identity: {
      public_brand_name: text(answers.publicBrandName, "Public company or brand name", 200),
      website,
      sender_full_name: senderFullName,
      sender_role: text(answers.senderRole, "Sender role", 200),
      prohibited_external_identities: uniqueTexts(answers.prohibitedExternalIdentities, "Prohibited external identities", false),
    },
    offer: {
      description: text(answers.offerDescription, "Offer", 3_000),
      primary_outcome: text(answers.primaryOutcome, "Primary outcome", 2_000),
      delivery_model: optionalText(answers.deliveryModel, "Delivery model", 1_000),
      desired_cta: text(answers.desiredCta, "Desired next step", 1_000),
    },
    target_companies: {
      regions: uniqueTexts(answers.targetRegions, "Target regions", true),
      company_types: uniqueTexts(answers.targetCompanyTypes, "Target company types", true),
      classification_codes: uniqueTexts(answers.classificationCodes, "Classification codes", false),
      employee_size: employeeSize,
      annual_revenue_usd: annualRevenue,
      exclusions: uniqueTexts(answers.companyExclusions, "Company exclusions", false),
    },
    buyer_roles: {
      categories: uniqueTexts(answers.buyerRoleCategories, "Buyer role categories", true),
      acceptable_title_variants: uniqueTexts(answers.acceptableTitleVariants, "Acceptable title variants", false),
      excluded_roles: uniqueTexts(answers.excludedBuyerRoles, "Excluded buyer roles", false),
    },
    qualification: { conditions: conditions(answers.qualificationConditions) },
    contact_policy: {
      multiple_contacts_per_company: booleanValue(answers.multipleContactsPerCompany, "Multiple contacts per company"),
      exclusions: uniqueTexts(answers.contactExclusions, "Contact exclusions", false),
      prior_contact_policy: enumValue<PriorContactPolicy>(
        answers.priorContactPolicy,
        ["suppress", "hold_for_review", "allow_if_not_suppressed"],
        "Prior-contact policy",
      ),
      personal_or_free_email_allowed: false,
    },
    claims: {
      approved: claims(answers.approvedClaims, "Approved claims"),
      pending: claims(answers.pendingClaims, "Pending claims"),
      prohibited: uniqueTexts(answers.prohibitedClaims, "Prohibited claims", false),
    },
    personalization: {
      mode: personalizationMode,
      provenance_required: personalizationMode === "prospect_specific",
      fallback: personalizationMode === "disabled" ? null : fallback,
      eligibility_gate: false,
    },
    outreach: {
      campaign_name: campaignName,
      sequence_steps: steps(answers.sequenceSteps),
      timezone,
      sending_weekdays: weekdays,
      sending_window: { start: windowStart, end: windowEnd },
      ab_testing: booleanValue(answers.abTesting, "A/B testing preference"),
      stop_on_reply: true,
      automatic_winner_selection_authorized: false,
      tracking_authorized: false,
      lead_upload_authorized: false,
      campaign_activation_authorized: false,
      sending_authorized: false,
    },
    infrastructure_planning: {
      expected_monthly_volume: optionalNumber(answers.expectedMonthlyVolume, "Expected monthly volume", true),
      existing_infrastructure_status: existingInfrastructureStatus,
      existing_sending_domains: domains,
      existing_mailbox_count: existingMailboxCount,
      budget,
      desired_launch_window: optionalText(answers.desiredLaunchWindow, "Desired launch window", 500),
      planning_only: true,
      spending_authorized: false,
      purchasing_authorized: false,
    },
    client_context: {
      raw_answers: rawAnswers.map((entry) => ({ ...entry })),
      documents: documents.map((entry) => ({ ...entry })),
      field_resolutions: fieldResolutions.map((entry) => ({ ...entry })),
    },
  };
}

export function assertValidCampaignIntake(value: unknown): asserts value is CampaignIntake {
  if (!isRecord(value) || value.schema_version !== 2 || typeof value.campaign_slug !== "string") {
    throw new QuestionnaireValidationError("Generated intake has an invalid schema.");
  }
  assertNoQuestionnaireSecrets(value);
  const records = [
    value.business_identity, value.offer, value.target_companies, value.buyer_roles,
    value.qualification, value.contact_policy, value.claims, value.personalization,
    value.outreach, value.infrastructure_planning,
  ];
  if (!SLUG.test(value.campaign_slug) || records.some((record) => !isRecord(record))) {
    throw new QuestionnaireValidationError("Generated intake has an invalid schema.");
  }

  const business = value.business_identity as Record<string, unknown>;
  const offer = value.offer as Record<string, unknown>;
  const target = value.target_companies as Record<string, unknown>;
  const buyers = value.buyer_roles as Record<string, unknown>;
  const qualification = value.qualification as Record<string, unknown>;
  const contact = value.contact_policy as Record<string, unknown>;
  const claimGroups = value.claims as Record<string, unknown>;
  const personalization = value.personalization as Record<string, unknown>;
  const outreach = value.outreach as Record<string, unknown>;
  const infrastructure = value.infrastructure_planning as Record<string, unknown>;
  const employeeSize = target.employee_size;
  const sendingWindow = outreach.sending_window;
  const textFields = [
    business.public_brand_name, business.website, business.sender_full_name, business.sender_role,
    offer.description, offer.primary_outcome, offer.desired_cta, outreach.campaign_name,
    outreach.timezone,
  ];
  const stringArrays = [
    business.prohibited_external_identities, target.regions, target.company_types,
    target.classification_codes, target.exclusions, buyers.categories,
    buyers.acceptable_title_variants, buyers.excluded_roles, contact.exclusions,
    claimGroups.prohibited, outreach.sending_weekdays, infrastructure.existing_sending_domains,
  ];
  if (textFields.some((field) => typeof field !== "string" || !field.trim())
    || stringArrays.some((field) => !Array.isArray(field) || field.some((item) => typeof item !== "string"))
    || (employeeSize !== null && (!isRecord(employeeSize)
      || !["hard", "approximate"].includes(String(employeeSize.boundary))))
    || !Array.isArray(qualification.conditions)
    || !Array.isArray(claimGroups.approved)
    || !Array.isArray(claimGroups.pending)
    || !Array.isArray(outreach.sequence_steps)
    || outreach.sequence_steps.length < 1
    || !isRecord(sendingWindow)) {
    throw new QuestionnaireValidationError("Generated intake has an invalid schema.");
  }

  const sequenceValid = outreach.sequence_steps.every((step, index) => isRecord(step)
    && step.position === index + 1
    && typeof step.purpose === "string"
    && step.purpose.trim().length > 0
    && typeof step.delay_days === "number"
    && Number.isSafeInteger(step.delay_days)
    && step.delay_days >= 0);
  const conditionsValid = qualification.conditions.every((condition) => isRecord(condition)
    && typeof condition.condition === "string"
    && ["continue_provisionally", "hold", "reject"].includes(String(condition.unknown_evidence_policy)));
  const claimsValid = [...claimGroups.approved, ...claimGroups.pending].every((claim) => isRecord(claim)
    && typeof claim.claim === "string"
    && (claim.source === null || typeof claim.source === "string"));
  if (!sequenceValid || !conditionsValid || !claimsValid
    || (outreach.sequence_steps[0] as Record<string, unknown>).delay_days !== 0
    || typeof sendingWindow.start !== "string" || !TIME.test(sendingWindow.start)
    || typeof sendingWindow.end !== "string" || !TIME.test(sendingWindow.end)
    || sendingWindow.start >= sendingWindow.end
    || !["disabled", "category_level", "prospect_specific"].includes(String(personalization.mode))
    || !["none", "available", "not_confirmed"].includes(String(infrastructure.existing_infrastructure_status))) {
    throw new QuestionnaireValidationError("Generated intake has an invalid schema.");
  }

  if (contact.personal_or_free_email_allowed !== false
    || personalization.eligibility_gate !== false
    || outreach.stop_on_reply !== true
    || outreach.automatic_winner_selection_authorized !== false
    || outreach.tracking_authorized !== false
    || outreach.lead_upload_authorized !== false
    || outreach.campaign_activation_authorized !== false
    || outreach.sending_authorized !== false
    || infrastructure.planning_only !== true
    || infrastructure.spending_authorized !== false
    || infrastructure.purchasing_authorized !== false) {
    throw new QuestionnaireValidationError("Generated intake violates the non-authorization contract.");
  }
  if (value.client_context !== undefined) {
    if (!isRecord(value.client_context) || !Array.isArray(value.client_context.raw_answers)
      || !Array.isArray(value.client_context.documents)
      || !Array.isArray(value.client_context.field_resolutions)
      || value.client_context.raw_answers.some((entry) => !isRecord(entry)
        || typeof entry.screen_id !== "string" || !entry.screen_id
        || typeof entry.answer !== "string" || !entry.answer
        || typeof entry.captured_at !== "string" || Number.isNaN(Date.parse(entry.captured_at))
        || !["direct", "document", "default"].includes(String(entry.source)))
      || value.client_context.documents.some((entry) => !isRecord(entry)
        || typeof entry.document_id !== "string" || !entry.document_id
        || typeof entry.file_name !== "string" || !entry.file_name
        || !["docx", "pdf", "txt", "md", "json"].includes(String(entry.format))
        || typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)
        || typeof entry.imported_at !== "string" || Number.isNaN(Date.parse(entry.imported_at))
        || typeof entry.extracted_text !== "string" || !entry.extracted_text.trim()
        || entry.extracted_text.length > 1_000_000)
      || value.client_context.field_resolutions.some((entry) => !isRecord(entry)
        || typeof entry.field_id !== "string" || !entry.field_id
        || !["confirmed", "missing", "ambiguous", "no_preference", "not_relevant", "explicitly_none"].includes(String(entry.status))
        || !["direct", "document", "default"].includes(String(entry.source)))) {
      throw new QuestionnaireValidationError("Generated intake has invalid client context.");
    }
  }
}
