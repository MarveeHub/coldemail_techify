import { QUESTIONNAIRE_DEFAULTS, QUESTIONNAIRE_QUESTIONS } from "./questions.ts";
import {
  normalizeQuestionnaireAnswers,
  slugifyCampaignName,
  validateQuestionAnswer,
  QuestionnaireValidationError,
} from "./schema.ts";
import type {
  QuestionnaireAnswers,
  QuestionnaireQuestion,
  QuestionnaireSession,
} from "./types.ts";

export function createQuestionnaireSession(): QuestionnaireSession {
  return {
    answers: { ...QUESTIONNAIRE_DEFAULTS },
    answered: [],
    skipped: [],
    defaulted: Object.keys(QUESTIONNAIRE_DEFAULTS) as Array<keyof QuestionnaireAnswers>,
  };
}

function applicableQuestions(session: QuestionnaireSession): QuestionnaireQuestion[] {
  return QUESTIONNAIRE_QUESTIONS.filter((question) => !question.appliesWhen || question.appliesWhen(session.answers));
}

export function nextQuestion(session: QuestionnaireSession): QuestionnaireQuestion | null {
  return applicableQuestions(session).find((question) =>
    !session.answered.includes(question.id)
    && !session.skipped.includes(question.id)
    && !session.defaulted.includes(question.id)) ?? null;
}

export function answerCurrentQuestion(
  session: QuestionnaireSession,
  id: keyof QuestionnaireAnswers,
  value: unknown,
): QuestionnaireSession {
  const current = nextQuestion(session);
  if (!current || current.id !== id) throw new QuestionnaireValidationError("Answer the current question before continuing.");
  validateQuestionAnswer(id, value, current.optional);
  return {
    answers: { ...session.answers, [id]: value },
    answered: [...session.answered, id],
    skipped: session.skipped.filter((candidate) => candidate !== id),
    defaulted: session.defaulted.filter((candidate) => candidate !== id),
  };
}

export function skipCurrentQuestion(session: QuestionnaireSession): QuestionnaireSession {
  const current = nextQuestion(session);
  if (!current) return session;
  if (!current.optional) throw new QuestionnaireValidationError("This question needs an answer before continuing.");
  return {
    answers: { ...session.answers },
    answered: [...session.answered],
    skipped: [...session.skipped, current.id],
    defaulted: [...session.defaulted],
  };
}

export function goBack(session: QuestionnaireSession): { session: QuestionnaireSession; question: QuestionnaireQuestion | null } {
  const history = [...session.answered, ...session.skipped]
    .map((id) => ({ id, position: QUESTIONNAIRE_QUESTIONS.findIndex((question) => question.id === id) }))
    .filter(({ position }) => position >= 0)
    .sort((left, right) => right.position - left.position);
  const previous = history[0];
  if (!previous) return { session, question: null };
  const answers = { ...session.answers };
  delete answers[previous.id];
  const updated = {
    answers,
    answered: session.answered.filter((id) => id !== previous.id),
    skipped: session.skipped.filter((id) => id !== previous.id),
    defaulted: [...session.defaulted],
  };
  return {
    session: updated,
    question: QUESTIONNAIRE_QUESTIONS.find((question) => question.id === previous.id) ?? null,
  };
}

export function reviseAnswer(
  session: QuestionnaireSession,
  id: keyof QuestionnaireAnswers,
  value: unknown,
): QuestionnaireSession {
  const question = QUESTIONNAIRE_QUESTIONS.find((candidate) => candidate.id === id);
  if (!question || (!session.answered.includes(id) && !session.skipped.includes(id) && !session.defaulted.includes(id))) {
    throw new QuestionnaireValidationError("That answer is not available to revise yet.");
  }
  validateQuestionAnswer(id, value, question.optional);
  return {
    answers: { ...session.answers, [id]: value },
    answered: session.answered.includes(id) ? [...session.answered] : [...session.answered, id],
    skipped: session.skipped.filter((candidate) => candidate !== id),
    defaulted: session.defaulted.filter((candidate) => candidate !== id),
  };
}

export function suggestCampaignSlug(campaignName: string): string {
  return slugifyCampaignName(campaignName);
}

export function completeQuestionnaire(session: QuestionnaireSession, generatedAt = new Date()) {
  const outstanding = nextQuestion(session);
  if (outstanding) throw new QuestionnaireValidationError(`Please answer or skip: ${outstanding.prompt}`);
  return normalizeQuestionnaireAnswers(session.answers as QuestionnaireAnswers, generatedAt);
}
