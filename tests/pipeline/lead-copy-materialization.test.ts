import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { isOperationallyDeployable, type OperationalDeployabilityInput } from "../../convex/model";
import {
  materializeLeadCopy,
  parseLeadVariableContract,
  renderLeadCopy,
  type LeadCopyInput,
  type PersonalizationInput,
} from "../../pipeline/src/lead-copy-materialization";
import { TEST_CAMPAIGN_DIRECTORY } from "../fixtures/campaign";

const NOW = 1_800_000_000_000;
const FALLBACK = "Many growing operations teams are trying to improve their processes without creating another internal project.";
const STRONG_LINE = "The company site documents a distributed production team.";

const operationalBase: OperationalDeployabilityInput = {
  qualificationStatus: "qualified_cui_unknown",
  verificationStatus: "safe",
  suppressed: false,
  employmentValidationStatus: "confirmed",
  currentCompanyRequalificationRequired: false,
  approvedCompanyDomains: [{ domain: "example.com" }],
  normalizedEmail: "alex@example.com",
  verificationExpiresAt: NOW + 1,
};

const approvedPersonalization: PersonalizationInput = {
  status: "approved",
  line: STRONG_LINE,
  basis: "prospect_specific",
  provenanceKey: "research:company-site",
  sourceUrl: "https://example.com/capabilities",
  sourcedAt: NOW,
};

async function contract() {
  const value = JSON.parse(await readFile(`${TEST_CAMPAIGN_DIRECTORY}/copy/instantly-variables.json`, "utf8"));
  return parseLeadVariableContract(value);
}

function input(overrides: Partial<LeadCopyInput> = {}, eligibility: Partial<OperationalDeployabilityInput> = {}): LeadCopyInput {
  return {
    dataDeployable: isOperationallyDeployable({ ...operationalBase, ...eligibility }, NOW),
    qualificationStatus: (eligibility.qualificationStatus ?? operationalBase.qualificationStatus),
    firstName: "Alex",
    firstNameTrusted: true,
    ...overrides,
  };
}

