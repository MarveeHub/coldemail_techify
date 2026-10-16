import { QUESTIONNAIRE_QUESTIONS } from "./questions.ts";
import type { QuestionnaireAnswers, QuestionnaireSectionId } from "./types.ts";

export type RegenerationImpact =
  | "strategy_inputs"
  | "sourcing_rules"
  | "qualification_rules"
  | "personalization_inputs"
  | "copy_artifacts"
  | "sequence_artifacts"
  | "infrastructure_readiness"
  | "deployment_preparation";

export type QuestionnaireImpactSummary = {
  changedSections: QuestionnaireSectionId[];
  needsRegenerationOrReview: RegenerationImpact[];
  externalSystemsChanged: false;
};

const SECTION_IMPACTS: Record<QuestionnaireSectionId, RegenerationImpact[]> = {
  business_identity: ["strategy_inputs", "personalization_inputs", "copy_artifacts", "sequence_artifacts", "deployment_preparation"],
  offer: ["strategy_inputs", "copy_artifacts", "sequence_artifacts", "deployment_preparation"],
  target_companies: ["strategy_inputs", "sourcing_rules", "qualification_rules", "personalization_inputs", "copy_artifacts", "sequence_artifacts", "deployment_preparation"],
  buyer_roles: ["strategy_inputs", "sourcing_rules", "qualification_rules", "personalization_inputs", "copy_artifacts", "sequence_artifacts", "deployment_preparation"],
  qualification: ["strategy_inputs", "sourcing_rules", "qualification_rules", "personalization_inputs", "copy_artifacts", "sequence_artifacts", "deployment_preparation"],
  contact_policy: ["sourcing_rules", "qualification_rules", "deployment_preparation"],
  claims: ["strategy_inputs", "copy_artifacts", "sequence_artifacts", "deployment_preparation"],
  personalization: ["strategy_inputs", "personalization_inputs", "copy_artifacts", "sequence_artifacts", "deployment_preparation"],
  outreach: ["copy_artifacts", "sequence_artifacts", "deployment_preparation"],
  infrastructure_planning: ["infrastructure_readiness", "deployment_preparation"],
};

export function impactForQuestionnaireFields(
  fields: Array<keyof QuestionnaireAnswers>,
): QuestionnaireImpactSummary {
  const changedSections = [...new Set(fields.map((field) =>
    QUESTIONNAIRE_QUESTIONS.find((question) => question.id === field)?.section)
    .filter((section): section is QuestionnaireSectionId => section !== undefined))];
  return {
    changedSections,
    needsRegenerationOrReview: [...new Set(changedSections.flatMap((section) => SECTION_IMPACTS[section]))],
    externalSystemsChanged: false,
  };
}
