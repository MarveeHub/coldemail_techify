import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BoundedProcessorError,
  BoundedSourcingLocalProcessors,
  candidateImportFields,
  type PythonRunner,
} from "../../pipeline/src/bounded-sourcing-processors";
import type { CampaignConfig } from "../../pipeline/src/config";
import { toCsv, type CsvRow } from "../../pipeline/src/csv";
import { validateSourcingEnvelope, type SourcingEnvelope } from "../../pipeline/src/sourcing-envelope";

/**
 * The real processors, wired to the campaign's reviewed contracts.
 *
 * These tests do not re-test the qualification rules: those belong to the Python processors
 * and are already covered where they live. What is pinned here is the wiring — that each
 * stage calls the reviewed processor with the campaign's own mapping and config, that a
 * verdict is never invented when a processor produces no row, that a failed processor stops
 * the batch rather than being interpreted, and that no reason code reaches a client raw.
 */

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "techify-bounded-processors-"));
  directories.push(root);
  await mkdir(join(root, "scripts/campaigns/synthetic/leads"), { recursive: true });
  return root;
}

function campaignConfig(): CampaignConfig {
  return {
    campaign_slug: "synthetic",
    environment: "development",
    pipeline: { provider_calls_enabled: true, lock_timeout_seconds: 300, lead_cap: 100, max_cost_usd: 5 },
    references: { apify_source_config: "scripts/campaigns/synthetic/leads/apify-source-config.json" },
  } as CampaignConfig;
}

function envelope(): SourcingEnvelope {
  return validateSourcingEnvelope({
    schema_version: 1,
    mode: "bounded_campaign_sourcing",
    campaign_slug: "synthetic",
    environment: "development",
    search_description: "US defense manufacturers",
    limits: { max_total_candidates: 100, max_total_leads: 50, max_total_usd: 5, max_provider_dispatches: 10 },
    fallbacks_allowed: false,
    safety: { lead_upload_authorized: false, campaign_activation_authorized: false, sending_authorized: false },
    stages: {
      source_leads: {
        record_limit: 50,
        preferred: {
          provider_key: "code_crafter", display_name: "Lead Finder",
          actor_id: "code_crafter/leads-finder", build_id: "0FRSVh6S4FR2DmRcR",
          max_records_per_call: 50, cost_ceiling_usd_per_call: 1,
        },
      },
      employment_validation: {
        record_limit: 50,
        preferred: {
          provider_key: "harvest", display_name: "Profile Check",
          actor_id: "harvestapi/linkedin-profile-scraper", build_id: "e4ZOkNXYXUbMX2OSY",
          max_records_per_call: 50, cost_ceiling_usd_per_call: 1,
        },
      },
      email_enrichment: {
        record_limit: 50,
        preferred: {
          provider_key: "harvest_email", display_name: "Email Finder",
          // Deliberately the pinned build, not the newer one live on the platform.
          actor_id: "harvestapi/linkedin-profile-scraper", build_id: "l3fbMVhbU5KRCfDjn",
          max_records_per_call: 50, cost_ceiling_usd_per_call: 1,
        },
      },
      email_verification: {
        record_limit: 50,
        preferred: {
          provider_key: "million", display_name: "Email Verifier",
          actor_id: "account56/email-verifier", build_id: "65hd7pro94QewYDPa",
          max_records_per_call: 50, cost_ceiling_usd_per_call: 1,
        },
      },
    },
  });
}

/** A recording stand-in for the Python processors, which writes the rows a test dictates. */
function recordingRunner(outputs: Record<string, CsvRow[]> = {}): {
  runner: PythonRunner;
  calls: Array<{ script: string; args: string[] }>;
} {
  const calls: Array<{ script: string; args: string[] }> = [];
  const runner: PythonRunner = async (_root, script, args) => {
    calls.push({ script, args });
    const outputFlag = args.indexOf("--output");
    if (outputFlag < 0) return;
    const rows = outputs[script];
    if (!rows) return;
    await writeFile(args[outputFlag + 1], toCsv(rows), "utf8");
  };
  return { runner, calls };
}