describe("optional personalization and greeting materialization", () => {
  it("A: keeps a qualified, verified lead eligible and uses approved sourced personalization", async () => {
    const result = materializeLeadCopy(input({ personalization: approvedPersonalization }), await contract());
    expect(result).toMatchObject({ eligible: true, qualificationStatus: "qualified_cui_unknown", personalizationStatus: "prospect_specific" });
    expect(result.variables).toEqual({ greeting: "Hi Alex,", personalization: STRONG_LINE, personalizationBasis: "prospect_specific" });
  });

  it("B: keeps a named lead eligible and uses the category fallback when personalization is absent", async () => {
    const result = materializeLeadCopy(input(), await contract());
    expect(result).toMatchObject({ eligible: true, qualificationStatus: "qualified_cui_unknown", personalizationStatus: "category_fallback" });
    expect(result.variables).toEqual({ greeting: "Hi Alex,", personalization: FALLBACK, personalizationBasis: "category" });
  });

  it("C: uses Hello with valid personalization when the first name is missing", async () => {
    const result = materializeLeadCopy(input({ firstName: undefined, firstNameTrusted: false, personalization: approvedPersonalization }), await contract());
    expect(result.eligible).toBe(true);
    expect(result.variables).toMatchObject({ greeting: "Hello,", personalization: STRONG_LINE });
  });

  it("D: uses both safe fallbacks without changing eligibility", async () => {
    const result = materializeLeadCopy(input({ firstName: "", firstNameTrusted: false }), await contract());
    expect(result).toMatchObject({ eligible: true, qualificationStatus: "qualified_cui_unknown", personalizationStatus: "category_fallback" });
    expect(result.variables).toEqual({ greeting: "Hello,", personalization: FALLBACK, personalizationBasis: "category" });
  });

  it("E: rejects weak or untrusted personalization without downgrading the lead", async () => {
    for (const personalization of [
      { ...approvedPersonalization, status: "weak" as const },
      { ...approvedPersonalization, status: "unsafe" as const },
      { ...approvedPersonalization, sourceUrl: undefined },
    ]) {
      const result = materializeLeadCopy(input({ personalization }), await contract());
      expect(result).toMatchObject({ eligible: true, qualificationStatus: "qualified_cui_unknown", personalizationStatus: "category_fallback" });
      expect(result.variables.personalization).toBe(FALLBACK);
    }
  });

  it.each(["disabled", "error", "unavailable"] as const)(
    "F: %s personalization falls back without changing qualification",
    async (status) => {
      const result = materializeLeadCopy(input({ personalization: { status } }), await contract());
      expect(result).toMatchObject({ eligible: true, qualificationStatus: "qualified_cui_unknown", personalizationStatus: "category_fallback" });
      expect(result.variables.personalization).toBe(FALLBACK);
    },
  );

  it("G: unresolved identity or employment remains blocked even though fallback copy exists", async () => {
    for (const eligibility of [
      { employmentValidationStatus: "unresolved" as const },
      { currentCompanyRequalificationRequired: true },
      { qualificationStatus: "insufficient_evidence" as const },
    ]) {
      const result = materializeLeadCopy(input({}, eligibility), await contract());
      expect(result.eligible).toBe(false);
      expect(result.variables.personalization).toBe(FALLBACK);
    }
  });

  it("H: an invalid email remains blocked", async () => {
    expect(materializeLeadCopy(input({}, { verificationStatus: "invalid" }), await contract()).eligible).toBe(false);
  });

  it("I: a personal or wrong-company email remains blocked by the approved-domain gate", async () => {
    expect(materializeLeadCopy(input({}, { normalizedEmail: "alex@gmail.com" }), await contract()).eligible).toBe(false);
  });

  it("J: suppression or unsubscribe remains blocked", async () => {
    expect(materializeLeadCopy(input({}, { suppressed: true }), await contract()).eligible).toBe(false);
  });

  it("K: a missing or untrusted first name alone does not disqualify or route to review", async () => {
    const result = materializeLeadCopy(input({ firstName: undefined, firstNameTrusted: false, personalization: approvedPersonalization }), await contract());
    expect(result).toMatchObject({ eligible: true, qualificationStatus: "qualified_cui_unknown" });
    expect(result.variables.greeting).toBe("Hello,");
  });

  it("L: missing personalization alone does not disqualify or route to review", async () => {
    const result = materializeLeadCopy(input(), await contract());
    expect(result).toMatchObject({ eligible: true, qualificationStatus: "qualified_cui_unknown", personalizationStatus: "category_fallback" });
  });

  it("renders the canonical Pitch naturally with either approved values or both fallbacks", async () => {
    const sequence = (await readFile(`${TEST_CAMPAIGN_DIRECTORY}/copy/sequence.md`, "utf8")).replace(/\r\n?/g, "\n");
    const pitch = sequence.split("## Email 1: Pitch", 2)[1].split("### Body", 2)[1].split("## Email 2: Nudge", 2)[0].trim();
    const approved = renderLeadCopy(pitch, materializeLeadCopy(input({ personalization: approvedPersonalization }), await contract()).variables);
    const fallback = renderLeadCopy(pitch, materializeLeadCopy(input({ firstName: undefined, firstNameTrusted: false }), await contract()).variables);
    expect(approved).toContain(`Hi Alex,\n\n${STRONG_LINE}`);
    expect(fallback).toContain(`Hello,\n\n${FALLBACK}`);
    for (const rendered of [approved, fallback]) {
      expect(rendered).not.toMatch(/{{[^{}]+}}|Hi there|\n\n\n/);
      expect(rendered.match(new RegExp(FALLBACK.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))?.length ?? 0).toBeLessThanOrEqual(1);
    }
  });
});
