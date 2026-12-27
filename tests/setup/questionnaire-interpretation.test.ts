import { describe, expect, it } from "vitest";
import {
  classifyObviousClientMessage,
  interpretEmployeePreferenceText,
  interpretRevenuePreferenceText,
  interpretTargetCompanyText,
  missingRequiredClientInformation,
  NATURAL_LANGUAGE_INTERPRETATION_CONTRACT,
  resolveTargetRegions,
  SETUP_REASSURANCE,
} from "../../scripts/setup/questionnaire/interpretation.ts";
import { createQuestionnaireReview } from "../../scripts/setup/questionnaire/review.ts";
import { syntheticAnswers, GENERATED_AT } from "./questionnaire-fixture.ts";

describe("plain-language questionnaire interpretation", () => {
  it("works without an AI credential and makes no promise of perfect interpretation", () => {
    expect(NATURAL_LANGUAGE_INTERPRETATION_CONTRACT).toMatchObject({
      requiresAiCredential: false,
      retainsRawAnswers: true,
      inventsMissingFacts: false,
      confirmsBeforeTruth: true,
    });
    expect(SETUP_REASSURANCE).toContain("don't need to know any technical terms");
    expect(SETUP_REASSURANCE).toContain("ask if anything important is unclear");
  });

  it("conservatively extracts an explicit target and leaves revenue missing", () => {
    const result = interpretTargetCompanyText("US accounting firms with around 20-200 staff.");
    expect(result.values).toEqual({
      targetRegions: ["United States"],
      targetCompanyTypes: ["accounting firms"],
      employeePreference: "range",
      employeeMinimum: 20,
      employeeMaximum: 200,
      employeeBoundary: "approximate",
    });
    expect(result.needsFollowUp).toEqual([]);
    expect(result.values.revenueRelevant).toBeUndefined();
  });

  it("preserves the exact human-test target and treats the assumed size as approximate", () => {
    const raw = [
      "doctors and dentists in the usa. regular sized ones, that have between 2-5",
      "rotating reception staff. i assume total staff, including doctors, would be max 20",
      "minimum 10",
    ].join("\n");
    const result = interpretTargetCompanyText(raw);
    expect(result.rawAnswer).toBe(raw);
    expect(result.values).toEqual({
      targetRegions: ["United States"],
      targetCompanyTypes: [
        "Medical practices with 2-5 rotating reception staff",
        "Dental practices with 2-5 rotating reception staff",
      ],
      employeePreference: "range",
      employeeMinimum: 10,
      employeeMaximum: 20,
      employeeBoundary: "approximate",
    });
    expect(result.needsFollowUp).toEqual([]);
  });

  it.each([
    "around 10-20 employees",
    "roughly 10 to 20",
    "probably 10-20 people",
  ])("uses the supported approximate boundary for %s", (raw) => {
    expect(interpretEmployeePreferenceText(raw).values).toMatchObject({
      employeePreference: "range",
      employeeMinimum: 10,
      employeeMaximum: 20,
      employeeBoundary: "approximate",
    });
  });

  it("collapses repeated spaces when normalizing a target company description", () => {
    expect(interpretTargetCompanyText("US Independent  home-services companies with around 20-200 staff.").values)
      .toMatchObject({ targetCompanyTypes: ["Independent home-services companies"] });
  });

  it("does not invent a size range from an ambiguous phrase", () => {
    const result = interpretEmployeePreferenceText("Medium-sized companies");
    expect(result.values).toEqual({});
    expect(result.facts).toEqual([{ label: "Employee size", status: "ambiguous" }]);
  });

  it("accepts explicit no-preference answers", () => {
    expect(interpretEmployeePreferenceText("no preference").values).toEqual({ employeePreference: "no_preference" });
    expect(interpretRevenuePreferenceText("Revenue doesn't matter.").values).toEqual({ revenueRelevant: false });
  });

  it("parses clear revenue ranges as an approximate preference unless strict is explicit", () => {
    const result = interpretRevenuePreferenceText("$2M-$20M");
    expect(result.values).toMatchObject({
      revenueRelevant: true,
      revenueMinimumUsd: 2_000_000,
      revenueMaximumUsd: 20_000_000,
      revenueBoundary: "approximate",
    });
    expect(result.needsFollowUp).toEqual([]);
  });

  it.each([
    ["100-200k", 100_000, 200_000],
    ["100 000 - 200 000", 100_000, 200_000],
    ["$100k-$200k", 100_000, 200_000],
    ["2m-20m", 2_000_000, 20_000_000],
    ["$2M-$20M", 2_000_000, 20_000_000],
  ])("normalizes the obvious revenue format %s", (raw, minimum, maximum) => {
    const result = interpretRevenuePreferenceText(raw);
    expect(result.rawAnswer).toBe(raw);
    expect(result.values).toMatchObject({
      revenueRelevant: true,
      revenueMinimumUsd: minimum,
      revenueMaximumUsd: maximum,
      revenueBoundary: "approximate",
    });
    expect(result.needsFollowUp).toEqual([]);
  });

  it("does not guess an unclear unsuffixed revenue range", () => {
    for (const raw of ["over $500K", "generating >500K / rough guide", "$500k+", "at least 500,000"]) {
      const open = interpretRevenuePreferenceText(raw);
      expect(open.values).toEqual({ revenueRelevant: true, revenueMinimumUsd: 500_000, revenueBoundary: "approximate" });
      expect(open.needsFollowUp).toEqual([]);
    }
    expect(interpretRevenuePreferenceText("over $2M, strict").values).toMatchObject({ revenueMinimumUsd: 2_000_000, revenueBoundary: "hard" });
    expect(interpretRevenuePreferenceText("over 50").needsFollowUp).toEqual(["Yearly revenue"]);
    expect(interpretRevenuePreferenceText("100-200")).toMatchObject({
      values: {},
      needsFollowUp: ["Yearly revenue"],
    });
  });

  it("classifies only obvious help and control messages as a fail-safe", () => {
    expect(classifyObviousClientMessage("what do you mean?")).toBe("help");
    expect(classifyObviousClientMessage("what do you mean how do we deliver it?")).toBe("help");
    expect(classifyObviousClientMessage("can you explain this another way?")).toBe("help");
    expect(classifyObviousClientMessage("pause for now")).toBe("pause");
    expect(classifyObviousClientMessage("continue my setup")).toBe("resume");
    expect(classifyObviousClientMessage("I'm not sure")).toBe("uncertain");
    expect(classifyObviousClientMessage("I'm not sure", "existing_infrastructure")).toBe("answer");
    expect(classifyObviousClientMessage("We sell consulting services")).toBe("answer");
  });

  it("lists required missing facts and accepts employee no preference", () => {
    const answers = syntheticAnswers({ employeePreference: "no_preference", employeeMinimum: undefined, employeeMaximum: undefined, employeeBoundary: undefined });
    expect(missingRequiredClientInformation(answers)).toEqual([]);
    expect(missingRequiredClientInformation({})).toContain("public brand name");
    expect(missingRequiredClientInformation({})).toContain("monthly outreach volume");
  });

  it("distinguishes an explicit none from a missing imported answer", () => {
    const answers = syntheticAnswers({ companyExclusions: [], approvedClaims: [], pendingClaims: [], prohibitedClaims: [] });
    expect(missingRequiredClientInformation(answers)).toEqual(expect.arrayContaining([
      "company exclusions or an explicit none",
      "approved proof or an explicit none",
      "proof that is not ready or an explicit none",
      "claims never to use or an explicit none",
    ]));
    expect(missingRequiredClientInformation(answers, [
      { field_id: "companyExclusions", status: "explicitly_none", source: "direct" },
      { field_id: "approvedClaims", status: "explicitly_none", source: "direct" },
      { field_id: "pendingClaims", status: "explicitly_none", source: "direct" },
      { field_id: "prohibitedClaims", status: "explicitly_none", source: "direct" },
    ])).toEqual([]);
  });

  it("retains confirmed raw answers in the generated non-secret intake", () => {
    const review = createQuestionnaireReview(syntheticAnswers(), GENERATED_AT, [{
      screen_id: "target_market",
      answer: "US accounting firms with around 20-200 staff.",
      captured_at: GENERATED_AT.toISOString(),
      source: "direct",
    }]);
    expect(review.intake.client_context?.raw_answers).toEqual([{
      screen_id: "target_market",
      answer: "US accounting firms with around 20-200 staff.",
      captured_at: GENERATED_AT.toISOString(),
      source: "direct",
    }]);
  });

  it("rejects credential-like content in retained raw answers", () => {
    expect(() => createQuestionnaireReview(syntheticAnswers(), GENERATED_AT, [{
      screen_id: "offer",
      answer: ["Bear", "er ", "synthetic-token-shaped-value-1234567890"].join(""),
      captured_at: GENERATED_AT.toISOString(),
      source: "direct",
    }])).toThrow("credential-like value");
  });
});

