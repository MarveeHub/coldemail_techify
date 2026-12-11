import { createHash } from "node:crypto";
import {
  CREDENTIAL_DEFINITIONS,
  validatePreparedCredentials,
  type CredentialValidators,
  type PreparedCredentialCheck,
} from "./credentials.ts";
import {
  composePromptQuestion,
  nestedAnswerShape,
  stageClientQuestionnairePromptValues,
  missingPromptFields,
  acceptCurrentDocumentAnswerForPrompt,
  answerClientQuestionnairePrompt,
  classifyObviousClientMessage,
  clearQuestionnaireReview,
  clearQuestionnaireCheckpoint,
  completeClientQuestionnaire,
  createClientQuestionnaireSession,
  createQuestionnaireReview,
  EDITABLE_QUESTIONNAIRE_FIELDS,
  generateQuestionnaireOutputs,
  writeQuestionnaireReview,
  importQuestionnaireDocument,
  interpretRevenuePreferenceText,
  interpretTargetCompanyText,
  loadQuestionnaireCheckpoint,
  mergeClientQuestionnaireDocument,
  missingRequiredClientInformation,
  nextClientQuestionnairePrompt,
  normalizeClientPromptValues,
  QUESTIONNAIRE_ALLOWED_VALUES,
  QuestionnaireValidationError,
  questionnaireCheckpointToken,
  recommendationsForPrompt,
  resolveClientQuestionnaireConflict,
  reviseClientQuestionnaireDraft,
  skipClientQuestionnairePrompt,
  suggestBrandPresentation,
  writeQuestionnaireCheckpoint,
  type ClientFieldConflict,
  type ClientFieldResolutionStatus,
  type ClientQuestionnairePrompt,
  type ClientQuestionnaireSession,
  type ConflictResolutionChoice,
  type QuestionnaireAnswers,
} from "./questionnaire/index.ts";
import { runSetupFoundation } from "./runner.ts";
import { CONVEX_SETUP_SECTION } from "./convex/provision.ts";
import {
  completeSetupState,
  inspectSetupState,
  recordSectionComplete,
  writeSetupState,
  type CredentialStatus,
  type SetupState,
} from "./state.ts";

export const AGENT_SETUP_APPROVAL_PHRASE = "The user confirmed the campaign summary.";

export const AGENT_TOOLS_READY_MESSAGE = [
  "Repository and tool preparation is complete.",
  "Explain this naturally and offer to build the campaign here or in a fresh session.",
].join("\n");

export const AGENT_SETUP_COMPLETE_MESSAGE = [
  "The approved campaign details are saved.",
  "Explain what was saved in plain language, link the generated campaign brief, and continue with strategy and email copy.",
].join("\n");

export const AGENT_INBOX_INSIDERS_KEY_MESSAGE = [
  "The user has no outreach inboxes yet, or is not sure, and no Inbox Insiders key is saved.",
  "New inboxes come from Inbox Insiders. Before campaign work, link Steps 22-28 in Part 3 of the SOP, ask them to save the key in .env, then run `npm run setup:agent -- credentials` yourself.",
  "If their own inboxes turn out to be connected to Instantly already, the key is not needed.",
].join("\n");

const SECTION_TITLES: Record<ClientQuestionnairePrompt["section"], string> = {
  business_identity: "YOUR BUSINESS",
  offer: "YOUR OFFER",
  target_companies: "YOUR TARGET CUSTOMERS",
  buyer_roles: "PEOPLE TO CONTACT",
  qualification: "MUST-HAVE RULES",
  contact_policy: "CONTACT RULES",
  claims: "PROOF AND CLAIMS",
  personalization: "EMAIL TAILORING",
  outreach: "YOUR EMAIL CAMPAIGN",
  infrastructure_planning: "YOUR SENDING SETUP",
};

function credentialsHandled(state: SetupState): boolean {
  return CREDENTIAL_DEFINITIONS.every(({ provider }) => {
    const section = `credential_${provider}`;
    return state.completedSections.includes(section);
  });
}

function campaignDatabaseConnected(state: SetupState): boolean {
  return state.completedSections.includes(CONVEX_SETUP_SECTION);
}

function safeCredentialStatuses(state: SetupState): Record<string, CredentialStatus> {
  return { ...state.credentialStatuses };
}

export type AgentQuestionDescriptor = {
  section: string;
  promptId: string;
  question: string;
  exampleOrHelp: string;
  helpNote: string;
  fields: ReadonlyArray<keyof QuestionnaireAnswers>;
  missingFields: Array<keyof QuestionnaireAnswers>;
  /** Lines naming what an imported document already settled. Present them before the question. */
  documentContext: string[];
  recommendations: Array<{ label: string; reason?: string }>;
  constraints: Array<{
    field: keyof QuestionnaireAnswers;
    allowedValues: ReadonlyArray<string | boolean>;
    meanings?: Record<string, string>;
  }>;
  /**
   * Fields answered as a list of objects, with the only properties each object may carry. Build
   * these values from exactly these property names; any other property is refused.
   */
  itemShapes: Array<{
    field: keyof QuestionnaireAnswers;
    itemLabel: string;
    requiredProperties: string[];
    optionalProperties: string[];
    notes: string[];
  }>;
  checkpointToken: string;
};

