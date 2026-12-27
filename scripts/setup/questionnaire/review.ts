import { createHash } from "node:crypto";
import { INFRASTRUCTURE_REFERENCE } from "./recommendations.ts";
import { normalizeQuestionnaireAnswers } from "./schema.ts";
import type {
  CampaignIntake,
  ClientFieldResolution,
  ClientRawAnswer,
  ImportedDocumentContext,
  QuestionnaireAnswers,
  QuestionnaireReview,
} from "./types.ts";

function list(values: string[], empty = "None"): string {
  return values.length > 0 ? values.join(", ") : empty;
}

function numberRange(minimum: number | null, maximum: number | null, boundary: string): string {
  const description = minimum === null ? `Up to ${maximum}` : maximum === null ? `${minimum} or more` : `${minimum}-${maximum}`;
  return `${description} (${boundary === "approximate" ? "rough guide" : "strict"})`;
}

function money(value: number | null): string {
  if (value === null) return "no limit";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(value);
}

function moneyRange(minimum: number | null, maximum: number | null, boundary: string): string {
  const description = minimum === null ? `Up to ${money(maximum)}`
    : maximum === null ? `${money(minimum)} or more`
      : `${money(minimum)}-${money(maximum)}`;
  return `${description} (${boundary === "approximate" ? "rough guide" : "strict"})`;
}

