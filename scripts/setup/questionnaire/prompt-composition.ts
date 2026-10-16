/**
 * Works out what a bundled client prompt still needs, and how to ask for exactly that.
 *
 * Two behaviours live here so every agent operation uses the same question contract:
 *
 * 1. Partial bundles. A prompt covers several fields. When a document already supplied some of
 *    them, the client is asked only for the rest instead of being re-asked the whole bundle.
 * Every string comes from the question definitions in `questions.ts`; nothing here writes prose of
 * its own. When a prompt has no document involvement it returns the prompt's own text byte for
 * byte, so the non-document flow is unchanged.
 */
import { QUESTIONNAIRE_QUESTIONS } from "./questions.ts";
import type {
  ClientFieldResolutionStatus,
  QuestionnaireAnswers,
} from "./types.ts";
import { EXPLICIT_CHOICE_FIELDS } from "./client-flow.ts";
import type { ClientQuestionnairePrompt, ClientQuestionnaireSession } from "./client-flow.ts";

const QUESTION_BY_ID = new Map(QUESTIONNAIRE_QUESTIONS.map((question) => [question.id, question]));

/** Plain names for the fields a document can supply, used only when naming a saved value. */
const FIELD_LABELS: Partial<Record<keyof QuestionnaireAnswers, string>> = {
  publicBrandName: "brand name",
  website: "website",
  senderFullName: "sender name",
  senderRole: "sender role",
  offerDescription: "what you sell",
  primaryOutcome: "main result",
  desiredCta: "next step",
  targetRegions: "target locations",
  targetCompanyTypes: "company types",
  buyerRoleCategories: "buyer roles",
  campaignName: "campaign name",
};

const UNRESOLVED: ReadonlyArray<ClientFieldResolutionStatus> = ["missing", "ambiguous"];

function hasValue(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  return !(Array.isArray(value) && value.length === 0);
}

/**
 * The fields of a prompt that still need an answer. Conditional fields that do not currently apply
 * are excluded, and an optional field is only outstanding when its recorded resolution says so.
 */
export function missingPromptFields(
  prompt: ClientQuestionnairePrompt,
  session: ClientQuestionnaireSession,
): Array<keyof QuestionnaireAnswers> {
  const resolutions = new Map(session.fieldResolutions.map((entry) => [entry.field_id, entry]));
  const statuses = new Map(session.fieldResolutions.map((entry) => [entry.field_id, entry.status]));
  const missing = prompt.questionIds.filter((id) => {
    const question = QUESTION_BY_ID.get(id);
    if (!question || (question.appliesWhen && !question.appliesWhen(session.answers))) return false;
    if (!question.optional && !hasValue(session.answers[id])) return true;
    // A field holding only its safe fallback has not been decided yet. It stays outstanding until
    // the client's own answer settles it, so a value carried in from a default, or attributed to a
    // document that never mentioned it, is asked about once rather than presented as their choice.
    if (EXPLICIT_CHOICE_FIELDS.has(id) && resolutions.get(id)?.source !== "direct") return true;
    return UNRESOLVED.includes(statuses.get(id) ?? ("" as ClientFieldResolutionStatus));
  });
  if (prompt.id === "existing_infrastructure" && session.answers.existingInfrastructureStatus === "available"
    && (session.answers.existingSendingDomains?.length ?? 0) === 0
    && session.answers.existingMailboxCount === undefined) {
    missing.push("existingSendingDomains", "existingMailboxCount");
  }
  return [...new Set(missing)];
}

export type DocumentKnownField = {
  field: keyof QuestionnaireAnswers;
  label: string;
  value: unknown;
  fileName: string;
};

export type ComposedPrompt = {
  question: string;
  exampleOrHelp: string;
  askedFields: Array<keyof QuestionnaireAnswers>;
  knownFromDocument: DocumentKnownField[];
  /** Ready-to-read lines naming what the document already settled, presented before the question. */
  documentContext: string[];
};

function labelFor(field: keyof QuestionnaireAnswers): string {
  return FIELD_LABELS[field] ?? field;
}

function fileNameFor(session: ClientQuestionnaireSession, documentId: string | undefined): string {
  const match = session.documents.find((entry) => entry.document_id === documentId);
  return match?.file_name ?? session.documents[0]?.file_name ?? "your document";
}

function displayValue(value: unknown): string {
  return Array.isArray(value) ? value.join(", ") : String(value);
}

/** Fields of this prompt that the document settled, so the client is not asked for them again. */
function knownFromDocument(
  prompt: ClientQuestionnairePrompt,
  session: ClientQuestionnaireSession,
  asked: ReadonlyArray<keyof QuestionnaireAnswers>,
): DocumentKnownField[] {
  const known: DocumentKnownField[] = [];
  for (const field of prompt.questionIds) {
    if (asked.includes(field)) continue;
    const resolution = session.fieldResolutions.find((entry) => entry.field_id === field);
    if (!resolution || resolution.source !== "document" || UNRESOLVED.includes(resolution.status)) continue;
    if (!hasValue(session.answers[field])) continue;
    known.push({
      field,
      label: labelFor(field),
      value: session.answers[field],
      fileName: fileNameFor(session, resolution.source_ref),
    });
  }
  return known;
}

export function composePromptQuestion(
  prompt: ClientQuestionnairePrompt,
  session: ClientQuestionnaireSession,
): ComposedPrompt {
  const askedFields = missingPromptFields(prompt, session);
  const known = knownFromDocument(prompt, session, askedFields);
  // Fields of this prompt the client or a document has actually decided. A engine default carries
  // no resolution, so it never counts as settled and never narrows a prompt on its own.
  const settled = prompt.questionIds.filter((field) => {
    if (askedFields.includes(field)) return false;
    if (!hasValue(session.answers[field])) return false;
    const resolution = session.fieldResolutions.find((entry) => entry.field_id === field);
    return resolution !== undefined && !UNRESOLVED.includes(resolution.status);
  });

  // Nothing about this prompt has been settled yet, so it is asked exactly as it always was.
  if (known.length === 0 && settled.length === 0) {
    return {
      question: prompt.prompt,
      exampleOrHelp: prompt.help,
      askedFields,
      knownFromDocument: [],
      documentContext: [],
    };
  }

  const sentences: string[] = [];
  const helps: string[] = [];
  for (const field of askedFields) {
    const question = QUESTION_BY_ID.get(field);
    if (!question) continue;
    sentences.push(question.prompt);
    // Per-field help only reads correctly on its own. Two or more concatenated produce a mismatched
    // line such as a name instruction followed by a job-title example, so the prompt's own help wins.
    if (askedFields.length === 1) helps.push(question.help);
  }
  if (askedFields.length !== 1) helps.push(prompt.help);

  // An optional field nobody is being asked about is still collectable, so keep it in the help.
  for (const field of prompt.questionIds) {
    if (askedFields.includes(field)) continue;
    const question = QUESTION_BY_ID.get(field);
    if (!question || !question.optional) continue;
    if (question.appliesWhen && !question.appliesWhen(session.answers)) continue;
    if (hasValue(session.answers[field])) continue;
    helps.push(question.help);
  }

  return {
    question: sentences.length > 0 ? sentences.join(" ") : prompt.prompt,
    exampleOrHelp: helps.length > 0 ? helps.join(" ") : prompt.help,
    askedFields,
    knownFromDocument: known,
    documentContext: known.map((entry) =>
      `Saved from ${entry.fileName}: ${entry.label} — "${displayValue(entry.value)}".`),
  };
}
