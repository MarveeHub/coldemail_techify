import { describe, expect, it } from "vitest";
import { QUESTIONNAIRE_QUESTIONS } from "../../scripts/setup/questionnaire/questions.ts";
import { questionnaireExperienceProfile } from "../../scripts/setup/questionnaire/experience.ts";
import { createQuestionnaireReview } from "../../scripts/setup/questionnaire/review.ts";
import {
  assertValidCampaignIntake,
  normalizeQuestionnaireAnswers,
  QuestionnaireValidationError,
  slugifyCampaignName,
} from "../../scripts/setup/questionnaire/schema.ts";
import {
  answerCurrentQuestion,
  completeQuestionnaire,
  createQuestionnaireSession,
  goBack,
  nextQuestion,
  reviseAnswer,
  skipCurrentQuestion,
} from "../../scripts/setup/questionnaire/session.ts";
import type { QuestionnaireAnswers, QuestionnaireSession } from "../../scripts/setup/questionnaire/types.ts";
import { GENERATED_AT, syntheticAnswers } from "./questionnaire-fixture.ts";

function completeSyntheticSession(answers: QuestionnaireAnswers): QuestionnaireSession {
  let session = createQuestionnaireSession();
  for (const id of [...session.defaulted]) {
    if (answers[id] !== session.answers[id]) session = reviseAnswer(session, id, answers[id]);
  }
  for (;;) {
    const question = nextQuestion(session);
    if (!question) return session;
    const value = answers[question.id];
    session = value === undefined && question.optional
      ? skipCurrentQuestion(session)
      : answerCurrentQuestion(session, question.id, value);
  }
}