export function summarizeIntake(intake: CampaignIntake): QuestionnaireReview["sections"] {
  const conditionItems = intake.qualification.conditions.length === 0
    ? ["Other must-have rules: None"]
    : intake.qualification.conditions.map((condition) =>
      `Must-have: ${condition.condition} — if unclear, ${condition.unknown_evidence_policy === "continue_provisionally"
        ? "keep as a possible match"
        : condition.unknown_evidence_policy === "hold" ? "hold the company for your review" : "leave the company out"}`);
  const sequenceItems = intake.outreach.sequence_steps.map((step) =>
    `Email ${step.position}${step.position === 1 ? " on the first day" : ` after ${step.delay_days} more day${step.delay_days === 1 ? "" : "s"}`}: ${step.purpose}`);
  return [
    {
      title: "Your business",
      items: [
        `Brand: ${intake.business_identity.public_brand_name}`,
        `Website: ${intake.business_identity.website}`,
        `Sender: ${intake.business_identity.sender_full_name}, ${intake.business_identity.sender_role}`,
      ],
    },
    {
      title: "Your offer",
      items: [
        `What you sell: ${intake.offer.description}`,
        `Customer outcome: ${intake.offer.primary_outcome}`,
        `How it is delivered: ${intake.offer.delivery_model ?? "Not specified"}`,
        `Next step: ${intake.offer.desired_cta}`,
      ],
    },
    {
      title: "Companies to reach",
      items: [
        `Location: ${list(intake.target_companies.regions)}`,
        `Company types: ${list(intake.target_companies.company_types)}`,
        `Employee range: ${intake.target_companies.employee_size
          ? numberRange(intake.target_companies.employee_size.minimum, intake.target_companies.employee_size.maximum, intake.target_companies.employee_size.boundary)
          : "No preference"}`,
        `Revenue range: ${intake.target_companies.annual_revenue_usd
          ? moneyRange(intake.target_companies.annual_revenue_usd.minimum, intake.target_companies.annual_revenue_usd.maximum, intake.target_companies.annual_revenue_usd.boundary)
          : "No preference"}`,
        `Companies to leave out: ${list(intake.target_companies.exclusions)}`,
        ...conditionItems,
      ],
    },
    {
      title: "People to contact",
      items: [
        `Job titles: ${list(intake.buyer_roles.categories)}`,
        `More than one person at each company: ${intake.contact_policy.multiple_contacts_per_company ? "Yes" : "No"}`,
        "Earlier contacts, unsubscribed people, blocked contacts, and personal email addresses stay out automatically.",
      ],
    },
    {
      title: "Email plan",
      items: [
        `Campaign: ${intake.outreach.campaign_name}`,
        ...sequenceItems,
        `Test two wordings of the same email: ${intake.outreach.ab_testing
          ? "Yes, on the emails you set up. You choose which wording to keep; no winner is picked automatically."
          : "No, one wording per email"}`,
        `Tailored line in each email: ${intake.personalization.mode === "prospect_specific"
          ? "A checked detail about the specific company when one is available, otherwise the whole-group sentence below"
          : intake.personalization.mode === "category_level"
            ? "One sentence that is true of your whole target group"
            : "None, every recipient gets the same wording"}`,
        ...(intake.personalization.fallback ? [`General fallback: ${intake.personalization.fallback}`] : []),
        "Any reply stops the automated emails so a person can respond.",
        `Sending capacity: ${INFRASTRUCTURE_REFERENCE.messageCapacityExplanation}`,
        "Automatic winner selection: Off",
      ],
    },
    {
      title: "Sending plan",
      items: [
        `Days: ${list(intake.outreach.sending_weekdays)}`,
        `Hours: ${intake.outreach.sending_window.start}-${intake.outreach.sending_window.end}`,
        `Time zone: ${intake.outreach.timezone}`,
        `New people per month: ${intake.infrastructure_planning.expected_monthly_volume?.toLocaleString("en-US") ?? "Not specified"}`,
      ],
    },
    {
      title: "Outreach setup",
      items: [
        `Existing dedicated setup: ${intake.infrastructure_planning.existing_infrastructure_status === "available" ? "Yes" : intake.infrastructure_planning.existing_infrastructure_status === "none" ? "No" : "Not confirmed yet"}`,
        `Existing sending domains: ${list(intake.infrastructure_planning.existing_sending_domains)}`,
        `Existing sending addresses: ${intake.infrastructure_planning.existing_mailbox_count ?? "Not confirmed"}`,
        `Planning limit: ${intake.infrastructure_planning.budget
          ? `${intake.infrastructure_planning.budget.amount} ${intake.infrastructure_planning.budget.currency}`
          : "Not specified"}`,
        `Preferred timing: ${intake.infrastructure_planning.desired_launch_window ?? "Not specified"}`,
        "Warmup: Plan at least two weeks for new sending addresses, then check their health and approve launch separately.",
        `Planning reference: the Inbox Insiders API currently requires three sending addresses per domain. A new .com domain is about $${INFRASTRUCTURE_REFERENCE.pricing.dotComDomainOneTimeUsd} once and each sending address is about $${INFRASTRUCTURE_REFERENCE.pricing.sendingAddressMonthlyUsd.toFixed(2)} per month. The API order path lists no mailbox setup fee. Future prices may differ, and tax is not included in the pre-purchase API price.`,
        "Instantly is expected to be purchased before this questionnaire and is not included in that planning reference.",
        INFRASTRUCTURE_REFERENCE.billingRule,
        "Before any purchase, get the non-charging provider-backed price, review its tax warning, and approve it separately.",
      ],
    },
    {
      title: "Proof and claims",
      items: [
        `Approved: ${list(intake.claims.approved.map((entry) => entry.claim))}`,
        `Not ready: ${list(intake.claims.pending.map((entry) => entry.claim))}`,
        `Never use: ${list(intake.claims.prohibited)}`,
      ],
    },
    {
      title: "Safety",
      items: [
        "These questions have not bought, connected, uploaded, activated, or sent anything.",
        "Lead upload, spending, purchasing, campaign activation, and email sending remain unapproved.",
      ],
    },
  ];
}

export function createQuestionnaireReview(
  answers: QuestionnaireAnswers,
  generatedAt = new Date(),
  rawAnswers: ClientRawAnswer[] = [],
  documents: ImportedDocumentContext[] = [],
  fieldResolutions: ClientFieldResolution[] = [],
): QuestionnaireReview {
  const intake = normalizeQuestionnaireAnswers(answers, generatedAt, rawAnswers, documents, fieldResolutions);
  const sections = summarizeIntake(intake);
  const confirmationToken = createHash("sha256").update(JSON.stringify({ intake, sections })).digest("hex");
  return { intake, sections, confirmationToken };
}
