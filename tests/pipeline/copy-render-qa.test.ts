import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertCopyRendersForEveryLead,
  DEFAULT_COPY_RENDER_PROFILES,
  randomOptionsInCanonicalCopy,
  renderCopyQa,
  type CopyRenderProfile,
} from "../../pipeline/src/copy-render-qa";
import { buildCanonicalCopy, type CanonicalCopyStep, type CopyIdentityInput } from "../../pipeline/src/instantly-campaign-preparation";
import {
  enumerateLeadCopyRenderings,
  instantlyRandomExpressions,
  parseInstantlyRandomOptions,
  parseLeadVariableContract,
  renderLeadCopy,
  type LeadVariableContract,
} from "../../pipeline/src/lead-copy-materialization";
import { TEST_CAMPAIGN_DIRECTORY } from "../fixtures/campaign";

/**
 * Local proof that copy can be materialized before it is ever written to Instantly.
 *
 * Nothing here is specific to one client: the fixture campaign supplies realistic copy, and every
 * rule under test is a rule of the product's variable contract and spintax, not of a campaign.
 */
const IDENTITY: CopyIdentityInput = {
  campaign_slug: "example-campaign",
  sequence: { steps: [
    { position: 1, role: "pitch", delay_days: 0 },
    { position: 2, role: "nudge", delay_days: 3 },
  ] },
  ab_testing: { enabled: true, minimum_variants_per_step: { pitch: 1, nudge: 1 } },
};

async function fixture(): Promise<{ canonical: CanonicalCopyStep[]; contract: LeadVariableContract }> {
  const [markdown, variableJson, abJson] = await Promise.all([
    readFile(resolve(TEST_CAMPAIGN_DIRECTORY, "copy/sequence.md"), "utf8"),
    readFile(resolve(TEST_CAMPAIGN_DIRECTORY, "copy/instantly-variables.json"), "utf8"),
    readFile(resolve(TEST_CAMPAIGN_DIRECTORY, "ab-testing/ab-schema.json"), "utf8"),
  ]);
  const variableContract: unknown = JSON.parse(variableJson);
  return {
    canonical: buildCanonicalCopy(IDENTITY, markdown, variableContract, JSON.parse(abJson)),
    contract: parseLeadVariableContract(variableContract),
  };
}

const CONTRACT: LeadVariableContract = {
  greetingFallback: "Hello,",
  personalizationFallback: "A category line that is safe to send to anyone in the segment.",
  personalizationFallbackBasis: "category",
  personalizationFallbackProvenanceKey: "strategy:example",
};

const VARIABLES = { greeting: "Hi Alex,", personalization: "One approved line.", personalizationBasis: "prospect_specific" as const };

function step(overrides: Partial<CanonicalCopyStep> = {}): CanonicalCopyStep {
  return {
    position: 1,
    role: "pitch",
    delay_days: 0,
    variants: [{ subject: "a question", body: "{{greeting}}\n\n{{personalization}}\n\nWould that be useful?\n\nAlex" }],
    ...overrides,
  };
}

describe("Instantly RANDOM spintax is understood by the local renderer", () => {
  it("parses the approved form and reports its options in template order", () => {
    expect(parseInstantlyRandomOptions("RANDOM | one | two")).toEqual(["one", "two"]);
    expect(parseInstantlyRandomOptions("greeting")).toBeUndefined();
    expect(instantlyRandomExpressions("{{RANDOM | a | b}} and {{RANDOM | c | d | e}}")).toEqual([["a", "b"], ["c", "d", "e"]]);
  });

  it("refuses spintax that has fewer than two usable options", () => {
    expect(() => parseInstantlyRandomOptions("RANDOM | only one")).toThrow(/invalid Instantly spintax/);
    expect(() => parseInstantlyRandomOptions("RANDOM | one |  ")).toThrow(/invalid Instantly spintax/);
  });

  it("resolves a chosen option and leaves nothing behind", () => {
    const rendered = renderLeadCopy("{{greeting}}\n\n{{RANDOM | Send it? | Want it?}}", VARIABLES, {
      chooseRandomOption: () => 1,
    });
    expect(rendered).toBe("Hi Alex,\n\nWant it?");
  });

  it("renders every combination when a template carries more than one expression", () => {
    const renderings = enumerateLeadCopyRenderings("{{RANDOM | a | b}} {{RANDOM | c | d}}", VARIABLES);
    expect(renderings.map((rendering) => rendering.text)).toEqual(["a c", "a d", "b c", "b d"]);
    expect(renderings.map((rendering) => rendering.randomPath)).toEqual([[0, 0], [0, 1], [1, 0], [1, 1]]);
  });

  it("refuses to sample a template with more combinations than it can prove", () => {
    const wide = Array.from({ length: 9 }, () => "{{RANDOM | a | b}}").join(" ");
    expect(() => enumerateLeadCopyRenderings(wide, VARIABLES, 256)).toThrow(/more than the 256 that can be proved locally/);
  });
});

