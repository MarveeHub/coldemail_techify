import { describe, expect, it } from "vitest";
import {
  answerClientQuestionnairePrompt,
  CLIENT_QUESTIONNAIRE_PROMPTS,
  completeClientQuestionnaire,
  createClientQuestionnaireSession,
  nextClientQuestionnairePrompt,
  skipClientQuestionnairePrompt,
  type ClientQuestionnaireSession,
} from "../../scripts/setup/questionnaire/client-flow.ts";
import { QUESTIONNAIRE_QUESTIONS } from "../../scripts/setup/questionnaire/questions.ts";
import type { QuestionnaireAnswers } from "../../scripts/setup/questionnaire/types.ts";
import { GENERATED_AT, syntheticAnswers } from "./questionnaire-fixture.ts";

function promptValues(answers: QuestionnaireAnswers, ids: ReadonlyArray<keyof QuestionnaireAnswers>) {
  return Object.fromEntries(ids
    .filter((id) => answers[id] !== undefined)
    .map((id) => [id, answers[id]])) as Partial<QuestionnaireAnswers>;
}

function completeClientSession(answers: QuestionnaireAnswers): { session: ClientQuestionnaireSession; promptCount: number } {
  let session = createClientQuestionnaireSession();
  let promptCount = 0;
  for (;;) {
    const prompt = nextClientQuestionnairePrompt(session);
    if (!prompt) return { session, promptCount };
    promptCount += 1;
    const values = promptValues(answers, prompt.questionIds);
    session = prompt.optional && Object.keys(values).length === 0
      ? skipClientQuestionnairePrompt(session)
      : answerClientQuestionnairePrompt(session, prompt.id, values);
  }
}