describe("region resolution for document import", () => {
  it("confirms only when the whole value is accounted for by supported regions", () => {
    expect(resolveTargetRegions("United States")).toEqual({ regions: ["United States"], fullyResolved: true });
    expect(resolveTargetRegions("United States and Canada"))
      .toEqual({ regions: ["United States", "Canada"], fullyResolved: true });
    expect(resolveTargetRegions("US, UK and Canada").fullyResolved).toBe(true);
    // The longer US form is matched by its shorter alternative first, leaving a tail behind.
    expect(resolveTargetRegions("United States of America").fullyResolved).toBe(true);
  });

  it("refuses to narrow a partly understood value, and never confirms with no region at all", () => {
    const partial = resolveTargetRegions("United States and English-speaking markets");
    expect(partial.regions).toEqual(["United States"]);
    expect(partial.fullyResolved).toBe(false);
    expect(resolveTargetRegions("Global")).toEqual({ regions: [], fullyResolved: false });
    expect(resolveTargetRegions("Nordics")).toEqual({ regions: [], fullyResolved: false });
  });

  it("is total, so an empty value never throws into a caller with no validation path", () => {
    expect(resolveTargetRegions("")).toEqual({ regions: [], fullyResolved: false });
    expect(resolveTargetRegions("   ")).toEqual({ regions: [], fullyResolved: false });
  });
});

