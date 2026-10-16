import type { QuestionnaireQuestion } from "./types.ts";

export const QUESTIONNAIRE_DEFAULTS = {
  priorContactPolicy: "suppress",
  personalizationMode: "disabled",
  abTesting: false,
} as const;

export const QUESTIONNAIRE_QUESTIONS: readonly QuestionnaireQuestion[] = [
  { id: "publicBrandName", section: "business_identity", prompt: "What brand name should people see?", help: "Example: Acme AI", optional: false },
  { id: "website", section: "business_identity", prompt: "What is the public website?", help: "Example: example.com", optional: false },
  { id: "senderFullName", section: "business_identity", prompt: "What is the sender's full name?", help: "Use the real first and last name people should see.", optional: false },
  { id: "senderRole", section: "business_identity", prompt: "What is the sender's role or title?", help: "Example: Founder or Account Director", optional: false },
  { id: "prohibitedExternalIdentities", section: "business_identity", prompt: "Are there any other brand or company names you never want shown?", help: "Optional advanced detail.", optional: true },

  { id: "offerDescription", section: "offer", prompt: "What do you sell?", help: "Describe the service or product in ordinary language.", optional: false },
  { id: "primaryOutcome", section: "offer", prompt: "What main result should a customer get?", help: "Avoid guarantees unless they are approved and supported.", optional: false },
  { id: "deliveryModel", section: "offer", prompt: "How does the customer receive what you sell?", help: "Optional. Example: software they use themselves, a done-for-you service, or consulting.", optional: true },
  { id: "desiredCta", section: "offer", prompt: "What small next step should a prospect take?", help: "Example: reply for the checklist.", optional: false },

  { id: "targetRegions", section: "target_companies", prompt: "Where should target companies be located?", help: "List countries or regions, such as United States or DACH.", optional: false },
  { id: "targetCompanyTypes", section: "target_companies", prompt: "What types of companies are a fit?", help: "List industries or clear company categories.", optional: false },
  { id: "classificationCodes", section: "target_companies", prompt: "Do you use classification codes such as NAICS or SIC?", help: "Optional. Skip this if you do not use them.", optional: true },
  { id: "employeePreference", section: "target_companies", prompt: "Should company size affect who we contact?", help: "Choose a range or no preference.", optional: false },
  { id: "employeeMinimum", section: "target_companies", prompt: "What is the smallest target company by employee count?", help: "Optional if there is no lower limit.", optional: true, appliesWhen: (answers) => answers.employeePreference === "range" },
  { id: "employeeMaximum", section: "target_companies", prompt: "What is the largest target company by employee count?", help: "Optional if there is no upper limit.", optional: true, appliesWhen: (answers) => answers.employeePreference === "range" },
  { id: "employeeBoundary", section: "target_companies", prompt: "How closely should we follow the employee range?", help: "Choose a rough guide or a strict limit.", optional: false, appliesWhen: (answers) => answers.employeePreference === "range" },
  { id: "revenueRelevant", section: "target_companies", prompt: "Should annual revenue affect targeting?", help: "Choose yes only if revenue is a meaningful qualification signal.", optional: false },
  { id: "revenueMinimumUsd", section: "target_companies", prompt: "What is the minimum annual revenue in USD?", help: "Optional if there is no lower limit.", optional: true, appliesWhen: (answers) => answers.revenueRelevant === true },
  { id: "revenueMaximumUsd", section: "target_companies", prompt: "What is the maximum annual revenue in USD?", help: "Optional if there is no upper limit.", optional: true, appliesWhen: (answers) => answers.revenueRelevant === true },
  { id: "revenueBoundary", section: "target_companies", prompt: "Are the revenue limits strict or approximate?", help: "Choose hard or approximate.", optional: false, appliesWhen: (answers) => answers.revenueRelevant === true },
  { id: "companyExclusions", section: "target_companies", prompt: "Are there any companies or types of companies we should never contact?", help: "Choose none or list only clear exclusions.", optional: true },

  { id: "buyerRoleCategories", section: "buyer_roles", prompt: "Which buyer roles should we target?", help: "Use role categories such as Owner, Finance leader, or Operations leader.", optional: false },
  { id: "acceptableTitleVariants", section: "buyer_roles", prompt: "Which title variations are explicitly acceptable?", help: "Optional. These support the role categories rather than replacing them.", optional: true },
  { id: "excludedBuyerRoles", section: "buyer_roles", prompt: "Are any buyer roles clearly out of scope?", help: "Optional.", optional: true },

  { id: "qualificationConditions", section: "qualification", prompt: "Apart from the targeting details already covered, must anything else be true before we contact a company?", help: "Choose no other rules or add each rule in your own words.", optional: true },

  { id: "multipleContactsPerCompany", section: "contact_policy", prompt: "Can we contact more than one person at the same company?", help: "Earlier contacts, unsubscribed people, and blocked contacts still stay out.", optional: false },
  { id: "contactExclusions", section: "contact_policy", prompt: "Are there known people or contact categories to exclude?", help: "Optional.", optional: true },
  { id: "priorContactPolicy", section: "contact_policy", prompt: "How should earlier contacts be handled?", help: "The safe default is to leave them out.", optional: false },

  { id: "approvedClaims", section: "claims", prompt: "What facts, results, customer stories, or proof may we safely use?", help: "Say no approved proof yet if there is none.", optional: true },
  { id: "pendingClaims", section: "claims", prompt: "Which claims are still unverified or awaiting approval?", help: "Optional. Pending claims will not become approved copy.", optional: true },
  { id: "prohibitedClaims", section: "claims", prompt: "Which claims must never be used?", help: "Optional.", optional: true },

  { id: "personalizationMode", section: "personalization", prompt: "Should each email include a tailored line, or use the same wording for everyone?", help: "The same wording for everyone, one extra sentence true of your whole target group, or a checked detail about the specific company that falls back to the group sentence when none is available.", optional: false },
  { id: "personalizationFallback", section: "personalization", prompt: "What one sentence is truthfully about every company you are contacting?", help: "This sentence is used whenever no checked detail about a specific company is available, so it has to be true of the whole group.", optional: false, appliesWhen: (answers) => answers.personalizationMode !== undefined && answers.personalizationMode !== "disabled" },
  { id: "prospectSpecificProvenanceAccepted", section: "personalization", prompt: "Require a reliable source for every person-specific detail.", help: "This safety rule is automatic.", optional: false, appliesWhen: (answers) => answers.personalizationMode === "prospect_specific" },

  { id: "campaignName", section: "outreach", prompt: "What should this campaign be called?", help: "Use a clear internal name.", optional: false },
  { id: "campaignSlug", section: "outreach", prompt: "Review the suggested campaign folder name.", help: "Use lowercase letters, numbers, and hyphens only.", optional: false },
  { id: "sequenceSteps", section: "outreach", prompt: "How many emails should one person receive if they do not reply, and what should each email do?", help: "Say what each email is for. The first goes out straight away, and you choose how many days to wait before each later one.", optional: false },
  { id: "timezone", section: "outreach", prompt: "Which timezone should control the sending schedule?", help: "Example: America/Chicago", optional: false },
  { id: "sendingWeekdays", section: "outreach", prompt: "Which weekdays may be used?", help: "Example: Monday through Friday.", optional: false },
  { id: "sendingWindowStart", section: "outreach", prompt: "What time should the daily sending window start?", help: "Use 24-hour time, such as 09:00.", optional: false },
  { id: "sendingWindowEnd", section: "outreach", prompt: "What time should the daily sending window end?", help: "Use 24-hour time, such as 17:00.", optional: false },
  { id: "abTesting", section: "outreach", prompt: "Would you like to test two different wordings of the same email to see which gets more replies?", help: "Optional. Only the emails you set up get a second wording, you choose any winner yourself, and nothing is sent as a result of this answer.", optional: false },

  { id: "expectedMonthlyVolume", section: "infrastructure_planning", prompt: "About how many new people do you hope to contact each month?", help: "This helps us plan. It does not approve spending or sending.", optional: false },
  { id: "existingInfrastructureStatus", section: "infrastructure_planning", prompt: "Do you already have domains and sending addresses used only for cold outreach?", help: "Choose no, yes, or not sure.", optional: false },
  { id: "existingSendingDomains", section: "infrastructure_planning", prompt: "Are any dedicated sending domains already available?", help: "Optional. Do not include the main website domain unless it is intentionally used for outreach.", optional: true },
  { id: "existingMailboxCount", section: "infrastructure_planning", prompt: "How many sending mailboxes already exist?", help: "Optional.", optional: true },
  { id: "infrastructureBudgetAmount", section: "infrastructure_planning", prompt: "What is the infrastructure planning budget ceiling?", help: "Optional. This is not spending approval.", optional: true },
  { id: "infrastructureBudgetCurrency", section: "infrastructure_planning", prompt: "Which currency applies to that budget?", help: "Example: USD.", optional: false, appliesWhen: (answers) => answers.infrastructureBudgetAmount !== undefined },
  { id: "desiredLaunchWindow", section: "infrastructure_planning", prompt: "When would you ideally like to launch?", help: "Optional planning input. It is not an activation deadline or approval.", optional: true },
] as const;
