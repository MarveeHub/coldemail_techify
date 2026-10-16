import type { CanonicalCopyStep } from "./instantly-campaign-preparation";
import {
  enumerateLeadCopyRenderings,
  inspectLeadCopyVariables,
  inspectRenderedLeadCopy,
  instantlyRandomExpressions,
  materializeLeadCopy,
  type LeadCopyInput,
  type LeadCopyRendering,
  type LeadVariableContract,
} from "./lead-copy-materialization";

/**
 * Local proof that every wording a recipient could receive materializes safely.
 *
 * Instantly resolves merge variables and spintax at send time, and its behavior for a missing
 * value is not a fallback this product relies on. So every combination is rendered here instead:
 * each sequence step, each active A/B wording, each RANDOM option, against each lead shape that
 * personalization can produce. Nothing about one campaign is assumed; the canonical copy and the
 * variable contract are the only inputs.
 */
export type CopyRenderProfile = {
  id: string;
  description: string;
  lead: LeadCopyInput;
};

export type CopyRenderDefect = {
  position: number;
  role: string;
  variantLabel: string;
  profileId: string;
  randomPath: number[];
  field: "variables" | "subject" | "body";
  reason: string;
};

export type RenderedCopySample = {
  position: number;
  role: string;
  variantLabel: string;
  profileId: string;
  randomPath: number[];
  subject: string;
  body: string;
};

export type CopyRenderQaReport = {
  ok: boolean;
  steps: number;
  variants: number;
  profiles: number;
  randomExpressions: number;
  randomOptions: number;
  renderings: number;
  defects: CopyRenderDefect[];
  samples: RenderedCopySample[];
};

const NOW = 1_700_000_000_000;

const APPROVED_PERSONALIZATION = {
  status: "approved" as const,
  line: "Their site describes a distributed production team.",
  basis: "prospect_specific" as const,
  provenanceKey: "research:company-site",
  sourceUrl: "https://example.test/capabilities",
  sourcedAt: NOW,
};

function lead(overrides: Partial<LeadCopyInput>): LeadCopyInput {
  return {
    dataDeployable: true,
    qualificationStatus: "qualified",
    firstName: "Alex",
    firstNameTrusted: true,
    ...overrides,
  };
}

/**
 * The lead shapes copy has to survive, independent of any campaign.
 *
 * Each one exercises a different materialization outcome: a trusted name with approved
 * prospect-specific personalization, a trusted name on the category fallback, and every way a
 * name or a personalization line can be missing, untrusted or rejected.
 */
export const DEFAULT_COPY_RENDER_PROFILES: readonly CopyRenderProfile[] = [
  {
    id: "named-lead-with-approved-personalization",
    description: "trusted first name and an approved, sourced prospect-specific line",
    lead: lead({ personalization: APPROVED_PERSONALIZATION }),
  },
  {
    id: "named-lead-on-category-fallback",
    description: "trusted first name with no personalization line at all",
    lead: lead({}),
  },
  {
    id: "missing-name",
    description: "no first name on the record",
    lead: lead({ firstName: undefined, firstNameTrusted: false, personalization: APPROVED_PERSONALIZATION }),
  },
  {
    id: "untrusted-name",
    description: "a first name the record does not vouch for",
    lead: lead({ firstName: "alex", firstNameTrusted: false }),
  },
  {
    id: "blank-name",
    description: "a first name that is only whitespace",
    lead: lead({ firstName: "   " }),
  },
  {
    id: "unsafe-name-characters",
    description: "a first name carrying markup or merge syntax",
    lead: lead({ firstName: "Alex {{greeting}}" }),
  },
  {
    id: "overlong-name",
    description: "a first name past the length a greeting line may carry",
    lead: lead({ firstName: "A".repeat(150) }),
  },
  {
    id: "rejected-personalization",
    description: "a personalization line that review did not approve",
    lead: lead({ personalization: { ...APPROVED_PERSONALIZATION, status: "weak" } }),
  },
  {
    id: "unsourced-personalization",
    description: "an approved line with no usable source",
    lead: lead({ personalization: { ...APPROVED_PERSONALIZATION, sourceUrl: undefined } }),
  },
  {
    id: "personalization-unavailable",
    description: "personalization switched off or unavailable for this lead",
    lead: lead({ personalization: { status: "disabled" } }),
  },
] as const;