function normalizedRow(overrides: Partial<CsvRow> = {}): CsvRow {
  return {
    source_key: "apify:code_crafter/leads-finder:1",
    source_id: "1",
    first_name: "Alex", last_name: "Stone",
    job_title: "Owner", company_name: "Example Defense",
    company_domain: "example.com",
    linkedin_url: "https://www.linkedin.com/in/alex-stone",
    email: "alex@example.com",
    city: "Dayton", region: "Ohio", country: "United States",
    company_employee_count_min: "20", company_employee_count_max: "50",
    company_employee_count_raw: "20-50 employees",
    naics_code: "332710", sam_uei: "ABC123",
    cui_status: "confirmed",
    evidence_observed_at: "1800000000000",
    ...overrides,
  };
}

function processors(root: string, runner: PythonRunner): BoundedSourcingLocalProcessors {
  return new BoundedSourcingLocalProcessors(root, campaignConfig(), envelope(), runner);
}

const SOURCE_PROVIDER = envelope().stages.source_leads!.preferred;
const EMPLOYMENT_PROVIDER = envelope().stages.employment_validation!.preferred;

describe("normalization wiring", () => {
  it("calls the reviewed normalizer with the campaign's own mapping and run provenance", async () => {
    const root = await workspace();
    const { runner, calls } = recordingRunner({
      "skills/apify-lead-sourcing/scripts/normalize_apify.py": [normalizedRow()],
    });
    const candidates = await processors(root, runner).normalize({
      items: [{ source_id: "1" }], provider: SOURCE_PROVIDER,
      externalRunId: "apify-run-1", datasetId: "dataset-1",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].script).toBe("skills/apify-lead-sourcing/scripts/normalize_apify.py");
    expect(calls[0].args).toContain("scripts/campaigns/synthetic/leads/apify-mapping.json");
    expect(calls[0].args).toContain("code_crafter/leads-finder");
    expect(calls[0].args).toContain("apify-run-1");
    expect(calls[0].args).toContain("dataset-1");
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      sourceKey: "apify:code_crafter/leads-finder:1", firstName: "Alex",
      companyDomain: "example.com", workEmail: "alex@example.com",
    });
  });

  it("does not call the normalizer at all for an empty batch", async () => {
    const root = await workspace();
    const { runner, calls } = recordingRunner();
    expect(await processors(root, runner).normalize({
      items: [], provider: SOURCE_PROVIDER, externalRunId: "r", datasetId: "d",
    })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("stops the batch when a processor cannot run", async () => {
    const root = await workspace();
    const failing: PythonRunner = async () => {
      throw new BoundedProcessorError("sourcing_local_processor_failed");
    };
    await expect(processors(root, failing).normalize({
      items: [{ source_id: "1" }], provider: SOURCE_PROVIDER, externalRunId: "r", datasetId: "d",
    })).rejects.toBeInstanceOf(BoundedProcessorError);
  });
});

describe("qualification wiring", () => {
  async function qualifyWith(row: CsvRow) {
    const root = await workspace();
    const { runner, calls } = recordingRunner({
      "skills/apify-lead-sourcing/scripts/normalize_apify.py": [normalizedRow()],
      "skills/list-optimize/scripts/qualify_candidates.py": [row],
    });
    const instance = processors(root, runner);
    const candidates = await instance.normalize({
      items: [{ source_id: "1" }], provider: SOURCE_PROVIDER,
      externalRunId: "r", datasetId: "d",
    });
    return { outcomes: await instance.qualify(candidates), calls };
  }

  it("passes the campaign's own source config to the reviewed qualifier", async () => {
    const { calls } = await qualifyWith(normalizedRow({
      initial_qualification_status: "shortlisted",
      initial_qualification_reason_codes_json: "[]",
    }));
    const qualify = calls.find((call) => call.script.endsWith("qualify_candidates.py"));
    expect(qualify?.args).toContain("scripts/campaigns/synthetic/leads/apify-source-config.json");
  });

  it("treats a shortlisted verdict as qualified, and marks unknown sensitive-data status", async () => {
    const confirmed = await qualifyWith(normalizedRow({
      initial_qualification_status: "shortlisted", initial_qualification_reason_codes_json: "[]",
    }));
    expect(confirmed.outcomes[0]).toMatchObject({ status: "qualified" });
    const unknown = await qualifyWith(normalizedRow({
      cui_status: "unknown",
      initial_qualification_status: "shortlisted", initial_qualification_reason_codes_json: "[]",
    }));
    expect(unknown.outcomes[0]).toMatchObject({ status: "qualified_cui_unknown" });
  });

  it("carries a readable reason for a rejection instead of a code", async () => {
    const { outcomes } = await qualifyWith(normalizedRow({
      initial_qualification_status: "disqualified",
      initial_qualification_reason_codes_json: JSON.stringify(["company_relevance_clear_non_fit"]),
    }));
    expect(outcomes[0]).toEqual({
      sourceKey: "apify:code_crafter/leads-finder:1",
      status: "disqualified",
      reason: "Not the kind of company this campaign targets.",
      codes: ["company_relevance_clear_non_fit"],
    });
  });

  it("words an unmapped reason code as a sentence rather than leaking it", async () => {
    const { outcomes } = await qualifyWith(normalizedRow({
      initial_qualification_status: "disqualified",
      initial_qualification_reason_codes_json: JSON.stringify(["some_future_reason_code"]),
    }));
    expect(outcomes[0].reason).toBe("Some future reason code.");
    expect(outcomes[0].reason).not.toContain("_");
  });

  it("never explains a rejection with a code that records a pass", async () => {
    // The reviewed qualifier emits its whole reasoning, positives included. This is the exact
    // code list a real local run produced for a lead missing its defense evidence.
    const { outcomes } = await qualifyWith(normalizedRow({
      initial_qualification_status: "insufficient_evidence",
      initial_qualification_reason_codes_json: JSON.stringify([
        "company_naics_supported", "employee_count_bucketed_or_range",
        "revenue_insufficient_evidence", "sam_and_dod_relationship_evidence_missing",
        "title_qualified",
      ]),
    }));
    expect(outcomes[0].reason).toContain("No evidence of federal or defense work.");
    expect(outcomes[0].reason).not.toContain("naics");
    expect(outcomes[0].reason).not.toContain("qualified");
  });

  it("falls back past passing codes rather than quoting one as a reason", async () => {
    const { outcomes } = await qualifyWith(normalizedRow({
      initial_qualification_status: "disqualified",
      initial_qualification_reason_codes_json: JSON.stringify(["title_qualified", "company_naics_supported"]),
    }));
    expect(outcomes[0].reason).toBe("They were not a fit for this campaign.");
  });

  it("carries policy provenance for a do-not-contact verdict", async () => {
    // The lead model refuses do_not_contact without provenance, and sourcing can only ever
    // supply the policy kind.
    const { outcomes } = await qualifyWith(normalizedRow({
      initial_qualification_status: "do_not_contact",
      initial_qualification_reason_codes_json: JSON.stringify(["suppressed_or_prior_excluded"]),
    }));
    expect(outcomes[0]).toMatchObject({
      status: "do_not_contact",
      reason: "Already excluded from this campaign.",
      suppressionSourceKey: "apify:code_crafter/leads-finder:1",
    });
  });

  it("rejects a candidate the qualifier produced no verdict for", async () => {
    const root = await workspace();
    const { runner } = recordingRunner({
      "skills/apify-lead-sourcing/scripts/normalize_apify.py": [normalizedRow()],
      // A verdict for a different candidate only.
      "skills/list-optimize/scripts/qualify_candidates.py": [normalizedRow({
        source_key: "apify:code_crafter/leads-finder:99",
        initial_qualification_status: "shortlisted", initial_qualification_reason_codes_json: "[]",
      })],
    });
    const instance = processors(root, runner);
    const candidates = await instance.normalize({
      items: [{ source_id: "1" }], provider: SOURCE_PROVIDER, externalRunId: "r", datasetId: "d",
    });
    const outcomes = await instance.qualify(candidates);
    // Absence is never a pass.
    expect(outcomes[0]).toMatchObject({ status: "insufficient_evidence" });
    expect(outcomes[0].reason).toContain("No qualification result");
  });
});

describe("employment wiring", () => {
  async function validateWith(row: CsvRow) {
    const root = await workspace();
    const { runner, calls } = recordingRunner({
      "skills/apify-lead-sourcing/scripts/normalize_apify.py": [normalizedRow()],
      "skills/list-optimize/scripts/validate_current_employment.py": [row],
    });
    const instance = processors(root, runner);
    const candidates = await instance.normalize({
      items: [{ source_id: "1" }], provider: SOURCE_PROVIDER, externalRunId: "r", datasetId: "d",
    });
    return {
      outcomes: await instance.validateEmployment({
        candidates, items: [{ id: "profile-1" }],
        provider: EMPLOYMENT_PROVIDER, externalRunId: "harvest-run-1",
      }),
      calls,
    };
  }

  it("uses the campaign's harvest mapping and source config", async () => {
    const { calls } = await validateWith(normalizedRow({
      employment_validation_status: "confirmed", validated_title_gate_status: "continue",
      validated_company_domain: "example.com", harvest_profile_id: "profile-1",
    }));
    const validate = calls.find((call) => call.script.endsWith("validate_current_employment.py"));
    expect(validate?.args).toContain("scripts/campaigns/synthetic/leads/apify-harvest-mapping.json");
    expect(validate?.args).toContain("scripts/campaigns/synthetic/leads/apify-source-config.json");
  });

  it("confirms only when employment, the title gate and a company domain all hold", async () => {
    const good = await validateWith(normalizedRow({
      employment_validation_status: "confirmed", validated_title_gate_status: "continue",
      validated_company_domain: "Example.COM", validated_company_name: "Example Defense",
      validated_job_title: "President", harvest_profile_id: "profile-1",
      first_name_trusted: "true",
    }));
    expect(good.outcomes[0]).toMatchObject({
      status: "confirmed", currentCompanyDomain: "example.com",
      currentJobTitle: "President", employmentEvidenceKey: "harvest-run-1:profile-1",
      firstNameTrusted: true,
    });

    // Employment confirmed but the validated title no longer passes: not confirmed.
    const title = await validateWith(normalizedRow({
      employment_validation_status: "confirmed", validated_title_gate_status: "reject",
      validated_company_domain: "example.com",
      employment_reason_codes_json: JSON.stringify(["source_title_non_target"]),
    }));
    expect(title.outcomes[0]).toMatchObject({ status: "unresolved" });
    expect(title.outcomes[0].reason).toBe("Their job title is not one this campaign contacts.");

    // Confirmed with no company domain established: not confirmed.
    const domain = await validateWith(normalizedRow({
      employment_validation_status: "confirmed", validated_title_gate_status: "continue",
      validated_company_domain: "",
    }));
    expect(domain.outcomes[0].status).toBe("unresolved");
  });

  it("reports a mismatch as a mismatch with its reason", async () => {
    const { outcomes } = await validateWith(normalizedRow({
      employment_validation_status: "mismatch",
      employment_reason_codes_json: JSON.stringify(["person_identity_conflict"]),
    }));
    expect(outcomes[0]).toMatchObject({
      status: "mismatch", reason: "The profile found did not match this person.",
    });
  });

  it("does not confirm a candidate the validator produced no row for", async () => {
    const root = await workspace();
    const { runner } = recordingRunner({
      "skills/apify-lead-sourcing/scripts/normalize_apify.py": [normalizedRow()],
      "skills/list-optimize/scripts/validate_current_employment.py": [normalizedRow({
        source_key: "apify:code_crafter/leads-finder:99",
        employment_validation_status: "confirmed", validated_title_gate_status: "continue",
        validated_company_domain: "other.example",
      })],
    });
    const instance = processors(root, runner);
    const candidates = await instance.normalize({
      items: [{ source_id: "1" }], provider: SOURCE_PROVIDER, externalRunId: "r", datasetId: "d",
    });
    const outcomes = await instance.validateEmployment({
      candidates, items: [], provider: EMPLOYMENT_PROVIDER, externalRunId: "harvest-run-1",
    });
    expect(outcomes[0]).toMatchObject({ status: "unresolved" });
  });
});

describe("enrichment and verification wiring", () => {
  async function prepared(sourceEmail = "alex@example.com") {
    const root = await workspace();
    const outputs: Record<string, CsvRow[]> = {
      "skills/apify-lead-sourcing/scripts/normalize_apify.py": [normalizedRow({ email: sourceEmail })],
    };
    const { runner, calls } = recordingRunner(outputs);
    const instance = processors(root, runner);
    const candidates = await instance.normalize({
      items: [{ source_id: "1" }], provider: SOURCE_PROVIDER, externalRunId: "r", datasetId: "d",
    });
    return { instance, candidates, calls, outputs };
  }

  it("rechecks current employment and retains Harvest email provenance", async () => {
    const { instance, candidates, calls, outputs } = await prepared("");
    outputs["skills/list-optimize/scripts/validate_current_employment.py"] = [normalizedRow({
      email: "", employment_validation_status: "confirmed", validated_title_gate_status: "continue",
      validated_company_domain: "example.com",
    })];
    const outcomes = await instance.normalizeEnrichment({
      candidates, externalRunId: "run-email-1", datasetId: "dataset-email-1",
      items: [{
        linkedinUrl: candidates[0].linkedinUrl,
        originalQuery: { url: candidates[0].linkedinUrl },
        emails: [{ email: "alex@example.com", status: "valid", deliverable: true, free: false, catchAllDomain: false }],
      }],
    });
    const enrichment = calls.filter((call) => call.script.endsWith("validate_current_employment.py"));
    expect(enrichment).toHaveLength(1);
    expect(enrichment[0].args).toContain("scripts/campaigns/synthetic/leads/apify-harvest-mapping.json");
    expect(outcomes[0]).toMatchObject({ email: "alex@example.com" });
    expect((instance as unknown as { rows: Map<string, CsvRow> }).rows.get(candidates[0].sourceKey)?.candidate_email_provenance_json)
      .toContain("run-email-1");
  });

  it("reports no email rather than a partial one when enrichment does not find one", async () => {
    const { instance, candidates, outputs } = await prepared("");
    outputs["skills/list-optimize/scripts/validate_current_employment.py"] = [normalizedRow({
      email: "", employment_validation_status: "confirmed", validated_title_gate_status: "continue",
      validated_company_domain: "example.com",
    })];
    const outcomes = await instance.normalizeEnrichment({
      candidates, externalRunId: "run-email-1", datasetId: "dataset-email-1",
      items: [{ linkedinUrl: candidates[0].linkedinUrl, originalQuery: { url: candidates[0].linkedinUrl }, emails: [] }],
    });
    expect(outcomes[0].email).toBeNull();
    expect(outcomes[0].reason).not.toContain("_");
  });

  it("classifies verification from the reviewed processor's own verdict", async () => {
    const { instance, candidates, calls, outputs } = await prepared();
    outputs["skills/email-verification/scripts/apify_email_verification.py"] = [normalizedRow({
      verification_status: "safe", deployable_verification: "true", verification_status_raw: "valid",
    })];
    const outcomes = await instance.normalizeVerification({
      emails: candidates.map((entry) => ({ sourceKey: entry.sourceKey, email: "alex@example.com" })),
      items: [{}],
    });
    expect(outcomes[0]).toMatchObject({ classification: "safe", providerStatusRaw: "valid" });
    const verification = calls.filter((call) => call.script.endsWith("apify_email_verification.py"));
    expect(verification[0].args).toContain("65hd7pro94QewYDPa");
  });

  it("does not treat a non-deployable safe result as usable", async () => {
    const { instance, candidates, outputs } = await prepared();
    outputs["skills/email-verification/scripts/apify_email_verification.py"] = [normalizedRow({
      verification_status: "safe", deployable_verification: "false",
    })];
    const outcomes = await instance.normalizeVerification({
      emails: candidates.map((entry) => ({ sourceKey: entry.sourceKey, email: "alex@example.com" })),
      items: [{}],
    });
    expect(outcomes[0].classification).toBe("unknown");
  });

  it("treats an address the processor produced no row for as unconfirmed", async () => {
    const { instance, candidates } = await prepared();
    const outcomes = await instance.normalizeVerification({
      emails: candidates.map((entry) => ({ sourceKey: entry.sourceKey, email: "alex@example.com" })),
      items: [{}],
    });
    expect(outcomes[0]).toMatchObject({ classification: "unknown" });
    expect(outcomes[0].reason).toContain("could not be");
  });
});

describe("persistence mapping", () => {
  it("maps a normalized row onto the lead model's own field names", async () => {
    const root = await workspace();
    const { runner } = recordingRunner({
      "skills/apify-lead-sourcing/scripts/normalize_apify.py": [normalizedRow()],
    });
    const [candidate] = await processors(root, runner).normalize({
      items: [{ source_id: "1" }], provider: SOURCE_PROVIDER, externalRunId: "r", datasetId: "d",
    });
    const fields = candidateImportFields(candidate);
    expect(fields).toMatchObject({
      sourceId: "1", firstName: "Alex", lastName: "Stone", jobTitle: "Owner",
      companyName: "Example Defense", companyDomain: "example.com",
      companyEmployeeCountMin: 20, companyEmployeeCountMax: 50,
      naicsCode: "332710", samUei: "ABC123", cuiStatus: "confirmed",
      evidenceObservedAt: 1_800_000_000_000,
    });
    // None of the reviewed contract's own column names survive into the lead model.
    expect(Object.keys(fields).some((key) => key.includes("_"))).toBe(false);
  });

  it("omits a field the normalizer left empty rather than sending it blank", async () => {
    const root = await workspace();
    const { runner } = recordingRunner({
      "skills/apify-lead-sourcing/scripts/normalize_apify.py": [normalizedRow({
        sam_uei: "", naics_code: "", company_revenue_raw: "",
      })],
    });
    const [candidate] = await processors(root, runner).normalize({
      items: [{ source_id: "1" }], provider: SOURCE_PROVIDER, externalRunId: "r", datasetId: "d",
    });
    const fields = candidateImportFields(candidate);
    expect(fields.samUei).toBeUndefined();
    expect(fields.naicsCode).toBeUndefined();
    expect(fields.companyRevenueRaw).toBeUndefined();
  });
});

describe("temporary files", () => {
  it("cleans up after itself", async () => {
    const root = await workspace();
    const { runner } = recordingRunner({
      "skills/apify-lead-sourcing/scripts/normalize_apify.py": [normalizedRow()],
    });
    const instance = processors(root, runner);
    await instance.normalize({
      items: [{ source_id: "1" }], provider: SOURCE_PROVIDER, externalRunId: "r", datasetId: "d",
    });
    await instance.dispose();
    // A second dispose is harmless, which matters because it runs in a finally block.
    await expect(instance.dispose()).resolves.toBeUndefined();
  });
});

describe("verification responses the reviewed processor excluded", () => {
  // Live case: nine addresses were verified, the processor's manifest excluded two whose domain
  // was not the confirmed employer's, and normalization refused the whole batch.
  it("sets excluded answers aside and marks that person unusable", async () => {
    const root = await workspace();
    const kept = normalizedRow();
    const dropped = normalizedRow({ source_key: "apify:code_crafter/leads-finder:2", source_id: "2" });
    let normalizedResponses: unknown = null;
    const runner: PythonRunner = async (_root, script, args) => {
      const output = args[args.indexOf("--output") + 1];
      if (script.endsWith("normalize_apify.py")) {
        await writeFile(output, toCsv([kept, dropped]), "utf8");
      } else if (args[0] === "prepare") {
        await writeFile(output, JSON.stringify({
          eligible: [{ source_key: kept.source_key, email: "alex@example.com" }],
          excluded: [{ source_key: dropped.source_key, reason: "email_domain_not_approved" }],
        }), "utf8");
      } else if (args[0] === "normalize") {
        normalizedResponses = JSON.parse(await readFile(args[args.indexOf("--responses") + 1], "utf8"));
        await writeFile(output, toCsv([{
          ...kept, verification_status: "safe", deployable_verification: "true", verification_status_raw: "valid",
        }]), "utf8");
      }
    };
    const instance = processors(root, runner);
    await instance.normalize({ items: [{ source_id: "1" }], provider: SOURCE_PROVIDER, externalRunId: "r", datasetId: "d" });
    const outcomes = await instance.normalizeVerification({
      emails: [
        { sourceKey: kept.source_key, email: "alex@example.com" },
        { sourceKey: dropped.source_key, email: "sam@elsewhere.com" },
      ],
      items: [{ email: "alex@example.com" }, { email: "sam@elsewhere.com" }],
    });
    expect(normalizedResponses).toEqual([{ email: "alex@example.com" }]);
    expect(outcomes[0]).toMatchObject({ classification: "safe" });
    expect(outcomes[1]).toMatchObject({ classification: "unknown" });
    expect(outcomes[1].reason).not.toContain("_");
  });
});