describe("business questionnaire", () => {
  it("presents all ten plain-language sections one question at a time", () => {
    const sections = new Set(QUESTIONNAIRE_QUESTIONS.map(({ section }) => section));
    expect(sections).toEqual(new Set([
      "business_identity", "offer", "target_companies", "buyer_roles", "qualification",
      "contact_policy", "claims", "personalization", "outreach", "infrastructure_planning",
    ]));
    expect(nextQuestion(createQuestionnaireSession())).toMatchObject({
      id: "publicBrandName",
      prompt: "What brand name should people see?",
    });
    const clientWording = QUESTIONNAIRE_QUESTIONS.map(({ prompt, help }) => `${prompt} ${help}`).join(" ").toLowerCase();
    for (const term of [
      ["P", "IV"].join(""),
      ["PLAN", " MODE"].join(""),
      ["IMPLEMENT", " MODE"].join(""),
      ["Cod", "ex"].join(""),
    ]) expect(clientWording).not.toContain(term.toLowerCase());
  });

  it("hides conditional detail until relevant and applies only safe defaults", () => {
    const profile = questionnaireExperienceProfile();
    expect(profile).toEqual({
      maximumPossibleQuestions: 49,
      maximumClientFacingPrompts: 22,
      typicalClientFacingPrompts: 20,
      conditionalQuestions: [
        "employeeMinimum", "employeeMaximum", "employeeBoundary",
        "revenueMinimumUsd", "revenueMaximumUsd", "revenueBoundary",
        "personalizationFallback", "prospectSpecificProvenanceAccepted", "infrastructureBudgetCurrency",
      ],
      safeDefaults: {
        priorContactPolicy: "suppress",
        personalizationMode: "disabled",
        abTesting: false,
      },
    });
    const session = createQuestionnaireSession();
    expect(session.answers).toEqual(profile.safeDefaults);
    expect(session.defaulted).toEqual(["priorContactPolicy", "personalizationMode", "abTesting"]);
    expect(QUESTIONNAIRE_QUESTIONS.find(({ id }) => id === "personalizationFallback")?.appliesWhen?.(session.answers)).toBe(false);
    expect(QUESTIONNAIRE_QUESTIONS.find(({ id }) => id === "revenueMaximumUsd")?.appliesWhen?.({ revenueRelevant: false })).toBe(false);
    expect(QUESTIONNAIRE_QUESTIONS.find(({ id }) => id === "infrastructureBudgetCurrency")?.appliesWhen?.({})).toBe(false);
  });

  it("completes a valid synthetic questionnaire and preserves normalized intent", () => {
    const intake = completeQuestionnaire(completeSyntheticSession(syntheticAnswers()), GENERATED_AT);
    expect(intake).toMatchObject({
      schema_version: 2,
      campaign_slug: "example-readiness-outreach",
      generated_at: GENERATED_AT.toISOString(),
      target_companies: {
        employee_size: { minimum: 20, maximum: 300, boundary: "approximate" },
        annual_revenue_usd: { minimum: null, maximum: 50_000_000, boundary: "approximate" },
      },
      buyer_roles: {
        categories: ["Owner", "Operations leader"],
        acceptable_title_variants: ["Co-Owner", "Head of Operations"],
      },
      qualification: {
        conditions: [{
          condition: "Publishes evidence of operating the relevant facility",
          unknown_evidence_policy: "hold",
        }],
      },
      claims: {
        approved: [{ claim: "The assessment contains five questions.", source: "Approved service outline" }],
        pending: [{ claim: "Most clients finish within one week.", source: null }],
        prohibited: ["Guaranteed results"],
      },
      personalization: {
        mode: "prospect_specific",
        provenance_required: true,
        eligibility_gate: false,
      },
    });
    expect(intake.contact_policy.personal_or_free_email_allowed).toBe(false);
    expect(intake.outreach).toMatchObject({
      stop_on_reply: true,
      automatic_winner_selection_authorized: false,
      tracking_authorized: false,
      lead_upload_authorized: false,
      campaign_activation_authorized: false,
      sending_authorized: false,
    });
    expect(intake.infrastructure_planning).toMatchObject({
      planning_only: true,
      spending_authorized: false,
      purchasing_authorized: false,
    });
  });

  it("supports optional omissions and preserves hard boundary choices", () => {
    const answers = syntheticAnswers({
      classificationCodes: undefined,
      employeeMinimum: 50,
      employeeMaximum: undefined,
      employeeBoundary: "hard",
      revenueRelevant: false,
      revenueMinimumUsd: undefined,
      revenueMaximumUsd: undefined,
      revenueBoundary: undefined,
      deliveryModel: undefined,
      expectedMonthlyVolume: undefined,
      existingSendingDomains: undefined,
      existingMailboxCount: undefined,
      existingInfrastructureStatus: "none",
      infrastructureBudgetAmount: undefined,
      infrastructureBudgetCurrency: undefined,
      desiredLaunchWindow: undefined,
    });
    const intake = normalizeQuestionnaireAnswers(answers, GENERATED_AT);
    expect(intake.target_companies).toMatchObject({
      classification_codes: [],
      employee_size: { minimum: 50, maximum: null, boundary: "hard" },
      annual_revenue_usd: null,
    });
    expect(intake.offer.delivery_model).toBeNull();
    expect(intake.infrastructure_planning).toMatchObject({
      expected_monthly_volume: null,
      existing_sending_domains: [],
      existing_mailbox_count: null,
      budget: null,
      desired_launch_window: null,
    });
  });

  it("preserves an explicit no-preference company-size answer", () => {
    const intake = normalizeQuestionnaireAnswers(syntheticAnswers({
      employeePreference: "no_preference",
      employeeMinimum: undefined,
      employeeMaximum: undefined,
      employeeBoundary: undefined,
    }), GENERATED_AT);
    expect(intake.target_companies.employee_size).toBeNull();
  });

  it("validates required and cross-field answers with correctable messages", () => {
    expect(() => normalizeQuestionnaireAnswers(syntheticAnswers({ publicBrandName: "" }), GENERATED_AT))
      .toThrow("Public company or brand name is required");
    expect(() => normalizeQuestionnaireAnswers(syntheticAnswers({ employeeMinimum: 400, employeeMaximum: 100 }), GENERATED_AT))
      .toThrow("Employee target minimum cannot exceed its maximum");
    expect(() => normalizeQuestionnaireAnswers(syntheticAnswers({ revenueRelevant: true, revenueMaximumUsd: undefined }), GENERATED_AT))
      .toThrow("Revenue target needs a minimum or maximum");
    expect(() => normalizeQuestionnaireAnswers(syntheticAnswers({ campaignSlug: "../unsafe" }), GENERATED_AT))
      .toThrow("lowercase letters, numbers, and hyphens");

    let session = createQuestionnaireSession();
    session = answerCurrentQuestion(session, "publicBrandName", "Example Operations");
    expect(() => answerCurrentQuestion(session, "website", "not a website"))
      .toThrow("website such as");
    expect(nextQuestion(session)?.id).toBe("website");
    expect(() => reviseAnswer(
      completeSyntheticSession(syntheticAnswers()),
      "campaignSlug",
      "unsafe/slug",
    )).toThrow("lowercase letters, numbers, and hyphens");
  });

  it("supports disabled, category-level, and provenance-backed prospect personalization", () => {
    const disabled = normalizeQuestionnaireAnswers(syntheticAnswers({
      personalizationMode: "disabled", personalizationFallback: undefined, prospectSpecificProvenanceAccepted: undefined,
    }), GENERATED_AT);
    expect(disabled.personalization).toEqual({
      mode: "disabled", provenance_required: false, fallback: null, eligibility_gate: false,
    });

    const category = normalizeQuestionnaireAnswers(syntheticAnswers({
      personalizationMode: "category_level", prospectSpecificProvenanceAccepted: undefined,
    }), GENERATED_AT);
    expect(category.personalization).toMatchObject({ mode: "category_level", provenance_required: false });

    expect(() => normalizeQuestionnaireAnswers(syntheticAnswers({ prospectSpecificProvenanceAccepted: false }), GENERATED_AT))
      .toThrow("requires retained source evidence");
  });

  it("requires lead-upload authorization to remain explicitly false", () => {
    const missing = normalizeQuestionnaireAnswers(syntheticAnswers(), GENERATED_AT) as unknown as Record<string, unknown>;
    delete (missing.outreach as Record<string, unknown>).lead_upload_authorized;
    expect(() => assertValidCampaignIntake(missing)).toThrow("non-authorization contract");

    const enabled = normalizeQuestionnaireAnswers(syntheticAnswers(), GENERATED_AT) as unknown as Record<string, unknown>;
    (enabled.outreach as Record<string, unknown>).lead_upload_authorized = true;
    expect(() => assertValidCampaignIntake(enabled)).toThrow("non-authorization contract");
  });

  it("creates safe slugs and lets clients go back or revise before review", () => {
    expect(slugifyCampaignName("  Example: North America / 2026! ")).toBe("example-north-america-2026");
    let session = createQuestionnaireSession();
    session = answerCurrentQuestion(session, "publicBrandName", "Example Operations");
    session = answerCurrentQuestion(session, "website", "https://example.invalid");
    const backed = goBack(session);
    expect(backed.question?.id).toBe("website");
    expect(nextQuestion(backed.session)?.id).toBe("website");

    session = answerCurrentQuestion(backed.session, "website", "https://example.test");
    session = reviseAnswer(session, "publicBrandName", "Example Systems");
    expect(session.answers).toMatchObject({ publicBrandName: "Example Systems", website: "https://example.test" });
  });

  it("requires all applicable questions before final review and rejects secret-like answers", () => {
    expect(() => completeQuestionnaire(createQuestionnaireSession(), GENERATED_AT)).toThrow("Please answer or skip");
    const credentialLikeValue = ["Bear", "er ", "this-is-a-synthetic-token-shaped-value-123456"].join("");
    expect(() => normalizeQuestionnaireAnswers(syntheticAnswers({
      offerDescription: credentialLikeValue,
    }), GENERATED_AT)).toThrowError(QuestionnaireValidationError);
  });

  it("shows a non-secret final summary and binds confirmation to the reviewed intake", () => {
    const review = createQuestionnaireReview(syntheticAnswers(), GENERATED_AT);
    expect(review.sections.map(({ title }) => title)).toEqual([
      "Your business", "Your offer", "Companies to reach", "People to contact", "Email plan",
      "Sending plan", "Outreach setup", "Proof and claims", "Safety",
    ]);
    expect(review.sections.flatMap(({ items }) => items).join("\n")).toContain("email sending remain unapproved");
    expect(review.sections.flatMap(({ items }) => items).join("\n")).toContain("More follow-up emails create more total messages");
    expect(review.sections.flatMap(({ items }) => items).join("\n")).toContain("Future prices may differ");
    expect(review.sections.flatMap(({ items }) => items).join("\n")).toContain("non-charging provider-backed price");
    expect(review.sections.flatMap(({ items }) => items).join("\n")).toContain("tax warning");
    expect(review.sections.flatMap(({ items }) => items).join("\n")).toContain("requires three sending addresses per domain");
    expect(review.sections.flatMap(({ items }) => items).join("\n")).toContain("billing connected does not give permission to spend");
    expect(review.sections.flatMap(({ items }) => items).join("\n")).toContain("Lead upload");
    expect(review.confirmationToken).toMatch(/^[a-f0-9]{64}$/);
    expect(review.intake.outreach.lead_upload_authorized).toBe(false);
    expect(createQuestionnaireReview(syntheticAnswers({ desiredCta: "Reply yes." }), GENERATED_AT).confirmationToken)
      .not.toBe(review.confirmationToken);
  });
});