function variantLabel(index: number): string {
  return index === 0 ? "main wording" : `alternate wording ${index}`;
}

/**
 * Renders every step x wording x RANDOM option x lead profile and reports what would not send.
 *
 * Fails closed by construction: a rendering that throws is recorded as a defect rather than
 * skipped, so an unresolved variable, unresolved spintax or malformed greeting always surfaces.
 */
export function renderCopyQa(args: {
  canonical: CanonicalCopyStep[];
  contract: LeadVariableContract;
  profiles?: readonly CopyRenderProfile[];
  maxRenderingsPerVariant?: number;
}): CopyRenderQaReport {
  const profiles = args.profiles ?? DEFAULT_COPY_RENDER_PROFILES;
  if (profiles.length === 0) throw new Error("copy render QA needs at least one lead profile");
  if (args.canonical.length === 0) throw new Error("copy render QA needs at least one sequence step");
  const defects: CopyRenderDefect[] = [];
  const samples: RenderedCopySample[] = [];
  // Materialization depends on the lead and the contract, never on which email is being rendered.
  const materialized = profiles.map((profile) => ({
    profile,
    variables: materializeLeadCopy(profile.lead, args.contract).variables,
  }));
  let variants = 0;
  let randomExpressions = 0;
  let randomOptions = 0;

  for (const step of args.canonical) {
    if (step.variants.length === 0) {
      defects.push({
        position: step.position, role: step.role, variantLabel: "none", profileId: "none",
        randomPath: [], field: "body", reason: "the step has no wording to send",
      });
      continue;
    }
    step.variants.forEach((variant, variantIndex) => {
      variants += 1;
      const label = variantLabel(variantIndex);
      for (const expression of instantlyRandomExpressions(`${variant.subject}\n${variant.body}`)) {
        randomExpressions += 1;
        randomOptions += expression.length;
      }
      for (const { profile, variables } of materialized) {
        const variableDefects = inspectLeadCopyVariables(variables);
        if (variableDefects.length > 0) {
          for (const reason of variableDefects) {
            defects.push({
              position: step.position, role: step.role, variantLabel: label, profileId: profile.id,
              randomPath: [], field: "variables", reason,
            });
          }
          continue;
        }
        for (const field of ["subject", "body"] as const) {
          const template = variant[field];
          let renderings: LeadCopyRendering[];
          try {
            renderings = enumerateLeadCopyRenderings(template, variables, args.maxRenderingsPerVariant);
          } catch (error) {
            defects.push({
              position: step.position, role: step.role, variantLabel: label, profileId: profile.id,
              randomPath: [], field,
              reason: error instanceof Error ? error.message : "the copy could not be rendered",
            });
            continue;
          }
          for (const rendering of renderings) {
            // enumerateLeadCopyRenderings already fails closed; re-inspecting the returned text
            // keeps the report honest if the renderer is ever relaxed.
            for (const reason of inspectRenderedLeadCopy(rendering.text)) {
              defects.push({
                position: step.position, role: step.role, variantLabel: label, profileId: profile.id,
                randomPath: rendering.randomPath, field, reason,
              });
            }
            if (field === "body") {
              samples.push({
                position: step.position, role: step.role, variantLabel: label, profileId: profile.id,
                randomPath: rendering.randomPath, subject: variant.subject, body: rendering.text,
              });
            }
          }
        }
      }
    });
  }

  return {
    ok: defects.length === 0,
    steps: args.canonical.length,
    variants,
    profiles: profiles.length,
    randomExpressions,
    randomOptions,
    renderings: samples.length,
    defects,
    samples,
  };
}

/** Throws unless every wording rendered safely for every lead profile. */
export function assertCopyRendersForEveryLead(report: CopyRenderQaReport): void {
  if (report.ok) return;
  const first = report.defects[0];
  throw new Error(
    `copy does not render safely: email ${first.position} (${first.role}), ${first.variantLabel}, ${first.profileId}: ${first.reason}`,
  );
}

/** Every distinct RANDOM option in the canonical copy, so coverage can be asserted, not assumed. */
export function randomOptionsInCanonicalCopy(canonical: CanonicalCopyStep[]): string[] {
  const options = new Set<string>();
  for (const step of canonical) {
    for (const variant of step.variants) {
      for (const expression of instantlyRandomExpressions(`${variant.subject}\n${variant.body}`)) {
        for (const option of expression) options.add(option);
      }
    }
  }
  return [...options];
}
