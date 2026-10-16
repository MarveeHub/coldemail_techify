export type BoundaryStyle = "hard" | "approximate";
export type EmployeePreference = "range" | "no_preference";
export type UnknownEvidencePolicy = "continue_provisionally" | "hold" | "reject";
export type PersonalizationMode = "disabled" | "category_level" | "prospect_specific";
export type PriorContactPolicy = "suppress" | "hold_for_review" | "allow_if_not_suppressed";
export type ExistingInfrastructureStatus = "none" | "available" | "not_confirmed";
export type ClientAnswerSource = "direct" | "document" | "default";
export type ClientFieldResolutionStatus =
  | "confirmed"
  | "missing"
  | "ambiguous"
  | "no_preference"
  | "not_relevant"
  | "explicitly_none";
export type ImportedDocumentFormat = "docx" | "pdf" | "html" | "txt" | "md" | "json";

export type ClaimInput = {
  claim: string;
  source?: string;
};

export type QualificationConditionInput = {
  condition: string;
  unknownEvidencePolicy: UnknownEvidencePolicy;
};

export type SequenceStepInput = {
  purpose: string;
  delayDays: number;
};

export type QuestionnaireAnswers = {
  publicBrandName: string;
  website: string;
  senderFullName: string;
  senderRole: string;
  prohibitedExternalIdentities?: string[];
  offerDescription: string;
  primaryOutcome: string;
  deliveryModel?: string;
  desiredCta: string;
  targetRegions: string[];
  targetCompanyTypes: string[];
  classificationCodes?: string[];
  employeePreference: EmployeePreference;
  employeeMinimum?: number;
  employeeMaximum?: number;
  employeeBoundary?: BoundaryStyle;
  revenueRelevant: boolean;
  revenueMinimumUsd?: number;
  revenueMaximumUsd?: number;
  revenueBoundary?: BoundaryStyle;
  companyExclusions?: string[];
  buyerRoleCategories: string[];
  acceptableTitleVariants?: string[];
  excludedBuyerRoles?: string[];
  qualificationConditions?: QualificationConditionInput[];
  multipleContactsPerCompany: boolean;
  contactExclusions?: string[];
  priorContactPolicy: PriorContactPolicy;
  approvedClaims?: ClaimInput[];
  pendingClaims?: ClaimInput[];
  prohibitedClaims?: string[];
  personalizationMode: PersonalizationMode;
  personalizationFallback?: string;
  prospectSpecificProvenanceAccepted?: boolean;
  campaignName: string;
  campaignSlug: string;
  sequenceSteps: SequenceStepInput[];
  timezone: string;
  sendingWeekdays: string[];
  sendingWindowStart: string;
  sendingWindowEnd: string;
  abTesting: boolean;
  expectedMonthlyVolume?: number;
  existingInfrastructureStatus: ExistingInfrastructureStatus;
  existingSendingDomains?: string[];
  existingMailboxCount?: number;
  infrastructureBudgetAmount?: number;
  infrastructureBudgetCurrency?: string;
  desiredLaunchWindow?: string;
};

export type ClientRawAnswer = {
  screen_id: string;
  answer: string;
  captured_at: string;
  source: ClientAnswerSource;
  document_id?: string;
};

export type ImportedDocumentContext = {
  document_id: string;
  file_name: string;
  format: ImportedDocumentFormat;
  sha256: string;
  imported_at: string;
  extracted_text: string;
};

export type ClientFieldResolution = {
  field_id: keyof QuestionnaireAnswers;
  status: ClientFieldResolutionStatus;
  source: ClientAnswerSource;
  source_ref?: string;
};

/**
 * An imported value the engine deliberately refused to save, kept so the question that asks about
 * that field can show the client their own wording once and let them confirm or replace it.
 *
 * `suggested_value` is present only when a validated, usable value could be derived. Without it the
 * candidate is clarify-only: the raw wording is shown, but it can never be accepted as an answer.
 */