describe("structured targeting reaches the campaign intake contract", () => {
  it("carries region, company type, and a separated employee range with its boundary", () => {
    const intake = normalizeQuestionnaireAnswers(syntheticAnswers({
      targetRegions: ["United States"],
      targetCompanyTypes: ["B2B SaaS companies"],
      employeePreference: "range",
      employeeMinimum: 50,
      employeeMaximum: 500,
      employeeBoundary: "approximate",
    }), GENERATED_AT);
    // Each field the sourcing config is authored from stays separate and typed.
    expect(intake.target_companies.regions).toEqual(["United States"]);
    expect(intake.target_companies.company_types).toEqual(["B2B SaaS companies"]);
    expect(intake.target_companies.employee_size).toEqual({ minimum: 50, maximum: 500, boundary: "approximate" });
    expect(typeof intake.target_companies.employee_size!.minimum).toBe("number");
    expect(typeof intake.target_companies.employee_size!.maximum).toBe("number");
    assertValidCampaignIntake(intake);
  });

  it("keeps a strict employee boundary distinguishable from a rough guide", () => {
    const strict = normalizeQuestionnaireAnswers(syntheticAnswers({
      employeePreference: "range", employeeMinimum: 50, employeeMaximum: 500, employeeBoundary: "hard",
    }), GENERATED_AT);
    expect(strict.target_companies.employee_size!.boundary).toBe("hard");
    const rough = normalizeQuestionnaireAnswers(syntheticAnswers({
      employeePreference: "range", employeeMinimum: 50, employeeMaximum: 500, employeeBoundary: "approximate",
    }), GENERATED_AT);
    expect(rough.target_companies.employee_size!.boundary).toBe("approximate");
  });
});
