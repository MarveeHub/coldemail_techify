import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCsv, toCsv, type CsvRow } from "../../pipeline/src/csv";

/**
 * Qualification requirements belong to a campaign, not to the product.
 *
 * The reviewed qualifier used to demand an industry code and federal registration or
 * defense-contract evidence from every candidate in every campaign. Those are one client's
 * requirements, and for an ordinary campaign they are unmeetable: a lead source that returns
 * no industry code and no federal registry data could never produce a qualified lead, whatever
 * the targeting.
 *
 * The fix was not to loosen anything. The campaign configuration already declared these as
 * requirements — `sam_registration_required`, `award_or_prime_contract_required` and
 * `naics_family_required_for_automatic_continue` — and the code ignored them, hard-coding the
 * answer instead. Honoring them makes the requirement the campaign's own statement.
 *
 * These tests run the real qualifier, because a stub would prove nothing about the rules.
 */

const REPOSITORY_ROOT = process.cwd();
const QUALIFIER = "skills/list-optimize/scripts/qualify_candidates.py";
const PYTHON_COMMAND = process.platform === "win32" ? "python" : "python3";
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "techify-qualification-"));
  directories.push(root);
  return root;
}

function runQualifier(root: string, configPath: string, inputPath: string): Promise<void> {
  return new Promise((done, reject) => {
    execFile(PYTHON_COMMAND, [
      resolve(REPOSITORY_ROOT, QUALIFIER),
      "--input", inputPath, "--config", configPath,
      "--output", join(root, "out.csv"),
      "--review-output", join(root, "review.csv"),
      "--reject-output", join(root, "reject.csv"),
    ], { cwd: REPOSITORY_ROOT, encoding: "utf8" }, (error, _out, errOut) => {
      if (error) reject(new Error(`qualifier failed: ${String(errOut).slice(0, 400)}`));
      else done();
    });
  });
}

/**
 * A synthetic source config. Built from the shipped example fixture so it stays a real
 * contract, then narrowed to the campaign under test. No client's own file is read or written.
 */
async function sourceConfig(options: {
  requiresNaics?: boolean;
  requiresFederalRegistration?: boolean;
  requiresDefenseContract?: boolean;
}): Promise<Record<string, unknown>> {
  const base = JSON.parse(await readFile(
    resolve(REPOSITORY_ROOT, "tests/fixtures/campaigns/example-campaign/leads/apify-source-config.json"),
    "utf8",
  )) as Record<string, unknown>;
  const cq = base.cheap_qualification as Record<string, Record<string, unknown>>;
  const canonical = (base.canonical_input as Record<string, Record<string, unknown>>).company_profile;
  canonical.employee_count_approximate = { min: 50, max: 500 };
  canonical.revenue_usd_approximate = { max: 500_000_000 };
  (cq.company_profile as Record<string, Record<string, unknown>>).employee_count.target_is_approximate = false;
  cq.company_relevance.naics_prefixes = ["511", "518", "541"];
  cq.company_relevance.supporting_terms = ["saas", "software", "platform"];
  cq.company_relevance.clear_non_fit_terms = ["restaurants", "law practice"];
  cq.company_relevance.naics_family_required_for_automatic_continue = options.requiresNaics === true;
  cq.contacts.authorized_role_component_patterns = ["^vp sales$", "^head of sales$"];
  cq.contacts.reliable_non_target_patterns = ["^ceo$", "^cto$"];
  cq.defense_exposure = {
    sam_registration_required: options.requiresFederalRegistration === true,
    award_or_prime_contract_required: options.requiresDefenseContract === true,
    accepted_relationship_types: ["dod_award", "credible_prime_contract"],
    insufficient_evidence_values: ["unknown", "none", "n/a", "not provided"],
  };
  return base;
}

