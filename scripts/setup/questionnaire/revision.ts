import { impactForQuestionnaireFields, type QuestionnaireImpactSummary } from "./impact.ts";
import { normalizeClientWebsite } from "./presentation.ts";
import { QUESTIONNAIRE_QUESTIONS } from "./questions.ts";
import { slugifyCampaignName, validateQuestionAnswer } from "./schema.ts";
import type { ClientQuestionnaireSession } from "./client-flow.ts";
import type { ClientFieldResolution, QuestionnaireAnswers } from "./types.ts";

export type EditableQuestionnaireField = {
  id: string;
  label: string;
  questionIds: Array<keyof QuestionnaireAnswers>;
};

export type QuestionnaireDraftEdit = {
  field: EditableQuestionnaireField;
  values: Partial<QuestionnaireAnswers>;
  rawAnswer: string;
};

export type QuestionnaireDraftChangeReview = {
  field: EditableQuestionnaireField;
  changes: Array<{ questionId: keyof QuestionnaireAnswers; oldValue: unknown; newValue: unknown }>;
  impact: QuestionnaireImpactSummary;
};

export const EDITABLE_QUESTIONNAIRE_FIELDS: readonly EditableQuestionnaireField[] = [
  { id: "brand_name", label: "Brand name", questionIds: ["publicBrandName"] },
  { id: "website", label: "Website", questionIds: ["website"] },
  { id: "sender_name", label: "Sender name", questionIds: ["senderFullName"] },
  { id: "sender_title", label: "Sender job title", questionIds: ["senderRole"] },
  { id: "offer", label: "Offer", questionIds: ["offerDescription", "deliveryModel"] },
  { id: "customer_outcome", label: "Customer outcome", questionIds: ["primaryOutcome"] },
  { id: "cta", label: "Next step", questionIds: ["desiredCta"] },
  { id: "target_geography", label: "Target location", questionIds: ["targetRegions"] },
  { id: "target_company_type", label: "Target company types", questionIds: ["targetCompanyTypes"] },
  { id: "employee_range", label: "Employee range", questionIds: ["employeePreference", "employeeMinimum", "employeeMaximum", "employeeBoundary"] },
  { id: "revenue_range", label: "Revenue preference", questionIds: ["revenueRelevant", "revenueMinimumUsd", "revenueMaximumUsd", "revenueBoundary"] },
  { id: "buyer_roles", label: "People to contact", questionIds: ["buyerRoleCategories", "acceptableTitleVariants", "excludedBuyerRoles"] },
  { id: "company_exclusions", label: "Companies to leave out", questionIds: ["companyExclusions"] },
  { id: "must_have_rules", label: "Other must-have rules", questionIds: ["qualificationConditions"] },
  { id: "proof", label: "Proof and claims", questionIds: ["approvedClaims", "pendingClaims", "prohibitedClaims"] },
  { id: "personalization", label: "Email tailoring", questionIds: ["personalizationMode", "personalizationFallback"] },
  { id: "campaign_name", label: "Campaign name", questionIds: ["campaignName"] },
  { id: "email_plan", label: "Email sequence", questionIds: ["sequenceSteps", "abTesting"] },
  { id: "email_timing", label: "Sending days, hours, and time zone", questionIds: ["sendingWeekdays", "sendingWindowStart", "sendingWindowEnd", "timezone"] },
  { id: "monthly_volume", label: "Monthly new-prospect target", questionIds: ["expectedMonthlyVolume"] },
  { id: "existing_setup", label: "Existing outreach setup", questionIds: ["existingInfrastructureStatus", "existingSendingDomains", "existingMailboxCount"] },
] as const;

export function normalizeClientPromptValues(values: Partial<QuestionnaireAnswers>): Partial<QuestionnaireAnswers> {
  const normalized = { ...values };
  if (typeof normalized.website === "string") normalized.website = normalizeClientWebsite(normalized.website);
  if (typeof normalized.campaignName === "string") normalized.campaignSlug = slugifyCampaignName(normalized.campaignName);
  if (normalized.personalizationMode === "prospect_specific") normalized.prospectSpecificProvenanceAccepted = true;
  return normalized;
}

function directResolutions(values: Partial<QuestionnaireAnswers>): ClientFieldResolution[] {
  return Object.entries(values).map(([rawId, value]) => ({
    field_id: rawId as keyof QuestionnaireAnswers,
    status: Array.isArray(value) && value.length === 0 ? "explicitly_none"
      : rawId === "employeePreference" && value === "no_preference" ? "no_preference"
        : rawId === "revenueRelevant" && value === false ? "no_preference" : "confirmed",
    source: "direct",
  }));
}

export function reviseClientQuestionnaireDraft(
  session: ClientQuestionnaireSession,
  edit: QuestionnaireDraftEdit,
  now: Date,
): { session: ClientQuestionnaireSession; review: QuestionnaireDraftChangeReview } {
  const allowed = new Set(edit.field.questionIds);
  if (Object.keys(edit.values).some((id) => !allowed.has(id as keyof QuestionnaireAnswers))) {
    throw new Error("That edit contains a different setup field.");
  }
  const values = normalizeClientPromptValues(edit.values);
  for (const [rawId, value] of Object.entries(values)) {
    const id = rawId as keyof QuestionnaireAnswers;
    const question = QUESTIONNAIRE_QUESTIONS.find((entry) => entry.id === id);
    if (!question) throw new Error("That setup field is not supported.");
    validateQuestionAnswer(id, value, question.optional);
  }
  const changes = Object.entries(values).filter(([id, value]) =>
    JSON.stringify(session.answers[id as keyof QuestionnaireAnswers]) !== JSON.stringify(value))
    .map(([id, value]) => ({
      questionId: id as keyof QuestionnaireAnswers,
      oldValue: session.answers[id as keyof QuestionnaireAnswers],
      newValue: value,
    }));
  const impact = impactForQuestionnaireFields(changes.map((entry) => entry.questionId));
  const resolutions = directResolutions(values);
  return {
    session: {
      ...session,
      answers: { ...session.answers, ...values },
      rawAnswers: [
        ...session.rawAnswers,
        { screen_id: `edit:${edit.field.id}`, answer: edit.rawAnswer, captured_at: now.toISOString(), source: "direct" },
      ],
      fieldResolutions: [
        ...session.fieldResolutions.filter((entry) => !resolutions.some((next) => next.field_id === entry.field_id)),
        ...resolutions,
      ],
    },
    review: { field: edit.field, changes, impact },
  };
}
