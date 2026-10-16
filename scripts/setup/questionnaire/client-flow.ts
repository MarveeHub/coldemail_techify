import { QUESTIONNAIRE_DEFAULTS, QUESTIONNAIRE_QUESTIONS } from "./questions.ts";
import type { DocumentImportResult } from "./document-import.ts";
import { missingRequiredClientInformation } from "./interpretation.ts";
import {
  assertNoQuestionnaireSecrets,
  normalizeQuestionnaireAnswers,
  QuestionnaireValidationError,
  validateQuestionAnswer,
} from "./schema.ts";
import type {
  CampaignIntake,
  ClientAnswerSource,
  ClientFieldConflict,
  ClientFieldResolution,
  ClientFieldResolutionStatus,
  ClientRawAnswer,
  ImportedDocumentContext,
  QuestionnaireAnswers,
  QuestionnaireSectionId,
} from "./types.ts";

export type ClientQuestionnairePrompt = {
  id: string;
  section: QuestionnaireSectionId;
  prompt: string;
  help: string;
  questionIds: ReadonlyArray<keyof QuestionnaireAnswers>;
  optional: boolean;
  appliesWhen?: (answers: Partial<QuestionnaireAnswers>) => boolean;
};

export type ClientQuestionnaireSession = {
  answers: Partial<QuestionnaireAnswers>;
  completedPromptIds: string[];
  skippedPromptIds: string[];
  rawAnswers: ClientRawAnswer[];
  documents: ImportedDocumentContext[];
  fieldResolutions: ClientFieldResolution[];
  /**
   * Present only while at least one imported value disagrees with an answer the client already
   * confirmed. The key is omitted entirely when there is nothing outstanding so that a
   * conflict-free session keeps the exact checkpoint token it had before conflicts existed.
   */
  pendingConflicts?: ClientFieldConflict[];
};

export const CLIENT_QUESTIONNAIRE_PROMPTS: readonly ClientQuestionnairePrompt[] = [
  { id: "public_identity", section: "business_identity", prompt: "What brand name should people see, and what is your website?", help: "Example: Acme AI and https://example.com", questionIds: ["publicBrandName", "website"], optional: false },
  { id: "sender_identity", section: "business_identity", prompt: "Who should the emails come from?", help: "Use the real first and last name people should see, plus the sender's role or title. Example: Alex Morgan, Founder.", questionIds: ["senderFullName", "senderRole"], optional: false },
  { id: "offer", section: "offer", prompt: "What do you sell, and what result do you help customers get?", help: "You can also say how you deliver it. A short answer is fine.", questionIds: ["offerDescription", "primaryOutcome", "deliveryModel"], optional: false },
  { id: "cta", section: "offer", prompt: "What simple next step should someone take if they are interested?", help: "Example: Reply and I'll send the checklist.", questionIds: ["desiredCta"], optional: false },
  { id: "target_market", section: "target_companies", prompt: "What kind of companies do you want to reach?", help: "Include location, company type, and size if you know it. Example: US accounting firms with around 20-200 employees.", questionIds: ["targetRegions", "targetCompanyTypes", "employeePreference", "employeeMinimum", "employeeMaximum", "employeeBoundary"], optional: false },
  { id: "revenue_relevance", section: "target_companies", prompt: "Should yearly revenue affect who we contact?", help: "Choose a revenue range or no preference.", questionIds: ["revenueRelevant"], optional: false },
  { id: "revenue_target", section: "target_companies", prompt: "What yearly revenue range should we target?", help: "Example: Around $2M-$20M.", questionIds: ["revenueMinimumUsd", "revenueMaximumUsd", "revenueBoundary"], optional: false, appliesWhen: (answers) => answers.revenueRelevant === true },
  { id: "company_exclusions", section: "target_companies", prompt: "Are there any companies or types of companies we should never contact?", help: "Choose none or list the clear exclusions.", questionIds: ["companyExclusions"], optional: false },
  { id: "buyers", section: "buyer_roles", prompt: "Who do you want to contact?", help: "Write job titles naturally. Example: Owner, President, CEO, Head of Sales.", questionIds: ["buyerRoleCategories", "acceptableTitleVariants", "excludedBuyerRoles"], optional: false },
  { id: "qualification", section: "qualification", prompt: "Apart from location, company type, size, revenue, and job title, must anything else be true before we contact a company?", help: "Example: They must use Salesforce, hold government contracts, or sell online.", questionIds: ["qualificationConditions"], optional: false },
  { id: "contact_policy", section: "contact_policy", prompt: "Can we contact more than one person at the same company?", help: "Earlier contacts, unsubscribed people, and blocked contacts stay excluded automatically.", questionIds: ["multipleContactsPerCompany", "priorContactPolicy"], optional: false },
  { id: "claims", section: "claims", prompt: "What facts, results, customer stories, or proof may we safely use in the emails?", help: "Say 'no approved proof yet' if needed. Also list anything not ready or that must never be said.", questionIds: ["approvedClaims", "pendingClaims", "prohibitedClaims"], optional: false },
  { id: "personalization_mode", section: "personalization", prompt: "Should each email include a tailored line, or use the same wording for everyone?", help: "Three choices: the same wording for everyone; one extra sentence that is true of your whole target group; or a checked detail about the specific company, which falls back to the group sentence whenever no checked detail is available. Nothing is sent as a result of this answer.", questionIds: ["personalizationMode", "prospectSpecificProvenanceAccepted"], optional: false },
  { id: "personalization_details", section: "personalization", prompt: "What one sentence is truthfully about every company you are contacting?", help: "This sentence is used whenever no checked detail about a specific company is available, so it has to be true of the whole group.", questionIds: ["personalizationFallback"], optional: false, appliesWhen: (answers) => answers.personalizationMode !== undefined && answers.personalizationMode !== "disabled" },
  { id: "campaign_identity", section: "outreach", prompt: "What should your team call this outreach campaign?", help: "Example: US Accounting Outreach. A safe folder name is made automatically.", questionIds: ["campaignName", "campaignSlug"], optional: false },
  { id: "sequence", section: "outreach", prompt: "How many emails should one person receive if they do not reply, and what should each email do?", help: "Say how many emails and what each one is for. The first goes out straight away, and you choose how many days to wait before each later one. Any reply stops the automated emails so a person can respond. The wording of each email is written later.", questionIds: ["sequenceSteps"], optional: false },
  { id: "ab_testing", section: "outreach", prompt: "Would you like to test two different wordings of the same email to see which gets more replies?", help: "Optional. Answering yes does not send anything. Only the emails you set up can get a second wording, and you decide yourself which one to keep.", questionIds: ["abTesting"], optional: false },
  { id: "schedule", section: "outreach", prompt: "On which days and during what hours should emails eventually be allowed to go out?", help: "Example: Monday-Friday, 9:00 AM-5:00 PM, America/Chicago.", questionIds: ["sendingWeekdays", "sendingWindowStart", "sendingWindowEnd", "timezone"], optional: false },
  { id: "volume_and_launch", section: "infrastructure_planning", prompt: "About how many new people do you hope to contact each month?", help: "You may also add a target start date. New sending addresses normally need at least two weeks to warm up, and time alone never means they are ready. This does not approve spending or sending.", questionIds: ["expectedMonthlyVolume", "desiredLaunchWindow"], optional: false },
  { id: "existing_infrastructure", section: "infrastructure_planning", prompt: "Do you already have domains and sending addresses used only for cold outreach?", help: "A sending domain is the ending of an address, such as @useexample.com. Choose no, yes, or not sure.", questionIds: ["existingInfrastructureStatus", "existingSendingDomains", "existingMailboxCount"], optional: false },
  { id: "infrastructure_budget", section: "infrastructure_planning", prompt: "Would you like to add a spending limit for outreach setup?", help: "Optional planning only. It does not approve a purchase.", questionIds: ["infrastructureBudgetAmount", "infrastructureBudgetCurrency"], optional: true },
  { id: "advanced_details", section: "business_identity", prompt: "Do you want to add any extra details?", help: "Optional: company codes, another hidden brand name, or specific people to leave out.", questionIds: ["classificationCodes", "prohibitedExternalIdentities", "contactExclusions"], optional: true },
] as const;

