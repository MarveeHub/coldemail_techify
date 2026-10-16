export type PersonalizationInputStatus =
  | "approved"
  | "weak"
  | "unsafe"
  | "unavailable"
  | "disabled"
  | "error";

export type PersonalizationInput = {
  status: PersonalizationInputStatus;
  line?: string;
  basis?: "category" | "prospect_specific" | "combined";
  provenanceKey?: string;
  sourceUrl?: string;
  sourcedAt?: number;
};

export type LeadCopyInput = {
  dataDeployable: boolean;
  qualificationStatus: string;
  firstName?: string;
  firstNameTrusted: boolean;
  personalization?: PersonalizationInput;
};

export type LeadCopyVariables = {
  greeting: string;
  personalization: string;
  personalizationBasis: "category" | "prospect_specific" | "combined";
};

export type LeadCopyMaterialization = {
  eligible: boolean;
  qualificationStatus: string;
  personalizationStatus: "prospect_specific" | "category_fallback";
  variables: LeadCopyVariables;
};

type LiteralFallback = { mode?: unknown; value?: unknown; basis?: unknown; provenance_key?: unknown };
type VariableDefinition = { fallback?: LiteralFallback };

export type LeadVariableContract = {
  greetingFallback: string;
  personalizationFallback: string;
  personalizationFallbackBasis: "category";
  personalizationFallbackProvenanceKey: string;
};

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function literalFallback(variables: Record<string, VariableDefinition>, name: string): LiteralFallback {
  const fallback = variables[name]?.fallback;
  if (fallback?.mode !== "literal" || typeof fallback.value !== "string" || !fallback.value.trim()) {
    throw new Error(`${name} requires a nonblank literal fallback`);
  }
  return fallback;
}

export function parseLeadVariableContract(value: unknown): LeadVariableContract {
  const root = record(value, "variable contract");
  const variables = record(root.variables, "variable contract variables") as Record<string, VariableDefinition>;
  const greeting = literalFallback(variables, "greeting");
  const personalization = literalFallback(variables, "personalization");
  if (personalization.basis !== "category") throw new Error("personalization fallback basis must be category");
  if (typeof personalization.provenance_key !== "string" || !personalization.provenance_key.startsWith("strategy:")) {
    throw new Error("personalization fallback requires strategy provenance");
  }
  return {
    greetingFallback: (greeting.value as string).trim(),
    personalizationFallback: (personalization.value as string).trim(),
    personalizationFallbackBasis: "category",
    personalizationFallbackProvenanceKey: personalization.provenance_key,
  };
}

function trustedGreeting(firstName: string | undefined, trusted: boolean): string | undefined {
  if (!trusted || firstName === undefined) return undefined;
  const name = firstName.trim();
  if (!name || name.length > 100 || /[\r\n{}<>]/.test(name)) return undefined;
  return `Hi ${name},`;
}

function approvedProspectPersonalization(input: PersonalizationInput | undefined): {
  line: string;
  basis: "prospect_specific" | "combined";
} | undefined {
  if (input?.status !== "approved" || (input.basis !== "prospect_specific" && input.basis !== "combined")) return undefined;
  const line = input.line?.trim();
  const provenanceKey = input.provenanceKey?.trim();
  if (!line || line.length > 1000 || /[\r\n{}]/.test(line) || !provenanceKey) return undefined;
  if (!Number.isSafeInteger(input.sourcedAt) || (input.sourcedAt ?? 0) <= 0) return undefined;
  if (!input.sourceUrl) return undefined;
  try {
    const source = new URL(input.sourceUrl);
    if (source.protocol !== "https:" && source.protocol !== "http:") return undefined;
  } catch {
    return undefined;
  }
  return { line, basis: input.basis };
}

export function materializeLeadCopy(
  lead: LeadCopyInput,
  contract: LeadVariableContract,
): LeadCopyMaterialization {
  const prospectSpecific = approvedProspectPersonalization(lead.personalization);
  return {
    // Convex's hard qualification, employment, domain, verification, freshness,
    // and suppression gates remain authoritative. Optional copy data can never
    // promote or downgrade that canonical result.
    eligible: lead.dataDeployable,
    qualificationStatus: lead.qualificationStatus,
    personalizationStatus: prospectSpecific ? "prospect_specific" : "category_fallback",
    variables: {
      greeting: trustedGreeting(lead.firstName, lead.firstNameTrusted) ?? contract.greetingFallback,
      personalization: prospectSpecific?.line ?? contract.personalizationFallback,
      personalizationBasis: prospectSpecific?.basis ?? contract.personalizationFallbackBasis,
    },
  };
}

/**
 * The product's approved Instantly spintax: `{{RANDOM | option one | option two}}`.
 *
 * Parsed in exactly one place so the copy validator, the local renderer and the render QA
 * enumerator can never disagree about what is valid. Returns the options for a RANDOM
 * expression, `undefined` for any other expression, and throws when the expression claims to
 * be RANDOM but is not usable.
 */
export function parseInstantlyRandomOptions(expression: string): string[] | undefined {
  const trimmed = expression.trim();
  if (!trimmed.startsWith("RANDOM |")) return undefined;
  const options = trimmed.slice("RANDOM |".length).split("|").map((option) => option.trim());
  if (options.length < 2 || options.some((option) => !option)) {
    throw new Error("campaign copy contains invalid Instantly spintax");
  }
  return options;
}