/** A realistic B2B software lead, with whatever specialist evidence a test chooses to add. */
function saasLead(overrides: Partial<CsvRow> = {}): CsvRow {
  return {
    source_key: "apify:code_crafter/leads-finder:lead-1",
    source_id: "lead-1",
    first_name: "Jordan", last_name: "Lee", full_name: "Jordan Lee",
    job_title: "VP Sales", headline: "VP Sales at Example Software",
    email: "jordan@examplesoftware.com",
    company_name: "Example Software", company_domain: "examplesoftware.com",
    company_website: "https://examplesoftware.com",
    linkedin_url: "https://www.linkedin.com/in/jordan-lee",
    country: "United States", company_country: "United States",
    company_employee_count_raw: "120",
    company_employee_count_min: "120", company_employee_count_max: "120",
    company_revenue_raw: "USD 30000000",
    company_revenue_usd_min: "30000000", company_revenue_usd_max: "30000000",
    industry: "Computer Software",
    company_description: "B2B SaaS platform for revenue teams",
    keywords: "saas, software, platform",
    naics_code: "", sam_uei: "", sam_registration_source_url: "",
    defense_relationship_type: "", defense_exposure_evidence: "", defense_exposure_source_url: "",
    company_independence_status: "", company_independence_evidence: "",
    source_title_evidence_status: "", cui_status: "unknown",
    evidence_observed_at: "1800000000000",
    ...overrides,
  };
}

/** The federal and defense evidence a defense campaign requires, as a real row would carry it. */
const FEDERAL_EVIDENCE: Partial<CsvRow> = {
  sam_uei: "ZQ4WPMXJ9TC7",
  sam_registration_source_url: "https://sam.gov/entity/ZQ4WPMXJ9TC7",
};
const DEFENSE_EVIDENCE: Partial<CsvRow> = {
  defense_relationship_type: "dod_award",
  defense_exposure_evidence: "Prime contract for machined assemblies, award W912-24-C-0042",
  defense_exposure_source_url: "https://www.usaspending.gov/award/example",
};

async function qualify(
  requirements: Parameters<typeof sourceConfig>[0],
  rows: CsvRow[],
): Promise<Array<{ sourceKey: string; status: string; codes: string[] }>> {
  const root = await workspace();
  const configPath = join(root, "source-config.json");
  const inputPath = join(root, "in.csv");
  await writeFile(configPath, JSON.stringify(await sourceConfig(requirements)), "utf8");
  await writeFile(inputPath, toCsv(rows), "utf8");
  await runQualifier(root, configPath, inputPath);
  return parseCsv(await readFile(join(root, "out.csv"), "utf8")).map((row) => ({
    sourceKey: row.source_key,
    status: row.initial_qualification_status,
    codes: JSON.parse(row.initial_qualification_reason_codes_json || "[]") as string[],
  }));
}