const QUESTION_BY_ID = new Map(QUESTIONNAIRE_QUESTIONS.map((question) => [question.id, question]));
const CLIENT_PROMPT_BY_ID = new Map(CLIENT_QUESTIONNAIRE_PROMPTS.map((prompt) => [prompt.id, prompt]));
const SESSION_KEYS = new Set([
  "answers", "completedPromptIds", "skippedPromptIds", "rawAnswers", "documents", "fieldResolutions",
]);
const ANSWER_SOURCES = new Set<ClientAnswerSource>(["direct", "document", "default"]);
const RESOLUTION_STATUSES = new Set<ClientFieldResolutionStatus>([
  "confirmed", "missing", "ambiguous", "no_preference", "not_relevant", "explicitly_none",
]);
const DOCUMENT_FORMATS = new Set(["docx", "pdf", "txt", "md", "json"]);
const EDIT_SCREEN_ID = /^edit:[a-z][a-z0-9_]*$/;
// Conflict screens are keyed by a QuestionnaireAnswers field id, which is camelCase, so this
// deliberately allows uppercase where EDIT_SCREEN_ID does not.
const CONFLICT_SCREEN_ID = /^conflict:[a-zA-Z][a-zA-Z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.prototype.hasOwnProperty.call(value, key))
    && Object.keys(value).every((key) => allowed.has(key));
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function assertUniqueKnownPromptIds(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !CLIENT_PROMPT_BY_ID.has(id))) {
    throw new QuestionnaireValidationError(`${label} contains an unsupported setup question.`);
  }
  if (new Set(value).size !== value.length) {
    throw new QuestionnaireValidationError(`${label} contains a duplicate setup question.`);
  }
}

/**
 * Fields answered as a list of objects, and the only properties each object may carry.
 *
 * One declaration serves two callers: the validator below refuses anything else, and the agent
 * question descriptor publishes it so a caller never has to guess property names. Previously only
 * enum fields advertised their accepted values, so a list-of-objects field could be rejected for
 * using a plausible-but-wrong property with nothing having said what the right one was.
 */
export const NESTED_ANSWER_SHAPES = {
  qualificationConditions: {
    itemLabel: "qualification condition",
    required: ["condition", "unknownEvidencePolicy"],
    optional: [],
    notes: [
      "condition is the rule in the client's own words.",
      "unknownEvidencePolicy is one of: continue_provisionally, hold, reject.",
    ],
  },
  approvedClaims: {
    itemLabel: "approved claim",
    required: ["claim"],
    optional: ["source"],
    notes: ["claim is the client's wording. source is optional supporting evidence."],
  },
  pendingClaims: {
    itemLabel: "pending claim",
    required: ["claim"],
    optional: ["source"],
    notes: ["claim is the client's wording. source is optional supporting evidence."],
  },
  sequenceSteps: {
    itemLabel: "email step",
    required: ["purpose", "delayDays"],
    optional: [],
    notes: [
      "One object per email, in sending order, between 1 and 10 of them.",
      "purpose says what that email is for, in the client's own words, up to 300 characters.",
      "delayDays is a whole number of days. The first step must be 0, and each later step is the"
      + " number of days after the previous one that it should go out.",
      "Ask the client how long to wait before a later email rather than choosing a delay for them.",
    ],
  },
} as const satisfies Partial<Record<keyof QuestionnaireAnswers, {
  itemLabel: string;
  required: readonly string[];
  optional: readonly string[];
  notes: readonly string[];
}>>;