const CONSTRAINT_MEANINGS: Partial<Record<keyof QuestionnaireAnswers, Record<string, string>>> = {
  employeePreference: {
    range: "Use an employee-size range.",
    no_preference: "Employee size does not affect targeting.",
  },
  employeeBoundary: {
    approximate: "The range is a rough guide; near-boundary cases are not automatically treated as strict failures.",
    hard: "Companies outside the range are excluded.",
  },
  revenueBoundary: {
    approximate: "The revenue range is a rough guide.",
    hard: "Companies outside the revenue range are excluded.",
  },
  // Wording taken from what the pipeline actually materializes per lead, nothing more.
  personalizationMode: {
    disabled: "Every recipient gets the same wording, with no tailored line.",
    category_level: "Every recipient gets one extra sentence that is true of the whole target group.",
    prospect_specific: "A checked detail about the specific company is used when one is available,"
      + " and the whole-group sentence is used whenever it is not. Requires that group sentence.",
  },
};

/**
 * Every constrained field of the prompt, including ones not currently being asked about: a single
 * answer can make a conditional field relevant, so its allowed values must already be known.
 */
/** Published for every field of the prompt that is answered as a list of objects. */
function itemShapesForPrompt(prompt: ClientQuestionnairePrompt): AgentQuestionDescriptor["itemShapes"] {
  return prompt.questionIds.flatMap((field) => {
    const shape = nestedAnswerShape(field);
    if (!shape) return [];
    return [{
      field,
      itemLabel: shape.itemLabel,
      requiredProperties: [...shape.required],
      optionalProperties: [...shape.optional],
      notes: [...shape.notes],
    }];
  });
}

function constraintsForPrompt(prompt: ClientQuestionnairePrompt): AgentQuestionDescriptor["constraints"] {
  const all = QUESTIONNAIRE_ALLOWED_VALUES as Partial<
    Record<keyof QuestionnaireAnswers, ReadonlyArray<string | boolean>>
  >;
  return prompt.questionIds.flatMap((field) => {
    const allowedValues = all[field];
    if (!allowedValues) return [];
    return [{
      field,
      allowedValues: [...allowedValues],
      ...(CONSTRAINT_MEANINGS[field] ? { meanings: { ...CONSTRAINT_MEANINGS[field] } } : {}),
    }];
  });
}

function questionDescriptor(
  prompt: ClientQuestionnairePrompt,
  session: ClientQuestionnaireSession,
): AgentQuestionDescriptor {
  const composed = composePromptQuestion(prompt, session);
  return {
    section: SECTION_TITLES[prompt.section],
    promptId: prompt.id,
    question: composed.question,
    exampleOrHelp: composed.exampleOrHelp,
    helpNote: "If you're unsure, tell me and I'll explain it another way.",
    // Only the fields still being asked about, so an answer never restates a settled one. A
    // conditional field of the same prompt may still be submitted alongside these.
    fields: composed.askedFields.length > 0 ? [...composed.askedFields] : [...prompt.questionIds],
    missingFields: composed.askedFields,
    documentContext: composed.documentContext,
    recommendations: recommendationsForPrompt(prompt.id, { targetRegions: session.answers.targetRegions })
      .map(({ option }) => ({ label: option.label, ...(option.reason ? { reason: option.reason } : {}) })),
    constraints: constraintsForPrompt(prompt),
    itemShapes: itemShapesForPrompt(prompt),
    checkpointToken: questionnaireCheckpointToken(session),
  };
}

export type AgentConflictDescriptor = {
  promptId: string;
  fieldId: keyof QuestionnaireAnswers;
  label: string;
  question: string;
  helpNote: string;
  savedValue: unknown;
  documentValue: unknown;
  documentFileName: string;
  documentWording: string;
  choices: ReadonlyArray<{ choice: ConflictResolutionChoice; label: string }>;
  remainingConflicts: number;
  checkpointToken: string;
};

function conflictFieldLabel(fieldId: keyof QuestionnaireAnswers): string {
  return EDITABLE_QUESTIONNAIRE_FIELDS.find((entry) => entry.questionIds.includes(fieldId))?.label
    ?? String(fieldId);
}

