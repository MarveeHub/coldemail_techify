import { describe, expect, it } from "vitest";
import {
  BoundedSourcingContractError,
  HARVEST_PROFILE_MODE_NO_EMAIL,
  HARVEST_PROFILE_MODE_WITH_EMAIL,
  PROVIDER_MINIMUM_CHARGE_USD,
  assertCostCeilingMeetsProviderMinimum,
  boundedRequestCount,
  buildEmploymentActorInput,
  buildEnrichmentActorInput,
  buildSourceActorInput,
  buildVerificationActorInput,
  providerAffordableUnits,
  providerBillablePrimaryEvents,
  providerEstimatedCostUsd,
  providerStartPriceUsd,
  validateSourceSearchCriteria,
} from "../../pipeline/src/bounded-sourcing-contracts";

/**
 * The provider inputs the release audit found undeclared.
 *
 * The specific hazards these pin down: the source Actor's own default asks for 100,000
 * leads, so an unset volume is not a small call; and the employment Actor's mode is a
 * literal enum string whose two values differ in price by two and a half times, with an
 * internal alias in the repository that the provider does not accept at all.
 */

function criteria(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contact_job_title: ["owner", "president", "general manager"],
    company_keywords: ["manufacturing", "machine shop"],
    size: ["21-50", "51-100"],
    min_revenue: "1M",
    max_revenue: "50M",
    ...overrides,
  };
}

function expectCode(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(BoundedSourcingContractError);
    expect((error as BoundedSourcingContractError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code} to be thrown`);
}

describe("source Actor input", () => {
  it("validates a filter-only agency search without a company list", () => {
    const criteria = validateSourceSearchCriteria({
      contact_job_title: ["Owner", "Founder", "Co-Founder", "CEO", "President", "Partner",
        "Managing Partner", "Managing Director", "Principal", "COO", "Chief Operating Officer"],
      contact_location: ["united states"],
      company_industry: ["marketing & advertising"],
      size: ["1-10", "11-20", "21-50"],
    });
    expect(criteria.company_domain).toBeUndefined();
    expect(criteria.company_industry).toEqual(["marketing & advertising"]);
    expect(criteria.contact_job_title).toContain("COO");
    expect(criteria.seniority_level).toBeUndefined();
    expect(buildSourceActorInput({ criteria, fetchCount: 100 })).toMatchObject({ fetch_count: 100 });
  });

  it("always sets an explicit bounded volume", () => {
    const input = buildSourceActorInput({ criteria: criteria(), fetchCount: 250 });
    expect(input.fetch_count).toBe(250);
    expect(input).toMatchObject({ contact_job_title: ["owner", "president", "general manager"] });
  });

  it("can never fall back to the provider's own default volume", () => {
    // The live default is 100000. There is no path that omits the field or inherits it.
    for (const fetchCount of [0, -1, 1.5, Number.NaN]) {
      expectCode(() => buildSourceActorInput({ criteria: criteria(), fetchCount }), "source_fetch_count_invalid");
    }
    const input = buildSourceActorInput({ criteria: criteria(), fetchCount: 1 });
    expect(Object.prototype.hasOwnProperty.call(input, "fetch_count")).toBe(true);
    expect(input.fetch_count).toBe(1);
  });

  it("refuses saved criteria that try to set the volume themselves", () => {
    // A stored volume would compete with the approved allowance, and the allowance must win.
    expectCode(() => validateSourceSearchCriteria(criteria({ fetch_count: 100_000 })), "source_criteria_declares_volume");
    expectCode(() => validateSourceSearchCriteria(criteria({ file_name: "Prospects" })), "source_criteria_declares_volume");
  });

  it("refuses a field the pinned build does not accept", () => {
    expectCode(() => validateSourceSearchCriteria(criteria({ invented_filter: ["x"] })), "source_criteria_unknown_field");
  });

  it("refuses a revenue value outside the build's own list", () => {
    expectCode(() => validateSourceSearchCriteria(criteria({ min_revenue: "2M" })), "source_criteria_revenue_invalid");
    expectCode(() => validateSourceSearchCriteria(criteria({ max_revenue: 50 })), "source_criteria_revenue_invalid");
  });

  it("refuses values outside every enum-backed CodeCrafter filter", () => {
    expectCode(() => validateSourceSearchCriteria(criteria({ seniority_level: ["Chief Wizard"] })),
      "source_criteria_enum_invalid");
    expectCode(() => validateSourceSearchCriteria(criteria({ functional_level: ["revenue_magic"] })),
      "source_criteria_enum_invalid");
    expectCode(() => validateSourceSearchCriteria(criteria({ contact_location: ["Atlantis"] })),
      "source_criteria_enum_invalid");
    expectCode(() => validateSourceSearchCriteria(criteria({ email_status: ["maybe"] })),
      "source_criteria_enum_invalid");
    expectCode(() => validateSourceSearchCriteria(criteria({ size: ["51 to 100"] })),
      "source_criteria_enum_invalid");
    expectCode(() => validateSourceSearchCriteria(criteria({ company_industry: ["magic"] })),
      "source_criteria_enum_invalid");
    expectCode(() => validateSourceSearchCriteria(criteria({ funding: ["series_z"] })),
      "source_criteria_enum_invalid");
  });

  it("accepts exact values from the reviewed pinned CodeCrafter schema", () => {
    expect(validateSourceSearchCriteria(criteria({
      seniority_level: ["owner"],
      functional_level: ["operations"],
      contact_location: ["united states"],
      email_status: ["validated"],
      size: ["51-100"],
      company_industry: ["defense & space"],
      funding: ["private_equity_round"],
    }))).toMatchObject({ size: ["51-100"], company_industry: ["defense & space"] });
  });

  it("refuses empty criteria, which would search for everyone", () => {
    expectCode(() => validateSourceSearchCriteria({}), "source_criteria_empty");
    expectCode(() => validateSourceSearchCriteria(criteria({ contact_job_title: [] })), "source_criteria_list_invalid");
  });
});

describe("employment Actor input", () => {
  it("uses the exact live mode string the provider accepts", () => {
    const input = buildEmploymentActorInput({
      profileUrls: ["https://www.linkedin.com/in/example-person"],
    });
    expect(input.profileScraperMode).toBe("Profile details no email ($4 per 1k)");
    expect(input.urls).toEqual(["https://www.linkedin.com/in/example-person"]);
    // Never the internal alias the repository used to carry, which the provider rejects.
    expect(input.profileScraperMode).not.toBe("profile_details_no_email");
  });

  it("cannot be talked into the more expensive mode", () => {
    expectCode(
      () => buildEmploymentActorInput({
        profileUrls: ["https://www.linkedin.com/in/example-person"],
        mode: HARVEST_PROFILE_MODE_WITH_EMAIL,
      }),
      "employment_mode_not_approved",
    );
    expectCode(
      () => buildEmploymentActorInput({
        profileUrls: ["https://www.linkedin.com/in/example-person"],
        mode: "profile_details_no_email",
      }),
      "employment_mode_not_approved",
    );
    // Only the exact approved literal passes.
    expect(buildEmploymentActorInput({
      profileUrls: ["https://www.linkedin.com/in/example-person"],
      mode: HARVEST_PROFILE_MODE_NO_EMAIL,
    }).profileScraperMode).toBe(HARVEST_PROFILE_MODE_NO_EMAIL);
  });

  it("batches every profile into one call rather than one call per person", () => {
    const urls = Array.from({ length: 25 }, (_, index) => `https://www.linkedin.com/in/person-${index}`);
    expect(buildEmploymentActorInput({ profileUrls: urls }).urls).toHaveLength(25);
  });

  it("refuses a profile that is not a usable profile URL", () => {
    expectCode(() => buildEmploymentActorInput({ profileUrls: ["not-a-url"] }), "employment_profile_url_invalid");
    expectCode(() => buildEmploymentActorInput({ profileUrls: [] }), "employment_no_profiles");
  });
});