export function nestedAnswerShape(id: keyof QuestionnaireAnswers) {
  return (NESTED_ANSWER_SHAPES as Record<string, {
    itemLabel: string; required: readonly string[]; optional: readonly string[]; notes: readonly string[];
  } | undefined>)[id];
}

function assertExactNestedAnswerShape(id: keyof QuestionnaireAnswers, answer: unknown): void {
  const shape = nestedAnswerShape(id);
  if (!shape || !Array.isArray(answer)) return;
  if (answer.some((entry) => !isRecord(entry) || !hasExactKeys(entry, shape.required, shape.optional))) {
    throw new QuestionnaireValidationError(
      `A saved ${shape.itemLabel} has unsupported fields. Use only: ${
        [...shape.required, ...shape.optional.map((name) => `${name} (optional)`)].join(", ")}.`);
  }
}

function applicablePrompts(session: ClientQuestionnaireSession): readonly ClientQuestionnairePrompt[] {
  return CLIENT_QUESTIONNAIRE_PROMPTS.filter((prompt) => !prompt.appliesWhen || prompt.appliesWhen(session.answers));
}

/**
 * Fields that carry a safe fallback value but still need the client to choose for themselves.
 *
 * Without this, a field holding its default reads as already answered, so the question is never
 * asked and the default is recorded as though the client had picked it.
 */
export const EXPLICIT_CHOICE_FIELDS = new Set<keyof QuestionnaireAnswers>([
  "abTesting",
  "personalizationMode",
]);

const EXPLICIT_RESOLUTION_FIELDS = new Set<keyof QuestionnaireAnswers>([
  "abTesting",
  "personalizationMode",
  "companyExclusions",
  "qualificationConditions",
  "approvedClaims",
  "pendingClaims",
  "prohibitedClaims",
  "existingInfrastructureStatus",
]);

export function createClientQuestionnaireSession(): ClientQuestionnaireSession {
  return {
    answers: { ...QUESTIONNAIRE_DEFAULTS },
    completedPromptIds: [],
    skippedPromptIds: [],
    rawAnswers: [],
    documents: [],
    fieldResolutions: [],
  };
}

function inferredResolution(value: unknown): ClientFieldResolutionStatus {
  if (value === undefined || value === null || value === "") return "missing";
  if (Array.isArray(value) && value.length === 0) return "explicitly_none";
  return "confirmed";
}

export type ClientAnswerCapture = {
  source?: ClientAnswerSource;
  documentId?: string;
  resolutionStatusByField?: Partial<Record<keyof QuestionnaireAnswers, ClientFieldResolutionStatus>>;
};

/**
 * A prompt whose explicit-choice field was never answered by the client is not finished, even when
 * it is recorded as completed.
 *
 * Such a prompt could complete while holding only a safe fallback, and the value was then attributed
 * to whatever settled the prompt, including an imported document that never mentioned it. Reopening
 * it asks the client once and leaves every other saved answer untouched.
 */
function awaitsExplicitChoice(
  prompt: ClientQuestionnairePrompt,
  session: ClientQuestionnaireSession,
): boolean {
  return prompt.questionIds.some((field) => {
    if (!EXPLICIT_CHOICE_FIELDS.has(field)) return false;
    const question = QUESTION_BY_ID.get(field);
    if (question?.appliesWhen && !question.appliesWhen(session.answers)) return false;
    return session.fieldResolutions.find((entry) => entry.field_id === field)?.source !== "direct";
  });
}

export function nextClientQuestionnairePrompt(session: ClientQuestionnaireSession): ClientQuestionnairePrompt | null {
  return applicablePrompts(session).find((prompt) =>
    (!session.completedPromptIds.includes(prompt.id) && !session.skippedPromptIds.includes(prompt.id))
    || awaitsExplicitChoice(prompt, session)) ?? null;
}

function assertGroupRules(prompt: ClientQuestionnairePrompt, answers: Partial<QuestionnaireAnswers>): void {
  if (prompt.id === "target_market") {
    if (answers.employeePreference === "range"
      && answers.employeeMinimum === undefined && answers.employeeMaximum === undefined) {
      throw new QuestionnaireValidationError("Enter at least one employee-size boundary.");
    }
    if (answers.employeeMinimum !== undefined && answers.employeeMaximum !== undefined
      && answers.employeeMinimum > answers.employeeMaximum) {
      throw new QuestionnaireValidationError("Employee minimum cannot exceed employee maximum.");
    }
  }
  if (prompt.id === "revenue_target") {
    if (answers.revenueMinimumUsd === undefined && answers.revenueMaximumUsd === undefined) {
      throw new QuestionnaireValidationError("Enter at least one revenue boundary.");
    }
    if (answers.revenueMinimumUsd !== undefined && answers.revenueMaximumUsd !== undefined
      && answers.revenueMinimumUsd > answers.revenueMaximumUsd) {
      throw new QuestionnaireValidationError("Revenue minimum cannot exceed revenue maximum.");
    }
  }
  if (prompt.id === "schedule" && answers.sendingWindowStart !== undefined && answers.sendingWindowEnd !== undefined
    && answers.sendingWindowStart >= answers.sendingWindowEnd) {
    throw new QuestionnaireValidationError("The sending window start must be before its end.");
  }
  if (prompt.id === "infrastructure_budget") {
    const hasAmount = answers.infrastructureBudgetAmount !== undefined;
    const hasCurrency = answers.infrastructureBudgetCurrency !== undefined;
    if (hasAmount !== hasCurrency) throw new QuestionnaireValidationError("Enter both a budget amount and currency, or leave both blank.");
  }
  if (prompt.id === "existing_infrastructure" && answers.existingInfrastructureStatus === "available"
    && (answers.existingSendingDomains?.length ?? 0) === 0
    && answers.existingMailboxCount === undefined) {
    throw new QuestionnaireValidationError("Add a known outreach domain or the number of sending addresses already available.");
  }
}