describe("an ordinary campaign", () => {
  it("routes filter matches with missing company evidence to review", async () => {
    const rows = [
      saasLead({ source_key: "missing-company-country", country: "United States", company_country: "" }),
      saasLead({ source_key: "missing-company-sector", industry: "", company_description: "", keywords: "" }),
      saasLead({ source_key: "missing-company-size", company_employee_count_raw: "",
        company_employee_count_min: "", company_employee_count_max: "" }),
    ];
    const results = await qualify({}, rows);
    expect(results.map((result) => result.status)).toEqual([
      "insufficient_evidence", "insufficient_evidence", "insufficient_evidence",
    ]);
    expect(results[0].codes).toContain("company_country_insufficient_evidence");
    expect(results[1].codes).toContain("company_relevance_insufficient_evidence");
    expect(results[2].codes).toContain("employee_count_insufficient_evidence");
  });

  it("qualifies a lead on normal targeting alone", async () => {
    // Geography, industry, size, revenue and title. Nothing specialist is asked for.
    const [outcome] = await qualify({}, [saasLead()]);
    expect(outcome.status).toBe("shortlisted");
  });

  it("does not ask for federal or defense evidence", async () => {
    const [outcome] = await qualify({}, [saasLead()]);
    expect(outcome.codes).toContain("federal_evidence_not_required");
    for (const code of [
      "sam_and_dod_relationship_evidence_missing",
      "sam_registration_evidence_missing",
      "dod_award_or_prime_contract_evidence_missing",
    ]) {
      expect(outcome.codes).not.toContain(code);
    }
  });

  it("does not require an industry code the source never returns", async () => {
    const [outcome] = await qualify({}, [saasLead({ naics_code: "" })]);
    expect(outcome.status).toBe("shortlisted");
    expect(outcome.codes).toContain("company_relevance_supported");
  });

  it("still applies the targeting it does have", async () => {
    // The specialist gates going quiet must not make the ordinary ones quiet too.
    const [wrongCountry] = await qualify({}, [saasLead({ company_country: "Germany" })]);
    expect(wrongCountry.status).toBe("disqualified");
    expect(wrongCountry.codes).toContain("company_country_non_us");

    const [wrongTitle] = await qualify({}, [saasLead({ job_title: "CTO" })]);
    expect(wrongTitle.status).toBe("disqualified");

    const [tooLarge] = await qualify({}, [saasLead({
      company_employee_count_raw: "9000",
      company_employee_count_min: "9000", company_employee_count_max: "9000",
    })]);
    expect(tooLarge.status).not.toBe("shortlisted");

    const [wrongSector] = await qualify({}, [saasLead({
      industry: "Restaurants", company_description: "Regional restaurant group", keywords: "dining",
    })]);
    expect(wrongSector.status).toBe("disqualified");
    expect(wrongSector.codes).toContain("company_relevance_clear_non_fit");
  });
});

describe("a campaign that requires an industry code", () => {
  it("refuses a lead whose source returned none", async () => {
    const [outcome] = await qualify({ requiresNaics: true }, [saasLead({ naics_code: "" })]);
    expect(outcome.status).toBe("insufficient_evidence");
    expect(outcome.codes).toContain("company_naics_missing_supporting_terms_only");
  });

  it("accepts a lead whose industry code matches", async () => {
    const [outcome] = await qualify({ requiresNaics: true }, [saasLead({ naics_code: "511210" })]);
    expect(outcome.status).toBe("shortlisted");
    expect(outcome.codes).toContain("company_naics_supported");
  });
});

describe("a defense-style campaign", () => {
  it("refuses a company with no federal registration or contract evidence", async () => {
    const [outcome] = await qualify(
      { requiresNaics: true, requiresFederalRegistration: true, requiresDefenseContract: true },
      [saasLead({ naics_code: "511210" })],
    );
    expect(outcome.status).toBe("insufficient_evidence");
    expect(outcome.codes).toContain("sam_and_dod_relationship_evidence_missing");
  });

  it("refuses a company with only one of the two, naming which is missing", async () => {
    const requirements = {
      requiresNaics: true, requiresFederalRegistration: true, requiresDefenseContract: true,
    };
    const [samOnly] = await qualify(requirements, [
      saasLead({ naics_code: "511210", ...FEDERAL_EVIDENCE }),
    ]);
    expect(samOnly.status).toBe("insufficient_evidence");
    expect(samOnly.codes).toContain("dod_award_or_prime_contract_evidence_missing");

    const [awardOnly] = await qualify(requirements, [
      saasLead({ naics_code: "511210", ...DEFENSE_EVIDENCE }),
    ]);
    expect(awardOnly.status).toBe("insufficient_evidence");
    expect(awardOnly.codes).toContain("sam_registration_evidence_missing");
  });

  it("accepts a company only when all of its required evidence is present", async () => {
    const [outcome] = await qualify(
      { requiresNaics: true, requiresFederalRegistration: true, requiresDefenseContract: true },
      [saasLead({ naics_code: "511210", ...FEDERAL_EVIDENCE, ...DEFENSE_EVIDENCE })],
    );
    expect(outcome.status).toBe("shortlisted");
    expect(outcome.codes).toContain("sam_and_dod_relationship_supported");
  });

  it("requires only what it asks for when it asks for one of the two", async () => {
    const [outcome] = await qualify(
      { requiresFederalRegistration: true },
      [saasLead({ ...FEDERAL_EVIDENCE })],
    );
    expect(outcome.status).toBe("shortlisted");
    expect(outcome.codes).not.toContain("dod_award_or_prime_contract_evidence_missing");
  });
});