describe("grouped client questionnaire flow", () => {
  it("covers every underlying field exactly once using 22 related prompts", () => {
    const groupedIds = CLIENT_QUESTIONNAIRE_PROMPTS.flatMap(({ questionIds }) => questionIds);
    expect(groupedIds).toHaveLength(QUESTIONNAIRE_QUESTIONS.length);
    expect(new Set(groupedIds).size).toBe(QUESTIONNAIRE_QUESTIONS.length);
    expect(new Set(groupedIds)).toEqual(new Set(QUESTIONNAIRE_QUESTIONS.map(({ id }) => id)));
    expect(CLIENT_QUESTIONNAIRE_PROMPTS).toHaveLength(22);
  });

  it("uses 20 grouped prompts for a typical campaign before welcome and final review", () => {
    const answers = syntheticAnswers({
      revenueRelevant: false,
      revenueMinimumUsd: undefined,
      revenueMaximumUsd: undefined,
      revenueBoundary: undefined,
      personalizationMode: "disabled",
      personalizationFallback: undefined,
      prospectSpecificProvenanceAccepted: undefined,
      infrastructureBudgetAmount: undefined,
      infrastructureBudgetCurrency: undefined,
    });
    const result = completeClientSession(answers);
    expect(result.promptCount).toBe(20);
    expect(completeClientQuestionnaire(result.session, GENERATED_AT)).toMatchObject({
      target_companies: { annual_revenue_usd: null },
      personalization: { mode: "disabled", fallback: null },
    });
  });

  it("retains a captured raw business answer without exposing it as prefilled truth", () => {
    const session = createClientQuestionnaireSession();
    const updated = answerClientQuestionnairePrompt(
      session,
      "public_identity",
      { publicBrandName: "Example Operations", website: "https://example.invalid" },
      "Example Operations\nhttps://example.invalid",
      GENERATED_AT,
    );
    expect(updated.rawAnswers).toEqual([{
      screen_id: "public_identity",
      answer: "Example Operations\nhttps://example.invalid",
      captured_at: GENERATED_AT.toISOString(),
      source: "direct",
    }]);
    expect(session.answers.publicBrandName).toBeUndefined();
  });

  it("keeps internal safety questions out of client-facing wording", () => {
    const text = CLIENT_QUESTIONNAIRE_PROMPTS.map(({ prompt, help }) => `${prompt} ${help}`).join("\n");
    expect(text).not.toMatch(/hold (?:the company )?for review/i);
    expect(text).not.toMatch(/\b(?:provenance|suppression|deployment|runtime|source of truth)\b/i);
    expect(CLIENT_QUESTIONNAIRE_PROMPTS.find(({ id }) => id === "advanced_details")?.optional).toBe(true);
  });

  it("reveals revenue and personalization detail only when selected", () => {
    let session = createClientQuestionnaireSession();
    while (nextClientQuestionnairePrompt(session)?.id !== "revenue_relevance") {
      const prompt = nextClientQuestionnairePrompt(session)!;
      const values = promptValues(syntheticAnswers(), prompt.questionIds);
      session = prompt.optional && Object.keys(values).length === 0
        ? skipClientQuestionnairePrompt(session)
        : answerClientQuestionnairePrompt(session, prompt.id, values);
    }
    session = answerClientQuestionnairePrompt(session, "revenue_relevance", { revenueRelevant: true });
    expect(nextClientQuestionnairePrompt(session)?.id).toBe("revenue_target");
    session = answerClientQuestionnairePrompt(session, "revenue_target", {
      revenueMaximumUsd: 50_000_000,
      revenueBoundary: "approximate",
    });
    while (nextClientQuestionnairePrompt(session)?.id !== "personalization_mode") {
      const prompt = nextClientQuestionnairePrompt(session)!;
      session = prompt.optional
        ? skipClientQuestionnairePrompt(session)
        : answerClientQuestionnairePrompt(session, prompt.id, promptValues(syntheticAnswers(), prompt.questionIds));
    }
    session = answerClientQuestionnairePrompt(session, "personalization_mode", { personalizationMode: "category_level" });
    expect(nextClientQuestionnairePrompt(session)?.id).toBe("personalization_details");
    expect(() => answerClientQuestionnairePrompt(session, "personalization_details", {
      personalizationFallback: "A truthful category observation.",
      prospectSpecificProvenanceAccepted: true,
    })).toThrow("different setup question");
  });

  it("produces the same complete normalized intake as the underlying field contract", () => {
    const answers = syntheticAnswers();
    const { session, promptCount } = completeClientSession(answers);
    expect(promptCount).toBe(22);
    const intake = completeClientQuestionnaire(session, GENERATED_AT);
    expect(intake).toMatchObject({
      business_identity: {
        public_brand_name: "Example Operations",
        sender_full_name: "Alex Morgan",
        sender_role: "Founder",
      },
      target_companies: {
        employee_size: { minimum: 20, maximum: 300, boundary: "approximate" },
        annual_revenue_usd: { minimum: null, maximum: 50_000_000, boundary: "approximate" },
      },
      claims: {
        approved: [{ claim: "The assessment contains five questions.", source: "Approved service outline" }],
        pending: [{ claim: "Most clients finish within one week.", source: null }],
        prohibited: ["Guaranteed results"],
      },
      outreach: {
        sequence_steps: [
          { position: 1, purpose: "Introduce the readiness checklist", delay_days: 0 },
          { position: 2, purpose: "Follow up on the checklist", delay_days: 3 },
        ],
      },
    });
  });

  it("validates grouped boundaries without merging unrelated decisions", () => {
    let session = createClientQuestionnaireSession();
    for (const promptId of ["public_identity", "sender_identity", "offer", "cta"]) {
      const prompt = nextClientQuestionnairePrompt(session)!;
      expect(prompt.id).toBe(promptId);
      session = answerClientQuestionnairePrompt(session, prompt.id, promptValues(syntheticAnswers(), prompt.questionIds));
    }
    expect(nextClientQuestionnairePrompt(session)?.id).toBe("target_market");
    expect(() => answerClientQuestionnairePrompt(session, "target_market", {
      targetRegions: ["United States"],
      targetCompanyTypes: ["Accounting firms"],
      employeePreference: "range",
      employeeMinimum: 300,
      employeeMaximum: 20,
      employeeBoundary: "approximate",
    })).toThrow("minimum cannot exceed");
  });

  it("asks for usable details when an existing outreach setup is said to be available", () => {
    let session = createClientQuestionnaireSession();
    for (;;) {
      const prompt = nextClientQuestionnairePrompt(session)!;
      if (prompt.id === "existing_infrastructure") break;
      const values = promptValues(syntheticAnswers(), prompt.questionIds);
      session = prompt.optional && Object.keys(values).length === 0
        ? skipClientQuestionnairePrompt(session)
        : answerClientQuestionnairePrompt(session, prompt.id, values);
    }
    expect(() => answerClientQuestionnairePrompt(session, "existing_infrastructure", {
      existingInfrastructureStatus: "available",
    })).toThrow("known outreach domain");
  });
});