export function assertValidClientQuestionnaireSession(value: unknown): asserts value is ClientQuestionnaireSession {
  assertNoQuestionnaireSecrets(value);
  if (!isRecord(value) || !hasExactKeys(value, [...SESSION_KEYS], ["pendingConflicts"])) {
    throw new QuestionnaireValidationError("The saved questionnaire session has unsupported or missing fields.");
  }
  if (!isRecord(value.answers)) {
    throw new QuestionnaireValidationError("The saved questionnaire answers are malformed.");
  }
  const knownQuestionIds = new Set(QUESTIONNAIRE_QUESTIONS.map((question) => question.id));
  for (const [rawId, answer] of Object.entries(value.answers)) {
    if (!knownQuestionIds.has(rawId as keyof QuestionnaireAnswers)) {
      throw new QuestionnaireValidationError(`The saved questionnaire contains unsupported answer '${rawId}'.`);
    }
    const question = QUESTION_BY_ID.get(rawId as keyof QuestionnaireAnswers)!;
    assertExactNestedAnswerShape(question.id, answer);
    validateQuestionAnswer(question.id, answer, question.optional);
  }

  const completedPromptIds = value.completedPromptIds;
  const skippedPromptIds = value.skippedPromptIds;
  assertUniqueKnownPromptIds(completedPromptIds, "Completed questionnaire progress");
  assertUniqueKnownPromptIds(skippedPromptIds, "Skipped questionnaire progress");
  if (completedPromptIds.some((id) => skippedPromptIds.includes(id))) {
    throw new QuestionnaireValidationError("A questionnaire prompt cannot be both completed and skipped.");
  }
  const answers = value.answers as Partial<QuestionnaireAnswers>;
  for (const promptId of completedPromptIds) {
    const prompt = CLIENT_PROMPT_BY_ID.get(promptId)!;
    for (const id of prompt.questionIds) {
      const question = QUESTION_BY_ID.get(id);
      if (!question) throw new QuestionnaireValidationError("The saved questionnaire uses an unsupported answer field.");
      if (!question.appliesWhen || question.appliesWhen(answers)) {
        validateQuestionAnswer(id, answers[id], question.optional);
      }
    }
    assertGroupRules(prompt, answers);
  }
  for (const promptId of skippedPromptIds) {
    if (!CLIENT_PROMPT_BY_ID.get(promptId)!.optional) {
      throw new QuestionnaireValidationError("A required questionnaire prompt cannot be skipped.");
    }
  }

  if (!Array.isArray(value.documents)) {
    throw new QuestionnaireValidationError("Saved questionnaire documents are malformed.");
  }
  const documentIds = new Set<string>();
  for (const document of value.documents) {
    if (!isRecord(document) || !hasExactKeys(
      document,
      ["document_id", "file_name", "format", "sha256", "imported_at", "extracted_text"],
    ) || typeof document.document_id !== "string" || !document.document_id.trim()
      || typeof document.file_name !== "string" || !document.file_name.trim()
      || !DOCUMENT_FORMATS.has(String(document.format))
      || typeof document.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(document.sha256)
      || !isTimestamp(document.imported_at)
      || typeof document.extracted_text !== "string" || !document.extracted_text.trim()
      || document.extracted_text.length > 1_000_000) {
      throw new QuestionnaireValidationError("A saved questionnaire document record is malformed.");
    }
    if (documentIds.has(document.document_id)) {
      throw new QuestionnaireValidationError("Saved questionnaire documents contain a duplicate identifier.");
    }
    documentIds.add(document.document_id);
  }

  if (!Array.isArray(value.rawAnswers)) {
    throw new QuestionnaireValidationError("Saved raw questionnaire answers are malformed.");
  }
  for (const rawAnswer of value.rawAnswers) {
    if (!isRecord(rawAnswer) || !hasExactKeys(
      rawAnswer,
      ["screen_id", "answer", "captured_at", "source"],
      ["document_id"],
    ) || typeof rawAnswer.screen_id !== "string"
      || (!CLIENT_PROMPT_BY_ID.has(rawAnswer.screen_id) && !EDIT_SCREEN_ID.test(rawAnswer.screen_id)
        && !CONFLICT_SCREEN_ID.test(rawAnswer.screen_id))
      || typeof rawAnswer.answer !== "string" || !rawAnswer.answer.trim()
      || !isTimestamp(rawAnswer.captured_at)
      || !ANSWER_SOURCES.has(rawAnswer.source as ClientAnswerSource)
      || (rawAnswer.source === "document"
        ? typeof rawAnswer.document_id !== "string" || !documentIds.has(rawAnswer.document_id)
        : rawAnswer.document_id !== undefined)) {
      throw new QuestionnaireValidationError("A saved raw questionnaire answer is malformed.");
    }
  }

  if (!Array.isArray(value.fieldResolutions)) {
    throw new QuestionnaireValidationError("Saved questionnaire field resolutions are malformed.");
  }
  for (const resolution of value.fieldResolutions) {
    if (!isRecord(resolution) || !hasExactKeys(
      resolution,
      ["field_id", "status", "source"],
      ["source_ref"],
    ) || typeof resolution.field_id !== "string" || !knownQuestionIds.has(resolution.field_id as keyof QuestionnaireAnswers)
      || !RESOLUTION_STATUSES.has(resolution.status as ClientFieldResolutionStatus)
      || !ANSWER_SOURCES.has(resolution.source as ClientAnswerSource)
      || (resolution.source === "document"
        ? typeof resolution.source_ref !== "string" || !documentIds.has(resolution.source_ref)
        : resolution.source_ref !== undefined)
      || (!["missing", "ambiguous"].includes(String(resolution.status))
        && !Object.prototype.hasOwnProperty.call(answers, resolution.field_id))) {
      throw new QuestionnaireValidationError("A saved questionnaire field resolution is malformed.");
    }
  }

  if (value.pendingConflicts !== undefined) {
    if (!Array.isArray(value.pendingConflicts) || value.pendingConflicts.length === 0) {
      throw new QuestionnaireValidationError("Saved questionnaire conflicts are malformed.");
    }
    const conflictFields = new Set<string>();
    for (const conflict of value.pendingConflicts) {
      if (!isRecord(conflict) || !hasExactKeys(
        conflict,
        ["field_id", "saved_value", "document_value", "document_id", "raw", "detected_at"],
      ) || typeof conflict.field_id !== "string"
        || !knownQuestionIds.has(conflict.field_id as keyof QuestionnaireAnswers)
        || typeof conflict.document_id !== "string" || !documentIds.has(conflict.document_id)
        || typeof conflict.raw !== "string" || !conflict.raw.trim()
        || !isTimestamp(conflict.detected_at)
        || !Object.prototype.hasOwnProperty.call(answers, conflict.field_id)) {
        throw new QuestionnaireValidationError("A saved questionnaire conflict record is malformed.");
      }
      if (conflictFields.has(conflict.field_id)) {
        throw new QuestionnaireValidationError("Saved questionnaire conflicts contain a duplicate field.");
      }
      conflictFields.add(conflict.field_id);
    }
  }

}