describe("enrichment and verification inputs", () => {
  it("batches missing-email profiles into one Harvest email-search call", () => {
    const input = buildEnrichmentActorInput({
      profileUrls: ["https://www.linkedin.com/in/alex-stone", "https://www.linkedin.com/in/jo-fields"],
    });
    expect(input).toEqual({
      profileScraperMode: HARVEST_PROFILE_MODE_WITH_EMAIL,
      urls: ["https://www.linkedin.com/in/alex-stone", "https://www.linkedin.com/in/jo-fields"],
    });
  });

  it("refuses invalid, duplicate, and absent profile URLs", () => {
    expectCode(() => buildEnrichmentActorInput({ profileUrls: ["not-a-url"] }), "enrichment_profile_url_invalid");
    expectCode(() => buildEnrichmentActorInput({ profileUrls: ["https://www.linkedin.com/in/alex", "https://www.linkedin.com/in/alex"] }),
      "enrichment_profile_url_invalid");
    expectCode(() => buildEnrichmentActorInput({ profileUrls: [] }), "enrichment_no_profiles");
  });

  it("verifies a whole batch at the reviewed settings", () => {
    expect(buildVerificationActorInput({ emails: ["A@Example.com", "b@example.com"] })).toEqual({
      emails: ["a@example.com", "b@example.com"],
    });
    expect(buildVerificationActorInput({ actorId: "account56/email-verifier", emails: ["A@Example.com"] })).toEqual({
      emails: ["a@example.com"],
    });
  });

  it("refuses a duplicated or unusable email in a verification batch", () => {
    expectCode(() => buildVerificationActorInput({ emails: ["a@example.com", "A@example.com"] }),
      "verification_email_duplicated");
    expectCode(() => buildVerificationActorInput({ emails: ["not-an-email"] }), "verification_email_invalid");
    expectCode(() => buildVerificationActorInput({ emails: [] }), "verification_no_emails");
  });
});