describe("structured targeting stays separated from the company type", () => {
  it("keeps region, company type, and employee range apart for a comma-separated answer", () => {
    const result = interpretTargetCompanyText("United States, B2B SaaS companies, 50-500 employees");
    expect(result.values.targetRegions).toEqual(["United States"]);
    expect(result.values.targetCompanyTypes).toEqual(["B2B SaaS companies"]);
    expect(result.values.employeePreference).toBe("range");
    expect(result.values.employeeMinimum).toBe(50);
    expect(result.values.employeeMaximum).toBe(500);
    // The size the interpreter already read must not also live inside the company type.
    expect(JSON.stringify(result.values.targetCompanyTypes)).not.toContain("50");
    expect(JSON.stringify(result.values.targetCompanyTypes)).not.toContain("employees");
    // Nor may a region token leak into it.
    expect(JSON.stringify(result.values.targetCompanyTypes)).not.toMatch(/United States|\bUS\b/i);
    // The boundary is genuinely unknown here, so it is asked rather than assumed.
    expect(result.values.employeeBoundary).toBeUndefined();
    expect(result.needsFollowUp).toContain("How closely to follow the employee range");
  });

  it("strips the size clause however it is joined, and leaves nothing behind when only a size is given", () => {
    for (const [raw, expected] of [
      ["UK fintech startups, 10-50 employees", ["fintech startups"]],
      ["US B2B SaaS companies, 50-500 staff", ["B2B SaaS companies"]],
      ["accounting firms, 20 to 200 people", ["accounting firms"]],
      ["United States and Canada, accounting firms, 20-200 employees", ["accounting firms"]],
    ] as Array<[string, string[]]>) {
      expect(interpretTargetCompanyText(raw).values.targetCompanyTypes).toEqual(expected);
    }
    // A bare size is a size, never a company category.
    const sizeOnly = interpretTargetCompanyText("50-500 employees");
    expect(sizeOnly.values.targetCompanyTypes).toBeUndefined();
    expect(sizeOnly.values.employeeMinimum).toBe(50);
    expect(sizeOnly.values.employeeMaximum).toBe(500);
  });

  it("preserves every previously supported wording", () => {
    const withClause = interpretTargetCompanyText("US accounting firms with around 20-200 staff.");
    expect(withClause.values).toMatchObject({
      targetRegions: ["United States"], targetCompanyTypes: ["accounting firms"],
      employeeMinimum: 20, employeeMaximum: 200, employeeBoundary: "approximate",
    });
    expect(interpretTargetCompanyText("US Independent  home-services companies with around 20-200 staff.").values
      .targetCompanyTypes).toEqual(["Independent home-services companies"]);
    expect(interpretTargetCompanyText("Canada manufacturing firms with 100 to 900 people").values
      .targetCompanyTypes).toEqual(["manufacturing firms"]);
    expect(interpretTargetCompanyText("DACH logistics providers").values)
      .toMatchObject({ targetRegions: ["DACH"], targetCompanyTypes: ["logistics providers"] });
    expect(interpretTargetCompanyText("B2B SaaS companies").values.targetCompanyTypes).toEqual(["B2B SaaS companies"]);
    // The named-practice path is untouched and keeps its own qualifier.
    expect(interpretTargetCompanyText(
      "doctors and dentists in the usa. regular sized ones, that have between 2-5 rotating reception staff."
      + " i assume total staff, including doctors, would be max 20 minimum 10").values.targetCompanyTypes)
      .toEqual(["Medical practices with 2-5 rotating reception staff", "Dental practices with 2-5 rotating reception staff"]);
  });

  it("still refuses to resolve a partly understood region, so the brief wording stays clarify-only", () => {
    expect(resolveTargetRegions("United States and English-speaking markets").fullyResolved).toBe(false);
    expect(interpretTargetCompanyText("United States, B2B SaaS companies, 50-500 employees").values.targetRegions)
      .toEqual(["United States"]);
  });
});