export function answerClientQuestionnairePrompt(
  session: ClientQuestionnaireSession,
  promptId: string,
  values: Partial<QuestionnaireAnswers>,
  rawAnswer?: string,
  capturedAt = new Date(),
  capture: ClientAnswerCapture = {},
): ClientQuestionnaireSession {
  const prompt = nextClientQuestionnairePrompt(session);
  if (!prompt || prompt.id !== promptId) throw new QuestionnaireValidationError("Answer the current setup question before continuing.");
  const allowed = new Set<keyof QuestionnaireAnswers>(prompt.questionIds);
  if (Object.keys(values).some((id) => !allowed.has(id as keyof QuestionnaireAnswers))) {
    throw new QuestionnaireValidationError("This answer contains information that belongs to a different setup question.");
  }
  const candidate = { ...session.answers, ...values };
  if (prompt.id === "personalization_mode" && values.personalizationMode !== undefined) {
    candidate.prospectSpecificProvenanceAccepted = values.personalizationMode === "prospect_specific" ? true : undefined;
  }
  // A field with no value is absent from the answers, never present with the value undefined.
  // Assigning undefined above (and spreading an undefined from `values`) still creates an own key.
  // JSON drops it on the way to disk, so such a session writes and reloads looking healthy, while
  // the in-memory one fails validation: every key present is validated, and a required field
  // holding undefined reads as unanswered. Clearing by assigning undefined keeps working, because
  // the spread has already overwritten the old value by this point.
  for (const [id, value] of Object.entries(candidate)) {
    if (value === undefined) delete (candidate as Record<string, unknown>)[id];
  }
  for (const id of prompt.questionIds) {
    const question = QUESTION_BY_ID.get(id);
    if (!question) throw new QuestionnaireValidationError("The setup question contract is incomplete.");
    const applies = !question.appliesWhen || question.appliesWhen(candidate);
    const value = candidate[id];
    if (!applies) {
      if (Object.prototype.hasOwnProperty.call(values, id)) {
        throw new QuestionnaireValidationError("Remove conditional detail that does not apply to this answer.");
      }
      continue;
    }
    // Checked here as well as when a session is loaded, so a malformed nested answer is refused as
    // a clarification about this answer rather than escaping later as a checkpoint write failure.
    assertExactNestedAnswerShape(id, value);
    validateQuestionAnswer(id, value, question.optional);
  }
  assertGroupRules(prompt, candidate);
  const source = capture.source ?? "direct";
  const newResolutions = Object.keys(values).map((rawId): ClientFieldResolution => {
    const fieldId = rawId as keyof QuestionnaireAnswers;
    let status = capture.resolutionStatusByField?.[fieldId] ?? inferredResolution(values[fieldId]);
    if (fieldId === "employeePreference" && values.employeePreference === "no_preference") status = "no_preference";
    if (fieldId === "revenueRelevant" && values.revenueRelevant === false) status = "no_preference";
    return {
      field_id: fieldId,
      status,
      source,
      ...(capture.documentId ? { source_ref: capture.documentId } : {}),
    };
  });
  const answered: ClientQuestionnaireSession = {
    answers: candidate,
    // A prompt reopened for an outstanding explicit choice is answered again, so it replaces its
    // earlier entry instead of being recorded twice.
    completedPromptIds: [...session.completedPromptIds.filter((id) => id !== prompt.id), prompt.id],
    skippedPromptIds: session.skippedPromptIds.filter((id) => id !== prompt.id),
    rawAnswers: rawAnswer === undefined ? [...session.rawAnswers] : [
      ...session.rawAnswers.filter((entry) => entry.screen_id !== prompt.id),
      {
        screen_id: prompt.id,
        answer: rawAnswer,
        captured_at: capturedAt.toISOString(),
        source,
        ...(capture.documentId ? { document_id: capture.documentId } : {}),
      },
    ],
    documents: [...session.documents],
    fieldResolutions: [
      ...session.fieldResolutions.filter((entry) => !newResolutions.some((next) => next.field_id === entry.field_id)),
      ...newResolutions,
    ],
    // Answering one prompt never settles a conflict raised about another.
    ...(session.pendingConflicts ? { pendingConflicts: [...session.pendingConflicts] } : {}),
  };
  return answered;
}