/** Every RANDOM expression in one template, in the order a reader meets them. */
export function instantlyRandomExpressions(template: string): string[][] {
  const expressions: string[][] = [];
  for (const match of template.matchAll(/{{([^{}]*)}}/g)) {
    const options = parseInstantlyRandomOptions(match[1]);
    if (options) expressions.push(options);
  }
  return expressions;
}

/**
 * Chooses one option for each RANDOM expression, by its position in the template.
 *
 * Instantly resolves spintax at send time. Locally we resolve it ourselves so every option can
 * be proved to materialize before any copy is written to the provider.
 */
export type LeadCopyRenderOptions = {
  chooseRandomOption?: (options: string[], occurrence: number) => number;
};

const GREETING_LINE = /^[^\s,][^\n]{0,118},$/;

/**
 * The materialized values a rendered email may carry.
 *
 * Checked before substitution so a malformed value is reported as itself rather than as a
 * strange-looking body, and so a blank or multi-line greeting can never reach a recipient.
 */
export function inspectLeadCopyVariables(variables: LeadCopyVariables): string[] {
  const defects: string[] = [];
  const greeting = variables.greeting;
  if (!greeting?.trim()) defects.push("greeting is blank");
  else if (/[{}<>]/.test(greeting)) defects.push("greeting contains markup or an unresolved variable");
  else if (!GREETING_LINE.test(greeting)) defects.push(`greeting is malformed: ${JSON.stringify(greeting)}`);
  const personalization = variables.personalization;
  if (!personalization?.trim()) defects.push("personalization is blank");
  else if (/[\r\n]/.test(personalization)) defects.push("personalization spans multiple lines");
  else if (/[{}]/.test(personalization)) defects.push("personalization contains an unresolved variable");
  return defects;
}

/**
 * Everything that must not survive into copy a recipient could receive.
 *
 * Fails closed: an unresolved merge variable, unresolved spintax, a stray brace, a blank
 * rendering or a hole where a value should have been is reported rather than sent.
 */
export function inspectRenderedLeadCopy(rendered: string): string[] {
  const defects: string[] = [];
  if (!rendered.trim()) defects.push("rendered copy is blank");
  for (const name of ["greeting", "personalization"]) {
    if (rendered.includes(`{{${name}}}`)) defects.push(`rendered copy still contains {{${name}}}`);
  }
  if (/RANDOM\s*\|/.test(rendered)) defects.push("rendered copy still contains unresolved RANDOM spintax");
  const unresolved = rendered.match(/{{[^{}]*}}/)?.[0];
  if (unresolved) defects.push(`rendered copy contains an unresolved merge variable: ${unresolved}`);
  if (/[{}]/.test(rendered)) defects.push("rendered copy contains a stray merge brace");
  if (/\n[ \t]*\n[ \t]*\n/.test(rendered)) defects.push("rendered copy contains a blank paragraph");
  return defects;
}

export function renderLeadCopy(
  template: string,
  variables: LeadCopyVariables,
  options: LeadCopyRenderOptions = {},
): string {
  const variableDefects = inspectLeadCopyVariables(variables);
  if (variableDefects.length > 0) throw new Error(variableDefects[0]);
  let occurrence = 0;
  const rendered = template.replace(/{{([^{}]*)}}/g, (_match, expression: string) => {
    const random = parseInstantlyRandomOptions(expression);
    if (random) {
      const index = options.chooseRandomOption?.(random, occurrence++);
      if (index === undefined) throw new Error("copy contains an unresolved RANDOM expression");
      const chosen = random[index];
      if (chosen === undefined) throw new Error("RANDOM option selection is out of range");
      return chosen;
    }
    const name = expression.trim();
    if (name === "greeting" || name === "personalization") return variables[name];
    if (/^[A-Za-z][A-Za-z0-9]*$/.test(name)) throw new Error(`unmaterialized copy variable: ${name}`);
    throw new Error("copy contains an unsupported merge expression");
  });
  const defects = inspectRenderedLeadCopy(rendered);
  if (defects.length > 0) throw new Error(defects[0]);
  return rendered;
}

export type LeadCopyRendering = { randomPath: number[]; text: string };

/**
 * Every rendering of one template: each combination of RANDOM options, fully materialized.
 *
 * Bounded on purpose. Proving a template locally means rendering all of it, so a template whose
 * combinations exceed the ceiling is refused rather than sampled.
 */
export function enumerateLeadCopyRenderings(
  template: string,
  variables: LeadCopyVariables,
  maxRenderings = 256,
): LeadCopyRendering[] {
  const expressions = instantlyRandomExpressions(template);
  const combinations = expressions.reduce((total, options) => total * options.length, 1);
  if (combinations > maxRenderings) {
    throw new Error(`copy has ${combinations} RANDOM combinations, more than the ${maxRenderings} that can be proved locally`);
  }
  const paths: number[][] = [[]];
  for (const options of expressions) {
    const extended: number[][] = [];
    for (const path of paths) for (let index = 0; index < options.length; index += 1) extended.push([...path, index]);
    paths.length = 0;
    paths.push(...extended);
  }
  return paths.map((randomPath) => ({
    randomPath,
    text: renderLeadCopy(template, variables, { chooseRandomOption: (_options, occurrence) => randomPath[occurrence] }),
  }));
}