describe("the renderer fails closed on anything that could reach a recipient unresolved", () => {
  it("refuses unresolved spintax when no option is chosen", () => {
    expect(() => renderLeadCopy("{{greeting}}\n\n{{RANDOM | a | b}}", VARIABLES)).toThrow(/unresolved RANDOM/);
  });

  it("refuses an unknown merge variable and an unsupported expression", () => {
    expect(() => renderLeadCopy("{{greeting}} {{companyName}}", VARIABLES)).toThrow(/unmaterialized copy variable: companyName/);
    expect(() => renderLeadCopy("{{greeting}} {{ SPIN | a | b }}", VARIABLES)).toThrow(/unsupported merge expression/);
  });

  it("refuses a blank or malformed greeting rather than sending it", () => {
    for (const greeting of ["", "   ", "Hi Alex", "Hi\nAlex,", "Hi {{firstName}},"]) {
      expect(() => renderLeadCopy("{{greeting}}\n\nBody.", { ...VARIABLES, greeting })).toThrow(/greeting is (blank|malformed|contains)|greeting contains/);
    }
    expect(renderLeadCopy("{{greeting}}\n\nBody.", { ...VARIABLES, greeting: "Hello," })).toBe("Hello,\n\nBody.");
  });

  it("refuses a blank or multi-line personalization value", () => {
    expect(() => renderLeadCopy("{{personalization}}", { ...VARIABLES, personalization: "  " })).toThrow(/personalization is blank/);
    expect(() => renderLeadCopy("{{personalization}}", { ...VARIABLES, personalization: "one\ntwo" })).toThrow(/personalization spans multiple lines/);
  });

  it("refuses copy that would leave a hole where a paragraph should be", () => {
    expect(() => renderLeadCopy("{{greeting}}\n\n\n\nBody.", VARIABLES)).toThrow(/blank paragraph/);
  });

  it("refuses nested merge syntax instead of half-resolving it", () => {
    expect(() => renderLeadCopy("{{RANDOM | a {{greeting}} | b}}", VARIABLES, { chooseRandomOption: () => 0 }))
      .toThrow(/unresolved RANDOM spintax|unresolved merge variable|stray merge brace/);
  });
});

describe("campaign copy render QA", () => {
  it("renders every step, wording, RANDOM option and lead profile of a campaign", async () => {
    const { canonical, contract } = await fixture();
    const report = renderCopyQa({ canonical, contract });

    expect(report.ok).toBe(true);
    expect(report.defects).toEqual([]);
    expect(report.steps).toBe(2);
    // Two emails, each with its active alternate wording.
    expect(report.variants).toBe(4);
    expect(report.profiles).toBe(DEFAULT_COPY_RENDER_PROFILES.length);
    expect(report.randomExpressions).toBeGreaterThan(0);
    expect(report.renderings).toBe(report.profiles * (2 + 2 * 2));
    expect(() => assertCopyRendersForEveryLead(report)).not.toThrow();
  });

  it("covers every RANDOM option the campaign declares at least once", async () => {
    const { canonical, contract } = await fixture();
    const report = renderCopyQa({ canonical, contract });
    for (const option of randomOptionsInCanonicalCopy(canonical)) {
      expect(report.samples.some((sample) => sample.body.includes(option))).toBe(true);
    }
  });

  it("covers both greeting states and both personalization states across the profiles", async () => {
    const { canonical, contract } = await fixture();
    const report = renderCopyQa({ canonical, contract });
    const pitch = report.samples.filter((sample) => sample.role === "pitch" && sample.variantLabel === "main wording");

    expect(pitch.filter((sample) => sample.body.startsWith("Hi Alex,")).length).toBeGreaterThan(0);
    // A missing, untrusted, blank, overlong or unsafe name all become the one safe greeting.
    for (const profileId of ["missing-name", "untrusted-name", "blank-name", "unsafe-name-characters", "overlong-name"]) {
      const sample = pitch.find((candidate) => candidate.profileId === profileId);
      expect(sample?.body.startsWith("Hello,")).toBe(true);
    }
    expect(pitch.some((sample) => sample.body.includes(contract.personalizationFallback))).toBe(true);
    expect(pitch.some((sample) => !sample.body.includes(contract.personalizationFallback))).toBe(true);
  });

  it("reports the step, wording, lead and option when copy cannot be materialized", () => {
    const report = renderCopyQa({
      canonical: [step({ variants: [
        { subject: "a question", body: "{{greeting}}\n\nBody." },
        { subject: "a question", body: "{{greeting}}\n\n{{companyName}} needs this.\n\n{{RANDOM | a | b}}" },
      ] })],
      contract: CONTRACT,
      profiles: [DEFAULT_COPY_RENDER_PROFILES[0]],
    });

    expect(report.ok).toBe(false);
    expect(report.defects).toHaveLength(1);
    expect(report.defects[0]).toMatchObject({
      position: 1, role: "pitch", variantLabel: "alternate wording 1", field: "body",
      reason: "unmaterialized copy variable: companyName",
    });
    expect(() => assertCopyRendersForEveryLead(report)).toThrow(/alternate wording 1.*companyName/s);
  });

  it("fails closed when the contract's own fallback greeting is malformed", () => {
    const report = renderCopyQa({
      canonical: [step()],
      contract: { ...CONTRACT, greetingFallback: "Hello" },
      profiles: [DEFAULT_COPY_RENDER_PROFILES.find((profile) => profile.id === "missing-name") as CopyRenderProfile],
    });

    expect(report.ok).toBe(false);
    expect(report.defects[0]).toMatchObject({ field: "variables", profileId: "missing-name" });
    expect(report.defects[0].reason).toMatch(/greeting is malformed/);
  });

  it("fails closed when a step has no wording at all", () => {
    const report = renderCopyQa({ canonical: [step({ variants: [] })], contract: CONTRACT });
    expect(report.ok).toBe(false);
    expect(report.defects[0].reason).toBe("the step has no wording to send");
  });

  it("needs at least one step and one lead profile", () => {
    expect(() => renderCopyQa({ canonical: [], contract: CONTRACT })).toThrow(/at least one sequence step/);
    expect(() => renderCopyQa({ canonical: [step()], contract: CONTRACT, profiles: [] })).toThrow(/at least one lead profile/);
  });
});