export function skipClientQuestionnairePrompt(session: ClientQuestionnaireSession): ClientQuestionnaireSession {
  const prompt = nextClientQuestionnairePrompt(session);
  if (!prompt) return session;
  if (!prompt.optional) throw new QuestionnaireValidationError("This setup question needs an answer before continuing.");
  const skipped: ClientQuestionnaireSession = {
    answers: { ...session.answers },
    completedPromptIds: [...session.completedPromptIds],
    skippedPromptIds: [...session.skippedPromptIds, prompt.id],
    rawAnswers: [...session.rawAnswers],
    documents: [...session.documents],
    fieldResolutions: [...session.fieldResolutions],
    ...(session.pendingConflicts ? { pendingConflicts: [...session.pendingConflicts] } : {}),
  };
  return skipped;
}

export function addQuestionnaireDocument(
  session: ClientQuestionnaireSession,
  document: ImportedDocumentContext,
): ClientQuestionnaireSession {
  return {
    ...session,
    documents: [...session.documents.filter((entry) => entry.document_id !== document.document_id), document],
  };
}

export function seedClientQuestionnaireFromDocument(
  session: ClientQuestionnaireSession,
  imported: DocumentImportResult,
): ClientQuestionnaireSession {
  const answers = { ...session.answers };
  const importedResolutions: ClientFieldResolution[] = [];
  for (const candidate of imported.candidates) {
    importedResolutions.push({
      field_id: candidate.fieldId,
      status: candidate.status,
      source: "document",
      source_ref: imported.document.document_id,
    });
    if (candidate.value !== undefined && !["missing", "ambiguous"].includes(candidate.status)) {
      (answers as Record<string, unknown>)[candidate.fieldId] = candidate.value;
    }
  }
  const seeded: ClientQuestionnaireSession = {
    ...session,
    answers,
    documents: [...session.documents.filter((entry) => entry.document_id !== imported.document.document_id), imported.document],
    fieldResolutions: [
      ...session.fieldResolutions.filter((entry) => !importedResolutions.some((next) => next.field_id === entry.field_id)),
      ...importedResolutions,
    ],
  };
  return seeded;
}

export type DocumentMergeResult = {
  session: ClientQuestionnaireSession;
  populatedFields: Array<keyof QuestionnaireAnswers>;
  conflicts: ClientFieldConflict[];
  unresolvedFields: Array<keyof QuestionnaireAnswers>;
};

function hasStoredValue(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  return !(Array.isArray(value) && value.length === 0);
}

function sameStoredValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Fields the client has already settled, which an imported document must never overwrite: every
 * field belonging to a completed or skipped prompt, plus anything the client answered directly.
 */
function lockedFields(session: ClientQuestionnaireSession): Set<keyof QuestionnaireAnswers> {
  const locked = new Set<keyof QuestionnaireAnswers>();
  for (const promptId of [...session.completedPromptIds, ...session.skippedPromptIds]) {
    for (const field of CLIENT_PROMPT_BY_ID.get(promptId)?.questionIds ?? []) locked.add(field);
  }
  for (const resolution of session.fieldResolutions) {
    if (resolution.source === "direct") locked.add(resolution.field_id);
  }
  return locked;
}

/**
 * Merge an imported document into a questionnaire that may already hold confirmed answers.
 *
 * Unlike seedClientQuestionnaireFromDocument, this never overwrites a settled field. A document
 * value that disagrees with one is recorded as a pending conflict for the client to resolve, and
 * the saved answer stands until they choose.
 */