describe("rules stay with their own campaign", () => {
  it("gives the same lead different verdicts under different campaigns", async () => {
    // The clearest statement of the fix: one lead, two campaigns, two correct answers.
    const lead = saasLead();
    const [ordinary] = await qualify({}, [lead]);
    const [defense] = await qualify(
      { requiresNaics: true, requiresFederalRegistration: true, requiresDefenseContract: true },
      [lead],
    );
    expect(ordinary.status).toBe("shortlisted");
    expect(defense.status).toBe("insufficient_evidence");
  });

  it("does not carry one campaign's requirement into the next run", async () => {
    // Run the strict campaign first, then the ordinary one, in that order.
    const lead = saasLead();
    await qualify(
      { requiresNaics: true, requiresFederalRegistration: true, requiresDefenseContract: true },
      [lead],
    );
    const [afterwards] = await qualify({}, [lead]);
    expect(afterwards.status).toBe("shortlisted");
    expect(afterwards.codes).toContain("federal_evidence_not_required");
  });

  it("judges two candidates in one batch by that batch's campaign only", async () => {
    const outcomes = await qualify({ requiresFederalRegistration: true }, [
      saasLead({ source_key: "apify:code_crafter/leads-finder:with", source_id: "with", ...FEDERAL_EVIDENCE }),
      saasLead({ source_key: "apify:code_crafter/leads-finder:without", source_id: "without" }),
    ]);
    const byKey = new Map(outcomes.map((entry) => [entry.sourceKey, entry.status]));
    expect(byKey.get("apify:code_crafter/leads-finder:with")).toBe("shortlisted");
    expect(byKey.get("apify:code_crafter/leads-finder:without")).toBe("insufficient_evidence");
  });
});

describe("an existing defense campaign keeps its behaviour", () => {
  /**
   * A campaign that already declares all three requirements is the case a real defense campaign
   * represents. Its behaviour is a function of those declarations and nothing else, so proving
   * the declarations still drive the old outcome proves every campaign that carries them is
   * unchanged. No client's own configuration is read here: the reusable suite stays free of
   * client identifiers, and a synthetic config states the same requirements.
   */
  const STRICT = {
    requiresNaics: true, requiresFederalRegistration: true, requiresDefenseContract: true,
  } as const;

  it("refuses an ordinary software lead, exactly as it did before the change", async () => {
    const [outcome] = await qualify(STRICT, [saasLead()]);
    expect(outcome.status).toBe("insufficient_evidence");
    expect(outcome.codes).toContain("sam_and_dod_relationship_evidence_missing");
    expect(outcome.codes).toContain("company_naics_missing_supporting_terms_only");
  });

  it("never reports that federal evidence was not required", async () => {
    // The pass code for a campaign that does not ask must never appear for one that does.
    const [outcome] = await qualify(STRICT, [saasLead()]);
    expect(outcome.codes).not.toContain("federal_evidence_not_required");
    expect(outcome.codes).not.toContain("company_relevance_supported");
  });

  it("accepts a candidate carrying every piece of evidence it asks for", async () => {
    const [outcome] = await qualify(STRICT, [saasLead({
      naics_code: "511210", ...FEDERAL_EVIDENCE, ...DEFENSE_EVIDENCE,
    })]);
    expect(outcome.status).toBe("shortlisted");
  });
});