export type ClientFieldConflict = {
  field_id: keyof QuestionnaireAnswers;
  saved_value: unknown;
  document_value: unknown;
  document_id: string;
  raw: string;
  detected_at: string;
};

export type CampaignIntake = {
  schema_version: 2;
  campaign_slug: string;
  generated_at: string;
  business_identity: {
    public_brand_name: string;
    website: string;
    sender_full_name: string;
    sender_role: string;
    prohibited_external_identities: string[];
  };
  offer: {
    description: string;
    primary_outcome: string;
    delivery_model: string | null;
    desired_cta: string;
  };
  target_companies: {
    regions: string[];
    company_types: string[];
    classification_codes: string[];
    employee_size: null | { minimum: number | null; maximum: number | null; boundary: BoundaryStyle };
    annual_revenue_usd: null | { minimum: number | null; maximum: number | null; boundary: BoundaryStyle };
    exclusions: string[];
  };
  buyer_roles: {
    categories: string[];
    acceptable_title_variants: string[];
    excluded_roles: string[];
  };
  qualification: {
    conditions: Array<{ condition: string; unknown_evidence_policy: UnknownEvidencePolicy }>;
  };
  contact_policy: {
    multiple_contacts_per_company: boolean;
    exclusions: string[];
    prior_contact_policy: PriorContactPolicy;
    personal_or_free_email_allowed: false;
  };
  claims: {
    approved: Array<{ claim: string; source: string | null }>;
    pending: Array<{ claim: string; source: string | null }>;
    prohibited: string[];
  };
  personalization: {
    mode: PersonalizationMode;
    provenance_required: boolean;
    fallback: string | null;
    eligibility_gate: false;
  };
  outreach: {
    campaign_name: string;
    sequence_steps: Array<{ position: number; purpose: string; delay_days: number }>;
    timezone: string;
    sending_weekdays: string[];
    sending_window: { start: string; end: string };
    ab_testing: boolean;
    stop_on_reply: true;
    automatic_winner_selection_authorized: false;
    tracking_authorized: false;
    lead_upload_authorized: false;
    campaign_activation_authorized: false;
    sending_authorized: false;
  };
  infrastructure_planning: {
    expected_monthly_volume: number | null;
    existing_infrastructure_status: ExistingInfrastructureStatus;
    existing_sending_domains: string[];
    existing_mailbox_count: number | null;
    budget: null | { amount: number; currency: string };
    desired_launch_window: string | null;
    planning_only: true;
    spending_authorized: false;
    purchasing_authorized: false;
  };
  client_context?: {
    raw_answers: ClientRawAnswer[];
    documents: ImportedDocumentContext[];
    field_resolutions: ClientFieldResolution[];
  };
};

export type QuestionnaireSectionId =
  | "business_identity"
  | "offer"
  | "target_companies"
  | "buyer_roles"
  | "qualification"
  | "contact_policy"
  | "claims"
  | "personalization"
  | "outreach"
  | "infrastructure_planning";

export type QuestionnaireQuestion = {
  id: keyof QuestionnaireAnswers;
  section: QuestionnaireSectionId;
  prompt: string;
  help: string;
  optional: boolean;
  appliesWhen?: (answers: Partial<QuestionnaireAnswers>) => boolean;
};

export type QuestionnaireSession = {
  answers: Partial<QuestionnaireAnswers>;
  answered: Array<keyof QuestionnaireAnswers>;
  skipped: Array<keyof QuestionnaireAnswers>;
  defaulted: Array<keyof QuestionnaireAnswers>;
};

export type QuestionnaireReview = {
  intake: CampaignIntake;
  sections: Array<{ title: string; items: string[] }>;
  confirmationToken: string;
};

export type ClientChoiceOption = {
  label: string;
  recommended?: true;
  reason?: string;
  returnDestination?: string;
};