export function mergeClientQuestionnaireDocument(
  session: ClientQuestionnaireSession,
  imported: DocumentImportResult,
  detectedAt = new Date(),
): DocumentMergeResult {
  const locked = lockedFields(session);
  const answers = { ...session.answers };
  const resolutions = [...session.fieldResolutions];
  const populatedFields: Array<keyof QuestionnaireAnswers> = [];
  const unresolvedFields: Array<keyof QuestionnaireAnswers> = [];
  const conflicts: ClientFieldConflict[] = [];

  const upsertResolution = (resolution: ClientFieldResolution): void => {
    const index = resolutions.findIndex((entry) => entry.field_id === resolution.field_id);
    if (index >= 0) resolutions.splice(index, 1, resolution);
    else resolutions.push(resolution);
  };

  for (const candidate of imported.candidates) {
    const documentResolution: ClientFieldResolution = {
      field_id: candidate.fieldId,
      status: candidate.status,
      source: "document",
      source_ref: imported.document.document_id,
    };

    if (candidate.value === undefined || ["missing", "ambiguous"].includes(candidate.status)) {
      unresolvedFields.push(candidate.fieldId);
      // Only claim a field the client has not already settled one way or another.
      if (!locked.has(candidate.fieldId)
        && !resolutions.some((entry) => entry.field_id === candidate.fieldId)) {
        upsertResolution(documentResolution);
      }
      continue;
    }

    if (locked.has(candidate.fieldId)) {
      const saved = answers[candidate.fieldId];
      if (!hasStoredValue(saved)) {
        // A skipped optional prompt: the skip stands, so report rather than backfill it.
        unresolvedFields.push(candidate.fieldId);
        continue;
      }
      if (sameStoredValue(saved, candidate.value)) continue;
      conflicts.push({
        field_id: candidate.fieldId,
        saved_value: saved,
        document_value: candidate.value,
        document_id: imported.document.document_id,
        raw: candidate.raw,
        detected_at: detectedAt.toISOString(),
      });
      continue;
    }

    (answers as Record<string, unknown>)[candidate.fieldId] = candidate.value;
    populatedFields.push(candidate.fieldId);
    upsertResolution(documentResolution);
  }

  // An outstanding conflict is never restated: the client is already being asked about it.
  const existingConflicts = session.pendingConflicts ?? [];
  const pendingConflicts = [
    ...existingConflicts,
    ...conflicts.filter((conflict) =>
      !existingConflicts.some((entry) => entry.field_id === conflict.field_id)),
  ];

  const merged: ClientQuestionnaireSession = {
    ...session,
    answers,
    documents: [
      ...session.documents.filter((entry) => entry.document_id !== imported.document.document_id),
      imported.document,
    ],
    fieldResolutions: resolutions,
  };
  if (pendingConflicts.length > 0) merged.pendingConflicts = pendingConflicts;
  else delete merged.pendingConflicts;

  return { session: merged, populatedFields, conflicts, unresolvedFields };
}

/**
 * Saves the part of a prompt's answer that is already settled, while leaving the prompt open for a
 * follow-up question about the rest.
 *
 * Needed because a prompt covers several fields and the engine sometimes has to ask one more thing
 * before it can accept the whole prompt. Without this, everything the client just said is thrown
 * away when that follow-up is asked, and their next answer can never satisfy the prompt on its own.
 *
 * Each staged field is validated individually. The prompt is deliberately NOT marked complete, so
 * the remaining field is still asked and the completeness checks still apply.
 */
export function stageClientQuestionnairePromptValues(
  session: ClientQuestionnaireSession,
  promptId: string,
  values: Partial<QuestionnaireAnswers>,
): ClientQuestionnaireSession {
  const prompt = CLIENT_PROMPT_BY_ID.get(promptId);
  if (!prompt) throw new QuestionnaireValidationError("The setup question contract is incomplete.");
  const allowed = new Set<keyof QuestionnaireAnswers>(prompt.questionIds);
  const staged = Object.entries(values)
    .filter(([id, value]) => allowed.has(id as keyof QuestionnaireAnswers) && value !== undefined);
  if (staged.length === 0) return session;

  const answers = { ...session.answers };
  const resolutions = [...session.fieldResolutions];
  for (const [rawId, value] of staged) {
    const fieldId = rawId as keyof QuestionnaireAnswers;
    const question = QUESTION_BY_ID.get(fieldId);
    if (!question) throw new QuestionnaireValidationError("The setup question contract is incomplete.");
    validateQuestionAnswer(fieldId, value, question.optional);
    (answers as Record<string, unknown>)[fieldId] = value;
    const resolution: ClientFieldResolution = {
      field_id: fieldId,
      status: inferredResolution(value),
      source: "direct",
    };
    const index = resolutions.findIndex((entry) => entry.field_id === fieldId);
    if (index >= 0) resolutions.splice(index, 1, resolution);
    else resolutions.push(resolution);
  }

  return { ...session, answers, fieldResolutions: resolutions };
}

export function acceptCurrentDocumentAnswerForPrompt(
  session: ClientQuestionnaireSession,
  promptId: string,
  capturedAt = new Date(),
): ClientQuestionnaireSession | null {
  const prompt = nextClientQuestionnairePrompt(session);
  if (!prompt || prompt.id !== promptId || session.documents.length === 0) return null;
  // An imported document never supplies an explicit choice, so it must not close one.
  if (awaitsExplicitChoice(prompt, session)) return null;
  if (prompt.id === "existing_infrastructure" && session.answers.existingInfrastructureStatus === "available"
    && (session.answers.existingSendingDomains?.length ?? 0) === 0
    && session.answers.existingMailboxCount === undefined) return null;
  const resolutionByField = new Map(session.fieldResolutions.map((entry) => [entry.field_id, entry]));
  for (const id of prompt.questionIds) {
    const question = QUESTION_BY_ID.get(id);
    if (!question) return null;
    const applies = !question.appliesWhen || question.appliesWhen(session.answers);
    if (!applies) continue;
    const value = session.answers[id];
    if (!question.optional && (value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0))) {
      return null;
    }
    if (EXPLICIT_RESOLUTION_FIELDS.has(id)
      && (!resolutionByField.has(id) || ["missing", "ambiguous"].includes(resolutionByField.get(id)!.status))) {
      return null;
    }
  }
  const values = Object.fromEntries(prompt.questionIds
    .filter((id) => session.answers[id] !== undefined)
    .map((id) => [id, session.answers[id]])) as Partial<QuestionnaireAnswers>;
  const documentIds = [...new Set(prompt.questionIds
    .map((id) => resolutionByField.get(id)?.source_ref)
    .filter((id): id is string => typeof id === "string"))];
  const documentId = documentIds.length === 1 ? documentIds[0] : session.documents[0].document_id;
  const resolutionStatusByField = Object.fromEntries(prompt.questionIds
    .map((id) => [id, resolutionByField.get(id)?.status])
    .filter((entry): entry is [keyof QuestionnaireAnswers, ClientFieldResolutionStatus] => entry[1] !== undefined));
  return answerClientQuestionnairePrompt(
    session,
    prompt.id,
    values,
    `Imported from ${session.documents.find((entry) => entry.document_id === documentId)?.file_name ?? "client document"}`,
    capturedAt,
    { source: "document", documentId, resolutionStatusByField },
  );
}