function displayValue(value: unknown): string {
  if (Array.isArray(value)) return value.map((entry) => displayValue(entry)).join(", ");
  if (value === null || value === undefined) return "nothing";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function conflictDescriptor(
  conflict: ClientFieldConflict,
  session: ClientQuestionnaireSession,
): AgentConflictDescriptor {
  const label = conflictFieldLabel(conflict.field_id);
  const fileName = session.documents.find((entry) => entry.document_id === conflict.document_id)?.file_name
    ?? "your document";
  return {
    promptId: `conflict:${conflict.field_id}`,
    fieldId: conflict.field_id,
    label,
    question: `You told me your ${label.toLowerCase()} is "${displayValue(conflict.saved_value)}", `
      + `but ${fileName} says "${displayValue(conflict.document_value)}". Which one is correct?`,
    helpNote: "I have kept your original answer for now and changed nothing. If neither is right, tell me the correct value.",
    savedValue: conflict.saved_value,
    documentValue: conflict.document_value,
    documentFileName: fileName,
    documentWording: conflict.raw,
    choices: [
      { choice: "keep_saved", label: `Keep what you told me: ${displayValue(conflict.saved_value)}` },
      { choice: "use_document", label: `Use the document: ${displayValue(conflict.document_value)}` },
      { choice: "replace", label: "Neither - give the correct value" },
    ],
    remainingConflicts: session.pendingConflicts?.length ?? 0,
    checkpointToken: questionnaireCheckpointToken(session),
  };
}

async function advanceImportedAnswers(
  root: string,
  initial: ClientQuestionnaireSession,
  now: Date,
): Promise<ClientQuestionnaireSession> {
  let session = initial;
  if (session.documents.length === 0) return session;
  for (;;) {
    const prompt = nextClientQuestionnairePrompt(session);
    if (!prompt) return session;
    const accepted = acceptCurrentDocumentAnswerForPrompt(session, prompt.id, now);
    if (accepted) {
      session = accepted;
      await writeQuestionnaireCheckpoint(root, session, now);
      continue;
    }
    if (prompt.optional) {
      session = skipClientQuestionnairePrompt(session);
      await writeQuestionnaireCheckpoint(root, session, now);
      continue;
    }
    return session;
  }
}

export type AgentDocumentSummary = {
  documentImport?: {
    fileName: string;
    populatedFields: Array<keyof QuestionnaireAnswers>;
    conflictFields: Array<keyof QuestionnaireAnswers>;
    unresolvedFields: Array<keyof QuestionnaireAnswers>;
    warnings: string[];
    alreadyImported?: true;
  };
};

type AgentProgress = (
  | {
    status: "credentials_required";
    credentialStatuses: Record<string, CredentialStatus>;
    prepareCommand: "npm run credentials:prepare";
    validationCommand: "npm run setup:agent -- credentials";
    message: string;
    documentDeferred?: true;
  }
  | {
    status: "database_required";
    credentialStatuses: Record<string, CredentialStatus>;
    setupCommand: "npm run setup:agent -- database";
    message: string;
    documentDeferred?: true;
  }
  | {
    status: "tools_ready";
    credentialStatuses: Record<string, CredentialStatus>;
    message: string;
    documentDeferred?: true;
  }
  | {
    status: "question";
    credentialStatuses: Record<string, CredentialStatus>;
    question: AgentQuestionDescriptor;
    /** File names of documents the saved setup actually holds. */
    savedDocuments: string[];
    /** How many answers the saved setup actually holds. */
    savedAnswerCount: number;
    /** Prompts the saved setup has actually completed. */
    completedPromptIds: string[];
  }
  | {
    status: "conflict";
    credentialStatuses: Record<string, CredentialStatus>;
    conflict: AgentConflictDescriptor;
  }
  | {
    status: "ready_for_review";
    credentialStatuses: Record<string, CredentialStatus>;
    message: string;
    checkpointToken: string;
  }
  | {
    status: "complete";
    credentialStatuses: Record<string, CredentialStatus>;
    activeCampaignSlug: string;
    message: string;
  }) & AgentDocumentSummary;

export type AgentCredentialValidation = {
  status: "credentials_validated" | "credentials_correction_required";
  credentialStatuses: Record<string, CredentialStatus>;
  checks: PreparedCredentialCheck[];
};

export async function validateAgentCredentials(options: {
  repositoryRoot: string;
  validators?: CredentialValidators;
  now?: Date;
  nodeVersion?: string;
  npmVersion?: string;
}): Promise<AgentCredentialValidation> {
  const now = options.now ?? new Date();
  const foundation = await runSetupFoundation({
    root: options.repositoryRoot,
    nodeVersion: options.nodeVersion,
    npmVersion: options.npmVersion,
    now,
    confirmResume: async () => true,
  });
  const result = await validatePreparedCredentials({
    repositoryRoot: options.repositoryRoot,
    state: foundation.state!,
    validators: options.validators,
    now: () => now,
  });
  return {
    status: result.status,
    credentialStatuses: safeCredentialStatuses(result.state),
    checks: result.checks,
  };
}

async function progressFromSession(
  state: SetupState,
  session: ClientQuestionnaireSession,
): Promise<AgentProgress> {
  // An imported value that disagrees with a confirmed answer is settled by the user before
  // setup moves on, so the final review can never show something they never reconciled.
  const conflict = session.pendingConflicts?.[0];
  if (conflict) {
    return {
      status: "conflict",
      credentialStatuses: safeCredentialStatuses(state),
      conflict: conflictDescriptor(conflict, session),
    };
  }
  const prompt = nextClientQuestionnairePrompt(session);
  if (prompt) {
    return {
      status: "question",
      credentialStatuses: safeCredentialStatuses(state),
      question: questionDescriptor(prompt, session),
      // What the saved setup actually holds. A document the user was told was imported must be
      // visible here, so an import that never happened cannot be described as one that did.
      savedDocuments: session.documents.map((entry) => entry.file_name),
      savedAnswerCount: session.fieldResolutions.filter((entry) => entry.status !== "missing").length,
      completedPromptIds: [...session.completedPromptIds],
    };
  }
  return {
    status: "ready_for_review",
    credentialStatuses: safeCredentialStatuses(state),
    message: "All questions have answers. Show the plain-language campaign summary and ask whether anything should change.",
    checkpointToken: questionnaireCheckpointToken(session),
  };
}

export async function startOrResumeAgentSetup(options: {
  repositoryRoot: string;
  documentPath?: string;
  now?: Date;
  nodeVersion?: string;
  npmVersion?: string;
  /** Begin the campaign conversation after the user accepts the tools-ready handoff. */
  beginCampaign?: boolean;
}): Promise<AgentProgress> {
  const now = options.now ?? new Date();
  const foundation = await runSetupFoundation({
    root: options.repositoryRoot,
    nodeVersion: options.nodeVersion,
    npmVersion: options.npmVersion,
    now,
    confirmResume: async () => true,
  });
  const state = foundation.state!;
  if (state.setupStatus === "complete") {
    return {
      status: "complete",
      credentialStatuses: safeCredentialStatuses(state),
      activeCampaignSlug: state.activeCampaignSlug!,
      message: AGENT_SETUP_COMPLETE_MESSAGE,
    };
  }
  if (!credentialsHandled(state)) {
    return {
      status: "credentials_required",
      credentialStatuses: safeCredentialStatuses(state),
      prepareCommand: "npm run credentials:prepare",
      validationCommand: "npm run setup:agent -- credentials",
      message: "Prepare .env. Give the user the official Instantly, Apify, Inbox Insiders, Railway, Render, and Convex links and point them to Part 3 of the SOP. The hourly lead search runs on Railway or Render: tell the user to set up one, Railway first, and Render if Railway does not let them create an account. Ask them to create the accounts, save the Instantly and Apify keys in .env, create the empty Railway project or save the Render key, and leave Convex ready, then to tell you which background service they set up. The Inbox Insiders account and key are needed only to buy new inboxes: users whose own inboxes are already connected to Instantly skip them. Wait for their natural confirmation, then run the masked credential validator yourself. If their reply does not say Railway or Render, ask which one before you connect it.",
      // The document was not read. Attach it again once credentials are handled.
      ...(options.documentPath ? { documentDeferred: true as const } : {}),
    };
  }
  if (!campaignDatabaseConnected(state)) {
    return {
      status: "database_required",
      credentialStatuses: safeCredentialStatuses(state),
      setupCommand: "npm run setup:agent -- database",
      message: "Tell the user you will connect their campaign database now. Run the guided database setup yourself. The user completes only the browser sign-in or account choice. Continue only after the command reports that the backend was deployed and checked successfully.",
      // The document was not read. Attach it again after the database is connected.
      ...(options.documentPath ? { documentDeferred: true as const } : {}),
    };
  }
  const existing = await loadQuestionnaireCheckpoint(options.repositoryRoot);
  if (!existing && !options.beginCampaign) {
    return {
      status: "tools_ready",
      credentialStatuses: safeCredentialStatuses(state),
      message: AGENT_TOOLS_READY_MESSAGE,
      ...(options.documentPath ? { documentDeferred: true as const } : {}),
    };
  }
  let session = existing ?? createClientQuestionnaireSession();
  let summary: AgentDocumentSummary = {};
  if (options.documentPath) {
    const imported = await importQuestionnaireDocument({ filePath: options.documentPath, importedAt: now });
    if (session.documents.some((entry) => entry.sha256 === imported.document.sha256)) {
      // Re-attaching the same file must not re-merge or reopen a conflict already settled.
      summary = {
        documentImport: {
          fileName: imported.document.file_name,
          populatedFields: [],
          conflictFields: [],
          unresolvedFields: [],
          warnings: [],
          alreadyImported: true,
        },
      };
    } else {
      const merged = mergeClientQuestionnaireDocument(session, imported, now);
      session = merged.session;
      summary = {
        documentImport: {
          fileName: imported.document.file_name,
          populatedFields: merged.populatedFields,
          conflictFields: merged.conflicts.map((entry) => entry.field_id),
          unresolvedFields: merged.unresolvedFields,
          warnings: imported.warnings,
        },
      };
    }
  }
  if (!existing || (options.documentPath && !summary.documentImport?.alreadyImported)) {
    await writeQuestionnaireCheckpoint(options.repositoryRoot, session, now);
  }
  session = await advanceImportedAnswers(options.repositoryRoot, session, now);
  return { ...(await progressFromSession(state, session)), ...summary };
}

export type AgentAnswerRequest = {
  promptId?: string;
  rawAnswer: string;
  values: Partial<QuestionnaireAnswers>;
  checkpointToken: string;
  resolutionStatusByField?: Partial<Record<keyof QuestionnaireAnswers, ClientFieldResolutionStatus>>;
  presentationChoice?: "suggested" | "original";
  presentationConfirmationToken?: string;
  editFieldId?: string;
  editConfirmationToken?: string;
  conflictFieldId?: keyof QuestionnaireAnswers;
  conflictChoice?: ConflictResolutionChoice;
};

function confirmationToken(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function unsupportedConstraint(values: Partial<QuestionnaireAnswers>): {
  field: keyof QuestionnaireAnswers;
  allowedValues: ReadonlyArray<string | boolean>;
} | null {
  const all = QUESTIONNAIRE_ALLOWED_VALUES as Partial<
    Record<keyof QuestionnaireAnswers, ReadonlyArray<string | boolean>>
  >;
  for (const [rawField, value] of Object.entries(values)) {
    const field = rawField as keyof QuestionnaireAnswers;
    const allowedValues = all[field];
    if (!allowedValues || value === undefined) continue;
    const supplied = Array.isArray(value) ? value : [value];
    if (supplied.some((item) => !allowedValues.includes(item as string | boolean))) {
      return { field, allowedValues };
    }
  }
  return null;
}

function constraintClarification(
  constraint: NonNullable<ReturnType<typeof unsupportedConstraint>>,
): string {
  if (constraint.field === "employeeBoundary") {
    return "Ask: Is that employee range a rough guide, or should companies outside it be excluded? Use only 'approximate' for a rough guide or 'hard' for a strict limit. Nothing was saved.";
  }
  return `The structured ${String(constraint.field)} value must be one of: ${constraint.allowedValues.join(", ")}. Ask the user for a focused clarification. Nothing was saved.`;
}

/**
 * A refusal that nothing was saved, carrying the engine's own view of where setup actually is.
 *
 * These cases used to throw a bare Error, which reached the caller as an opaque failure with no
 * statement of what was saved and no way back to the real current question. A caller that had lost
 * track of the session could keep going from its own assumption. The engine is the authority on
 * setup position, so it answers with that position instead.
 */
function notSavedRecovery(
  reason: "no_saved_setup" | "stale_question" | "not_current_question",
  message: string,
  state?: SetupState,
  session?: ClientQuestionnaireSession,
): Record<string, unknown> {
  const prompt = session ? nextClientQuestionnairePrompt(session) : undefined;
  return {
    status: "not_saved",
    reason,
    saved: false,
    message,
    ...(state ? { credentialStatuses: safeCredentialStatuses(state) } : {}),
    ...(session && prompt ? { question: questionDescriptor(prompt, session) } : {}),
  };
}

function businessClarification(
  error: QuestionnaireValidationError,
  prompt: ClientQuestionnairePrompt,
  session: ClientQuestionnaireSession,
): Record<string, unknown> {
  return {
    status: "clarification_required",
    message: `I need one clarification before saving this answer: ${error.message}`,
    question: questionDescriptor(prompt, session),
  };
}

function conflictClarification(
  error: QuestionnaireValidationError,
  fieldId: keyof QuestionnaireAnswers,
  session: ClientQuestionnaireSession,
): Record<string, unknown> {
  const conflict = session.pendingConflicts?.find((entry) => entry.field_id === fieldId);
  return {
    status: "clarification_required",
    message: `I could not use that answer: ${error.message} Nothing was saved, and your original answer still stands.`,
    ...(conflict ? { conflict: conflictDescriptor(conflict, session) } : {}),
  };
}

export async function answerAgentSetup(options: {
  repositoryRoot: string;
  request: AgentAnswerRequest;
  now?: Date;
}): Promise<AgentProgress | Record<string, unknown>> {
  const now = options.now ?? new Date();
  const inspection = await inspectSetupState(options.repositoryRoot);
  if (inspection.kind !== "incomplete"
    || !credentialsHandled(inspection.state)
    || !campaignDatabaseConnected(inspection.state)) {
    throw new Error("Setup is not ready to accept a business answer.");
  }
  const session = await loadQuestionnaireCheckpoint(options.repositoryRoot);
  if (!session) {
    return notSavedRecovery("no_saved_setup",
      "No saved setup was found, so nothing has been saved. Start setup before answering a question.",
      inspection.state);
  }
  const currentToken = questionnaireCheckpointToken(session);
  if (options.request.checkpointToken !== currentToken) {
    return notSavedRecovery("stale_question",
      "This answer was written against an older view of setup, so nothing was saved. "
      + "Ask the question returned here, which is the one setup is actually waiting on.",
      inspection.state, session);
  }
  const intent = classifyObviousClientMessage(options.request.rawAnswer, options.request.promptId);
  if (intent !== "answer") {
    return {
      status: "not_saved",
      intent,
      message: intent === "pause" ? "Nothing was saved as an answer. Existing progress is already saved automatically, so the user can close the app and return later."
        : intent === "resume" ? "Continue from saved progress instead of saving this as an answer."
          : "Explain or clarify the current question, then ask it again. Nothing was saved.",
      question: nextClientQuestionnairePrompt(session)
        ? questionDescriptor(nextClientQuestionnairePrompt(session)!, session)
        : undefined,
    };
  }

  if (options.request.conflictFieldId !== undefined || options.request.conflictChoice !== undefined) {
    const fieldId = options.request.conflictFieldId;
    const choice = options.request.conflictChoice;
    if (fieldId === undefined || choice === undefined) {
      throw new Error("Resolving a conflict needs both the setup field and the user's choice.");
    }
    let values: Partial<QuestionnaireAnswers> | undefined;
    if (choice === "replace") {
      try {
        values = normalizeClientPromptValues(options.request.values);
      } catch (error) {
        if (error instanceof QuestionnaireValidationError) return conflictClarification(error, fieldId, session);
        throw error;
      }
      const constraint = unsupportedConstraint(values);
      if (constraint) {
        return {
          status: "clarification_required",
          field: constraint.field,
          allowedValues: constraint.allowedValues,
          message: constraintClarification(constraint),
          ...(session.pendingConflicts?.find((entry) => entry.field_id === fieldId)
            ? { conflict: conflictDescriptor(session.pendingConflicts.find((entry) => entry.field_id === fieldId)!, session) }
            : {}),
        };
      }
    }
    let resolved: ClientQuestionnaireSession;
    try {
      resolved = resolveClientQuestionnaireConflict(
        session,
        { fieldId, choice, ...(values ? { values } : {}), rawAnswer: options.request.rawAnswer },
        now,
      );
    } catch (error) {
      if (error instanceof QuestionnaireValidationError) return conflictClarification(error, fieldId, session);
      throw error;
    }
    await writeQuestionnaireCheckpoint(options.repositoryRoot, resolved, now);
    resolved = await advanceImportedAnswers(options.repositoryRoot, resolved, now);
    return progressFromSession(inspection.state, resolved);
  }

  if (options.request.editFieldId) {
    const field = EDITABLE_QUESTIONNAIRE_FIELDS.find((entry) => entry.id === options.request.editFieldId);
    if (!field) throw new Error("That setup field cannot be edited here.");
    const prepared = reviseClientQuestionnaireDraft(session, {
      field,
      values: normalizeClientPromptValues(options.request.values),
      rawAnswer: options.request.rawAnswer,
    }, now);
    const expected = confirmationToken({
      currentToken,
      field: field.id,
      changes: prepared.review.changes,
      rawAnswer: options.request.rawAnswer,
    });
    if (options.request.editConfirmationToken !== expected) {
      return {
        status: "edit_confirmation_required",
        field: field.label,
        changes: prepared.review.changes,
        impact: prepared.review.impact,
        confirmationToken: expected,
        message: "Show the old and new values and ask the user to confirm this edit. Nothing was saved.",
      };
    }
    await writeQuestionnaireCheckpoint(options.repositoryRoot, prepared.session, now);
    return {
      ...(await progressFromSession(inspection.state, prepared.session)),
      editImpact: prepared.review.impact,
    };
  }

  const prompt = nextClientQuestionnairePrompt(session);
  if (!prompt || options.request.promptId !== prompt.id) {
    return notSavedRecovery("not_current_question",
      `Nothing was saved. Setup is waiting on ${prompt ? `"${prompt.id}"` : "no further question"}`
      + `, not "${options.request.promptId ?? "an unnamed question"}". Ask the question returned here.`,
      inspection.state, session);
  }
  let values: Partial<QuestionnaireAnswers>;
  try {
    values = normalizeClientPromptValues(options.request.values);
  } catch (error) {
    if (error instanceof QuestionnaireValidationError) return businessClarification(error, prompt, session);
    throw error;
  }
  const submittedConstraint = unsupportedConstraint(values);
  if (submittedConstraint) {
    return {
      status: "clarification_required",
      field: submittedConstraint.field,
      allowedValues: submittedConstraint.allowedValues,
      message: constraintClarification(submittedConstraint),
      question: questionDescriptor(prompt, session),
    };
  }
  if (prompt.id === "target_market") {
    let interpreted;
    try {
      interpreted = interpretTargetCompanyText(options.request.rawAnswer);
    } catch (error) {
      if (error instanceof QuestionnaireValidationError) return businessClarification(error, prompt, session);
      throw error;
    }
    // Re-interpreting the user's own wording must not reach a field this prompt is no longer
    // asking about, or it would silently replace a value the document already settled.
    const asked = missingPromptFields(prompt, session);
    if (interpreted.values.targetRegions && asked.includes("targetRegions")) {
      values.targetRegions = interpreted.values.targetRegions;
    }
    if (interpreted.values.targetCompanyTypes && asked.includes("targetCompanyTypes")) {
      values.targetCompanyTypes = interpreted.values.targetCompanyTypes;
    }
    if (interpreted.values.employeePreference && asked.includes("employeePreference")) {
      delete values.employeePreference;
      delete values.employeeMinimum;
      delete values.employeeMaximum;
      delete values.employeeBoundary;
      Object.assign(values, {
        employeePreference: interpreted.values.employeePreference,
        employeeMinimum: interpreted.values.employeeMinimum,
        employeeMaximum: interpreted.values.employeeMaximum,
        employeeBoundary: interpreted.values.employeeBoundary,
      });
      if (interpreted.values.employeePreference === "range" && !interpreted.values.employeeBoundary) {
        // Keep everything the user just settled. Discarding it here left the follow-up answer
        // with no range to attach to, so the prompt could never be satisfied and the same
        // clarification repeated forever.
        const { employeeBoundary: _outstanding, ...settled } = values;
        let staged: ClientQuestionnaireSession;
        try {
          staged = stageClientQuestionnairePromptValues(session, prompt.id, settled);
        } catch (error) {
          if (error instanceof QuestionnaireValidationError) return businessClarification(error, prompt, session);
          throw error;
        }
        await writeQuestionnaireCheckpoint(options.repositoryRoot, staged, now);
        return {
          status: "clarification_required",
          message: "Got it. Is that employee range a rough guide, or do you want companies outside that range excluded?",
          question: questionDescriptor(prompt, staged),
        };
      }
    }
  }
  if (prompt.id === "revenue_target") {
    let interpreted;
    try {
      interpreted = interpretRevenuePreferenceText(options.request.rawAnswer);
    } catch (error) {
      if (error instanceof QuestionnaireValidationError) return businessClarification(error, prompt, session);
      throw error;
    }
    if (interpreted.values.revenueRelevant !== true || interpreted.needsFollowUp.length > 0) {
      return {
        status: "clarification_required",
        message: "Ask the user to clarify the yearly revenue range. Nothing was saved.",
        missing: interpreted.needsFollowUp,
        question: questionDescriptor(prompt, session),
      };
    }
    const { revenueRelevant: _revenueRelevant, ...revenueValues } = interpreted.values;
    values = normalizeClientPromptValues({ ...values, ...revenueValues });
  }
  const invalidConstraint = unsupportedConstraint(values);
  if (invalidConstraint) {
    return {
      status: "clarification_required",
      field: invalidConstraint.field,
      allowedValues: invalidConstraint.allowedValues,
      message: constraintClarification(invalidConstraint),
      question: questionDescriptor(prompt, session),
    };
  }
  if (typeof values.publicBrandName === "string") {
    const suggestion = suggestBrandPresentation(values.publicBrandName);
    if (suggestion) {
      const expected = confirmationToken({
        currentToken,
        promptId: prompt.id,
        suggestion,
        values,
        rawAnswer: options.request.rawAnswer,
      });
      if (!options.request.presentationChoice || options.request.presentationConfirmationToken !== expected) {
        return {
          status: "presentation_confirmation_required",
          suggestion,
          confirmationToken: expected,
          message: "Ask the user which presentation to use. Nothing was saved.",
        };
      }
      values = {
        ...values,
        publicBrandName: options.request.presentationChoice === "suggested" ? suggestion.suggested : suggestion.original,
      };
    }
  }
  let answered: ClientQuestionnaireSession;
  try {
    answered = answerClientQuestionnairePrompt(
      session,
      prompt.id,
      values,
      options.request.rawAnswer,
      now,
      { resolutionStatusByField: options.request.resolutionStatusByField },
    );
  } catch (error) {
    if (error instanceof QuestionnaireValidationError) {
      return businessClarification(error, prompt, session);
    }
    throw error;
  }
  await writeQuestionnaireCheckpoint(options.repositoryRoot, answered, now);
  answered = await advanceImportedAnswers(options.repositoryRoot, answered, now);
  return progressFromSession(inspection.state, answered);
}

export async function reviewAgentSetup(options: {
  repositoryRoot: string;
  generatedAt?: Date;
}): Promise<Record<string, unknown>> {
  const inspection = await inspectSetupState(options.repositoryRoot);
  if (inspection.kind !== "incomplete"
    || !credentialsHandled(inspection.state)
    || !campaignDatabaseConnected(inspection.state)) {
    throw new Error("Setup is not ready for final review.");
  }
  const session = await loadQuestionnaireCheckpoint(options.repositoryRoot);
  if (!session) throw new Error("No questionnaire progress was found. Start setup first.");
  const missing = missingRequiredClientInformation(session.answers, session.fieldResolutions);
  const next = nextClientQuestionnairePrompt(session);
  const conflict = session.pendingConflicts?.[0];
  if (next || missing.length > 0 || conflict) {
    return {
      status: "incomplete",
      missing,
      ...(next ? { question: questionDescriptor(next, session) } : {}),
      ...(conflict ? { conflict: conflictDescriptor(conflict, session) } : {}),
      message: "Setup is not ready for final review. Nothing was finalized.",
    };
  }
  const generatedAt = options.generatedAt ?? new Date();
  completeClientQuestionnaire(session, generatedAt);
  const review = createQuestionnaireReview(
    session.answers as QuestionnaireAnswers,
    generatedAt,
    session.rawAnswers,
    session.documents,
    session.fieldResolutions,
  );
  const reviewFile = await writeQuestionnaireReview(options.repositoryRoot, review);
  return {
    status: "final_review",
    reviewFile,
    reviewToken: review.confirmationToken,
    reviewGeneratedAt: generatedAt.toISOString(),
    approvalPhrase: AGENT_SETUP_APPROVAL_PHRASE,
    message: "Open the Markdown review for the user. Tell them to press Ctrl+Shift+V for the rich preview. Ask what should change or whether it is correct. Do not paste the full review into chat. When they clearly confirm it, send the internal approval phrase yourself.",
  };
}

export async function approveAgentSetup(options: {
  repositoryRoot: string;
  reviewToken: string;
  reviewGeneratedAt: string;
  approvalPhrase: string;
}): Promise<{ status: "complete"; activeCampaignSlug: string; message: string; inboxInsidersKeyNeeded?: true }> {
  if (options.approvalPhrase.trim() !== AGENT_SETUP_APPROVAL_PHRASE) {
    throw new Error("The user has not clearly confirmed the campaign summary. Nothing was finalized.");
  }
  const inspection = await inspectSetupState(options.repositoryRoot);
  if (inspection.kind !== "incomplete"
    || !credentialsHandled(inspection.state)
    || !campaignDatabaseConnected(inspection.state)) {
    throw new Error("Setup is not ready for final approval.");
  }
  const session = await loadQuestionnaireCheckpoint(options.repositoryRoot);
  if (!session) throw new Error("No questionnaire progress was found. Nothing was finalized.");
  const generatedAt = new Date(options.reviewGeneratedAt);
  if (!Number.isFinite(generatedAt.getTime())) throw new Error("The final review timestamp is invalid.");
  completeClientQuestionnaire(session, generatedAt);
  const review = createQuestionnaireReview(
    session.answers as QuestionnaireAnswers,
    generatedAt,
    session.rawAnswers,
    session.documents,
    session.fieldResolutions,
  );
  if (review.confirmationToken !== options.reviewToken) {
    throw new Error("Setup changed after the final review. Show the updated summary before approval.");
  }
  await generateQuestionnaireOutputs({
    repositoryRoot: options.repositoryRoot,
    review,
    confirmedReviewToken: review.confirmationToken,
    setupComplete: true,
    credentialStatuses: inspection.state.credentialStatuses,
  });
  const completed = completeSetupState(
    recordSectionComplete(inspection.state, "business_questionnaire", generatedAt),
    review.intake.campaign_slug,
    generatedAt,
  );
  await writeSetupState(options.repositoryRoot, completed);
  await clearQuestionnaireCheckpoint(options.repositoryRoot);
  await clearQuestionnaireReview(options.repositoryRoot);
  // The key step comes before the question about existing inboxes, so the Inbox Insiders key
  // could be skipped there. Settle it now, still inside setup, if new inboxes will be needed.
  const keyNeeded = review.intake.infrastructure_planning.existing_infrastructure_status !== "available"
    && inspection.state.credentialStatuses.inbox_insiders === "missing";
  return {
    status: "complete",
    activeCampaignSlug: review.intake.campaign_slug,
    message: keyNeeded ? [AGENT_SETUP_COMPLETE_MESSAGE, AGENT_INBOX_INSIDERS_KEY_MESSAGE].join("\n") : AGENT_SETUP_COMPLETE_MESSAGE,
    ...(keyNeeded ? { inboxInsidersKeyNeeded: true as const } : {}),
  };
}
