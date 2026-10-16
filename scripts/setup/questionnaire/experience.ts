import { QUESTIONNAIRE_DEFAULTS, QUESTIONNAIRE_QUESTIONS } from "./questions.ts";
import { CLIENT_QUESTIONNAIRE_PROMPTS } from "./client-flow.ts";
import type { QuestionnaireAnswers } from "./types.ts";

export const CONDITIONAL_QUESTION_IDS: ReadonlyArray<keyof QuestionnaireAnswers> = [
  "employeeMinimum",
  "employeeMaximum",
  "employeeBoundary",
  "revenueMinimumUsd",
  "revenueMaximumUsd",
  "revenueBoundary",
  "personalizationFallback",
  "prospectSpecificProvenanceAccepted",
  "infrastructureBudgetCurrency",
];

export type QuestionnaireExperienceProfile = {
  maximumPossibleQuestions: number;
  maximumClientFacingPrompts: number;
  typicalClientFacingPrompts: number;
  conditionalQuestions: ReadonlyArray<keyof QuestionnaireAnswers>;
  safeDefaults: typeof QUESTIONNAIRE_DEFAULTS;
};

export function questionnaireExperienceProfile(): QuestionnaireExperienceProfile {
  const typicalAnswers: Partial<QuestionnaireAnswers> = {
    ...QUESTIONNAIRE_DEFAULTS,
    revenueRelevant: false,
  };
  const typicalClientFacingPrompts = CLIENT_QUESTIONNAIRE_PROMPTS.filter((prompt) =>
    !prompt.appliesWhen || prompt.appliesWhen(typicalAnswers)).length;
  return {
    maximumPossibleQuestions: QUESTIONNAIRE_QUESTIONS.length,
    maximumClientFacingPrompts: CLIENT_QUESTIONNAIRE_PROMPTS.length,
    typicalClientFacingPrompts,
    conditionalQuestions: CONDITIONAL_QUESTION_IDS,
    safeDefaults: QUESTIONNAIRE_DEFAULTS,
  };
}