export type ConflictResolutionChoice = "keep_saved" | "use_document" | "replace";

export type ClientConflictResolution = {
  fieldId: keyof QuestionnaireAnswers;
  choice: ConflictResolutionChoice;
  /** Required for "replace", and must carry exactly the conflicted field. Normalize before calling. */
  values?: Partial<QuestionnaireAnswers>;
  rawAnswer: string;
};

/**
 * Apply the client's explicit decision about one imported value that disagreed with an answer they
 * had already confirmed. Nothing about a conflicted field changes until this runs.
 *
 * Values for "replace" must already be normalized by the agent operation before this function runs.
 */
export function resolveClientQuestionnaireConflict(
  session: ClientQuestionnaireSession,
  resolution: ClientConflictResolution,
  capturedAt = new Date(),
): ClientQuestionnaireSession {
  const pending = session.pendingConflicts ?? [];
  const conflict = pending.find((entry) => entry.field_id === resolution.fieldId);
  if (!conflict) {
    throw new QuestionnaireValidationError("There is no unresolved conflict for that setup field.");
  }
  if (!resolution.rawAnswer.trim()) {
    throw new QuestionnaireValidationError("Record what the client chose before resolving this conflict.");
  }

  const answers = { ...session.answers };
  const resolutions = [...session.fieldResolutions];
  let fieldResolution: ClientFieldResolution | undefined;

  if (resolution.choice === "use_document" || resolution.choice === "replace") {
    let value: unknown;
    if (resolution.choice === "use_document") {
      value = conflict.document_value;
      fieldResolution = {
        field_id: resolution.fieldId,
        status: "confirmed",
        source: "document",
        source_ref: conflict.document_id,
      };
    } else {
      const supplied = resolution.values ?? {};
      const keys = Object.keys(supplied);
      if (keys.length !== 1 || keys[0] !== resolution.fieldId) {
        throw new QuestionnaireValidationError("A corrected value must contain only the field being resolved.");
      }
      value = supplied[resolution.fieldId];
      if (!hasStoredValue(value)) {
        throw new QuestionnaireValidationError("Enter the corrected value, or choose one of the two existing answers.");
      }
      fieldResolution = { field_id: resolution.fieldId, status: "confirmed", source: "direct" };
    }

    const question = QUESTION_BY_ID.get(resolution.fieldId);
    if (!question) throw new QuestionnaireValidationError("That setup field is not supported.");
    validateQuestionAnswer(resolution.fieldId, value, question.optional);
    (answers as Record<string, unknown>)[resolution.fieldId] = value;

    // Changing one field can break a rule that spans its prompt, such as min <= max.
    for (const promptId of session.completedPromptIds) {
      const prompt = CLIENT_PROMPT_BY_ID.get(promptId)!;
      if (prompt.questionIds.includes(resolution.fieldId)) assertGroupRules(prompt, answers);
    }

    const index = resolutions.findIndex((entry) => entry.field_id === resolution.fieldId);
    if (index >= 0) resolutions.splice(index, 1, fieldResolution);
    else resolutions.push(fieldResolution);
  } else if (!resolutions.some((entry) => entry.field_id === resolution.fieldId)) {
    resolutions.push({ field_id: resolution.fieldId, status: "confirmed", source: "direct" });
  }

  const remaining = pending.filter((entry) => entry.field_id !== resolution.fieldId);
  const resolved: ClientQuestionnaireSession = {
    ...session,
    answers,
    // The wording is the client's own, whichever value they picked; provenance of the value
    // itself is carried by the field resolution.
    rawAnswers: [
      ...session.rawAnswers,
      {
        screen_id: `conflict:${resolution.fieldId}`,
        answer: resolution.rawAnswer,
        captured_at: capturedAt.toISOString(),
        source: "direct",
      },
    ],
    fieldResolutions: resolutions,
  };
  if (remaining.length > 0) resolved.pendingConflicts = remaining;
  else delete resolved.pendingConflicts;
  return resolved;
}

export function completeClientQuestionnaire(
  session: ClientQuestionnaireSession,
  generatedAt = new Date(),
): CampaignIntake {
  const outstanding = nextClientQuestionnairePrompt(session);
  if (outstanding) throw new QuestionnaireValidationError(`Please answer or skip: ${outstanding.prompt}`);
  if ((session.pendingConflicts?.length ?? 0) > 0) {
    throw new QuestionnaireValidationError(
      `Setup still has an unresolved conflict: ${session.pendingConflicts!.map((entry) => entry.field_id).join(", ")}.`,
    );
  }
  const missing = missingRequiredClientInformation(session.answers, session.fieldResolutions);
  if (missing.length > 0) {
    throw new QuestionnaireValidationError(`Setup still needs: ${missing.join(", ")}.`);
  }
  return normalizeQuestionnaireAnswers(
    session.answers as QuestionnaireAnswers,
    generatedAt,
    session.rawAnswers,
    session.documents,
    session.fieldResolutions,
  );
}