describe("provider minimum charge", () => {
  it("knows the source Actor's own floor", () => {
    expect(PROVIDER_MINIMUM_CHARGE_USD["code_crafter/leads-finder"]).toBe(0.5);
    expect(PROVIDER_MINIMUM_CHARGE_USD["account56/email-verifier"]).toBe(0.5);
  });

  it("refuses a per-call ceiling the provider would reject, with a reason", () => {
    // The provider's refusal says nothing useful, so this has to be caught first.
    try {
      assertCostCeilingMeetsProviderMinimum("code_crafter/leads-finder", 0.25);
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(BoundedSourcingContractError);
      expect((error as Error).message).toContain("$0.50");
      expect((error as Error).message).toContain("approve");
    }
  });

  it("accepts a ceiling at or above the floor, and ignores Actors with no floor", () => {
    expect(() => assertCostCeilingMeetsProviderMinimum("code_crafter/leads-finder", 0.5)).not.toThrow();
    expect(() => assertCostCeilingMeetsProviderMinimum("account56/email-verifier", 0.05)).toThrow();
    expect(() => assertCostCeilingMeetsProviderMinimum("account56/email-verifier", 0.5)).not.toThrow();
    expect(() => assertCostCeilingMeetsProviderMinimum("harvestapi/linkedin-profile-scraper", 0.01)).not.toThrow();
  });
});

describe("reviewed provider pricing", () => {
  it("counts only decisive Million Verifier outcomes for billing settlement", () => {
    expect(providerBillablePrimaryEvents("account56/email-verifier", [
      { result: "ok" }, { result: "invalid" }, { result: "disposable" },
      { result: "catch_all" }, { result: "unknown" }, { result: "error" },
    ])).toBe(3);
  });
  it("includes one-time start events in estimates", () => {
    expect(providerEstimatedCostUsd("code_crafter/leads-finder", 0.5, 100)).toBeCloseTo(0.22);
    expect(providerEstimatedCostUsd("harvestapi/linkedin-profile-scraper", 1, 10)).toBeCloseTo(0.04);
    expect(providerEstimatedCostUsd("harvestapi/linkedin-profile-scraper", 1, 10, "email_enrichment")).toBeCloseTo(0.10);
    expect(providerEstimatedCostUsd("account56/email-verifier", 1, 1)).toBeCloseTo(0.0011);
    expect(providerEstimatedCostUsd("account56/email-verifier", 0.5, 5)).toBeCloseTo(0.0051);
    expect(providerStartPriceUsd("harvestapi/linkedin-profile-scraper")).toBe(0);
  });

  it("uses the same Million price across account tiers", () => {
    expect(providerAffordableUnits("account56/email-verifier", 1, 200)).toBe(200);
    expect(providerEstimatedCostUsd("account56/email-verifier", 0.5, 100)).toBeCloseTo(0.1001);
    expect(providerAffordableUnits("account56/email-verifier", 0.5, 100)).toBe(100);
    expect(providerAffordableUnits("code_crafter/leads-finder", 0.5, 200)).toBe(200);
    expect(providerAffordableUnits("harvestapi/linkedin-profile-scraper", 1, 200, "email_enrichment")).toBe(100);
  });
});

describe("bounded request sizing", () => {
  it("takes the smallest of what is wanted, what the call allows, and what is left", () => {
    expect(boundedRequestCount({
      stage: "source_leads", wanted: 500, providerMaxRecords: 400, remainingCandidates: 120,
    })).toBe(120);
    expect(boundedRequestCount({
      stage: "source_leads", wanted: 50, providerMaxRecords: 400, remainingCandidates: 120,
    })).toBe(50);
    expect(boundedRequestCount({
      stage: "source_leads", wanted: 500, providerMaxRecords: 100, remainingCandidates: 120,
    })).toBe(100);
  });

  it("returns nothing when the campaign allowance is used up", () => {
    expect(boundedRequestCount({
      stage: "source_leads", wanted: 500, providerMaxRecords: 400, remainingCandidates: 0,
    })).toBe(0);
  });

  it("refuses a bound that is not a usable whole number", () => {
    expectCode(() => boundedRequestCount({
      stage: "source_leads", wanted: 1.5, providerMaxRecords: 400, remainingCandidates: 10,
    }), "bounded_request_count_invalid");
    expectCode(() => boundedRequestCount({
      stage: "source_leads", wanted: 10, providerMaxRecords: 400, remainingCandidates: -1,
    }), "bounded_request_count_invalid");
  });
});
