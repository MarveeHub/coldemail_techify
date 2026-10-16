/**
 * Naming and targeting rules for a client's own Convex backend.
 *
 * Pure functions: nothing here runs a command, reads a file, or prints. They exist so the
 * question "is this the right place to deploy?" is answered before anything is created, and
 * so it can be tested without a Convex account.
 *
 * The rules are deliberately stricter than Convex's own. A client setting up for the first
 * time should be stopped by a sentence they can act on rather than by a server-side rejection
 * halfway through provisioning, and a starter repository should never be able to attach
 * itself to somebody else's backend by accident.
 */

/**
 * References Convex treats as meaning something other than a name.
 *
 * `dev`, `prod` and `preview` are deployment *types*, and `local` selects a local backend.
 * Passing one as a reference either fails or, worse, silently means something the client did
 * not intend.
 */
export const RESERVED_REFERENCES = new Set([
  "dev", "prod", "production", "preview", "local", "staging", "default", "new", "none",
]);

/** Short enough to collide with somebody else's idea of the same word. */
export const MINIMUM_REFERENCE_LENGTH = 3;
export const MAXIMUM_REFERENCE_LENGTH = 40;

export type NameCheck = { ok: true; value: string } | { ok: false; problem: string };

function normalize(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * The name for the client's Convex project.
 *
 * Lowercase, hyphenated and recognisably theirs, because it is what they will see in the
 * Convex dashboard for the life of the campaign.
 */
export function checkProjectName(value: unknown): NameCheck {
  const name = normalize(value);
  if (!name) return { ok: false, problem: "Enter a name for your backend project." };
  if (name.length < MINIMUM_REFERENCE_LENGTH) {
    return { ok: false, problem: `That name is too short. Use at least ${MINIMUM_REFERENCE_LENGTH} characters.` };
  }
  if (name.length > MAXIMUM_REFERENCE_LENGTH) {
    return { ok: false, problem: `That name is too long. Use at most ${MAXIMUM_REFERENCE_LENGTH} characters.` };
  }
  if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(name)) {
    return {
      ok: false,
      problem: "Use lowercase letters, numbers and hyphens only, starting and ending with a letter or number.",
    };
  }
  if (name.includes("--")) return { ok: false, problem: "Use single hyphens between words." };
  if (RESERVED_REFERENCES.has(name)) {
    return { ok: false, problem: `"${name}" is a word Convex reserves. Choose a name that describes your business.` };
  }
  return { ok: true, value: name };
}

/**
 * The name for the working deployment inside that project.
 *
 * Convex namespaces a development deployment as `dev/<reference>`, so the reference itself
 * must not be a type word: `dev` would become `dev/dev`, which is either refused or confusing.
 */
export function checkDeploymentReference(value: unknown): NameCheck {
  const reference = normalize(value);
  if (!reference) return { ok: false, problem: "Enter a name for this backend." };
  if (reference.includes("/") || reference.includes(":")) {
    return { ok: false, problem: "Use a plain name without slashes or colons." };
  }
  const named = checkProjectName(reference);
  if (!named.ok) return named;
  return { ok: true, value: named.value };
}

/**
 * The deployment this product provisions for a client.
 *
 * Every Convex project has one shared production deployment, and that is the one built to
 * serve live traffic. A development deployment is a per-person scratch space for testing
 * changes before they reach production, so a paying client's campaign data and a background
 * job running continuously do not belong on one.
 *
 * The name is fixed rather than derived from the client's project name: there is exactly one
 * of these per project, and a constant is one less thing that can drift between the command
 * that creates it and the four that address it afterwards.
 */
export const PRODUCTION_REFERENCE = "production";

export function productionReference(): string {
  return PRODUCTION_REFERENCE;
}

/**
 * The one identity the whole of setup addresses, in the strongest form available.
 *
 * Convex accepts three ways of naming a deployment, and they are not equally reliable:
 *
 * - `team:project:reference` resolves on its own, from nothing but the words in it.
 * - A deployment name — the two words and a number Convex issued — also resolves on its own.
 * - `project:reference` does not. Convex reads the first half as a project it is already
 *   pointed at, so in a folder that is not yet connected it resolves to nothing, and
 *   `deployment create` refuses it outright.
 *
 * So the team is used when it is known, the issued deployment name when it is not, and the
 * two-part form only as a last resort where a caller has neither. Deployment creation never
 * accepts that last resort; see `creationTarget`.
 */
export function commandTarget(identity: {
  team?: string | null;
  project?: string | null;
  reference?: string | null;
  deployment?: string | null;
}): string | null {
  const team = normalize(identity.team);
  const project = normalize(identity.project);
  const reference = normalize(identity.reference) || PRODUCTION_REFERENCE;
  const deployment = normalize(identity.deployment);
  if (team && project) return `${team}:${project}:${reference}`;
  if (deployment) return deployment;
  if (project) return `${project}:${reference}`;
  return null;
}

/**
 * The reference `convex deployment create` is given, or null when setup does not yet know
 * enough to create one safely.
 *
 * Deliberately stricter than `commandTarget`: creation is the irreversible step, and the only
 * reference Convex will act on is the fully qualified one. Returning null here is how the
 * flow knows to ask the client which workspace they are in rather than send a reference that
 * Convex would reject after the project already exists.
 */
export function creationTarget(identity: {
  team?: string | null;
  project?: string | null;
  reference?: string | null;
}): string | null {
  const team = normalize(identity.team);
  const project = normalize(identity.project);
  if (!team || !project) return null;
  return `${team}:${project}:${normalize(identity.reference) || PRODUCTION_REFERENCE}`;
}

/**
 * A Convex slug: what a team or a project is called in a reference and in a dashboard address.
 *
 * Deliberately narrow, because these two values are pasted straight into the reference that
 * decides where a deployment is created. Anything that is not a plain slug is treated as not
 * found rather than passed on.
 */
const SLUG = /^[a-z0-9][a-z0-9-]*$/;

/** Terminal colour codes, stripped before anything is read out of captured output. */
function plain(output: string): string {
  return output.replace(/\u001B\[[0-9;]*m/g, "");
}

/**
 * The team and project Convex actually created, read back from what `project create` reported.
 *
 * This is the one identity that cannot be known in advance and has no structured source. The
 * CLI has no machine-readable output and no command that lists teams, yet a deployment cannot
 * be created without both slugs — so they are read from the three places the same command
 * states them, in order of how hard each is to misread:
 *
 *   1. the dashboard address, `/t/<team>/<project>`, which is a URL rather than a sentence;
 *   2. the follow-on command it suggests, `deployment create <team>:<project>:dev`;
 *   3. the sentence itself, "Created project X in team Y".
 *
 * The project slug matters as much as the team: Convex assigns it, and it is not always the
 * name the client typed. A name already in use comes back with a suffix, so a setup that
 * assumed otherwise would spend the rest of the run addressing a project that does not exist.
 *
 * Nothing about the *deployment* is read here. That identity still comes only from the fixed
 * field of the key Convex issues, and from its own structured report.
 */
export function readCreatedProject(output: unknown): { team: string; project: string } | null {
  const text = plain(typeof output === "string" ? output : "");
  const patterns = [
    /\/t\/([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)/,
    /deployment create ([a-z0-9][a-z0-9-]*):([a-z0-9][a-z0-9-]*):/,
    /created project ([a-z0-9][a-z0-9-]*) in team ([a-z0-9][a-z0-9-]*)/i,
  ];
  for (const [index, pattern] of patterns.entries()) {
    const match = pattern.exec(index === 2 ? text.toLowerCase() : text);
    if (!match) continue;
    // The sentence states them the other way round from the two references.
    const [team, project] = index === 2
      ? [match[2] as string, match[1] as string]
      : [match[1] as string, match[2] as string];
    if (SLUG.test(team) && SLUG.test(project)) return { team, project };
  }
  return null;
}

/**
 * The region a client's production deployment is created in.
 *
 * Convex only picks one for itself when it has a terminal to fall back on. Run without one —
 * which is how this setup runs it, so nothing can wait on an invisible question — it is given
 * no region at all unless it is told, and a team without a default region has nowhere to put
 * the deployment. So a region is always stated, and the alias rather than the internal name,
 * because the alias is what the CLI documents and what it prints when it disagrees.
 */
export const PREFERRED_REGION = "us";

/**
 * The regions Convex says the client's team may actually use.
 *
 * When a region is refused, the CLI answers with the ones that would be accepted, each on its
 * own line as the flag that would select it. That list is the only account-specific region
 * information available without a terminal, so it is read and the first alternative used —
 * a client whose team cannot use the default region still gets a working deployment rather
 * than a failure they cannot act on.
 */
export function availableRegions(output: unknown): string[] {
  const text = plain(typeof output === "string" ? output : "");
  const found: string[] = [];
  const pattern = /--region\s+`?([a-z0-9][a-z0-9-]*)`?/g;
  let match = pattern.exec(text);
  while (match !== null) {
    const region = match[1] as string;
    if (SLUG.test(region) && !found.includes(region)) found.push(region);
    match = pattern.exec(text);
  }
  return found;
}

/** Whether Convex refused the region rather than the deployment. */
export function refusedRegion(output: unknown): boolean {
  return /invalid region/i.test(plain(typeof output === "string" ? output : ""));
}

/** The deployment URL Convex itself reports, taken from structured output only. */
export function urlFromFunctionSpec(stdout: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const url = (parsed as Record<string, unknown>).url;
  return typeof url === "string" && /^https:\/\/[a-z0-9-]+\.convex\.cloud\/?$/.test(url.trim())
    ? url.trim().replace(/\/$/, "")
    : null;
}

/**
 * The same function, written the way `function-spec` writes it.
 *
 * Convex names a function two different ways, and they are not interchangeable. Code that
 * *calls* one uses `module:export` — that is the form the campaign runtime is built from, and
 * the form a person would write. `function-spec`, which reports what is deployed, writes the
 * module as the file it compiled to: `module.js:export`. A nested module keeps its path, so
 * only the last colon separates the export.
 *
 * Confusing the two is how setup came to check a live, fully deployed database for a function
 * whose name could never appear, and then report it as not working.
 */
export function specIdentifier(reference: string): string {
  const separator = reference.lastIndexOf(":");
  if (separator < 1) return reference;
  return `${reference.slice(0, separator)}.js${reference.slice(separator)}`;
}

/**
 * The functions a deployment actually exposes, or null when Convex's report cannot be read.
 *
 * Null and "none" are deliberately different answers. A report that will not parse says
 * nothing about what is deployed, and treating it as an empty deployment would fail a
 * database that is working perfectly — which is the mistake this whole function exists to
 * stop being made again.
 */
export function functionsFromFunctionSpec(stdout: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const listed = (parsed as Record<string, unknown>).functions;
  if (!Array.isArray(listed)) return null;
  const identifiers: string[] = [];
  for (const entry of listed) {
    if (typeof entry !== "object" || entry === null) continue;
    const identifier = (entry as Record<string, unknown>).identifier;
    if (typeof identifier === "string" && identifier) identifiers.push(identifier);
  }
  return identifiers;
}

/**
 * Which of the functions the campaign runtime calls are not on the deployment.
 *
 * Read from Convex's structured report rather than searched for in its text. A substring
 * search over the whole report is what was done before, and it is wrong twice over: it
 * matches a name mentioned anywhere for any reason, and it misses the name it is actually
 * looking for whenever the two spellings differ.
 *
 * Returns null when the report could not be read at all, which the caller reports as an
 * unreadable answer rather than as a missing function.
 */
export function missingRuntimeFunctions(stdout: string, required: readonly string[]): string[] | null {
  const deployed = functionsFromFunctionSpec(stdout);
  if (deployed === null) return null;
  const present = new Set(deployed);
  return required.filter((reference) => !present.has(specIdentifier(reference)));
}

/** A deployment's public URL, derived from its name rather than typed by anyone. */
export function deploymentUrl(deploymentName: string): string {
  return `https://${deploymentName}.convex.cloud`;
}

/**
 * The deployment name inside a deploy key, or null when the key is not usable.
 *
 * Deployment-scoped keys only. A `project:` or `preview:` key authorizes more than one
 * deployment, which is exactly the ambiguity this product refuses: a key that could point
 * anywhere cannot be checked against the one place the client agreed to.
 */
export function deploymentFromDeployKey(value: unknown): string | null {
  return readDeployKey(value)?.deployment ?? null;
}

/** The scope and deployment of a usable deployment-scoped key. */
export function readDeployKey(value: unknown): { scope: "prod" | "dev"; deployment: string } | null {
  const key = typeof value === "string" ? value.trim() : "";
  const match = /^([a-z]+):([a-z0-9-]+)\|(.+)$/i.exec(key);
  if (!match) return null;
  const [, scope, deployment, material] = match;
  if (!material || /\s/.test(key)) return null;
  if (scope !== "prod" && scope !== "dev") return null;
  return { scope: scope as "prod" | "dev", deployment: deployment as string };
}

export type TargetDecision =
  | { ok: true; deployment: string }
  | { ok: false; problem: string; needsConfirmation?: boolean };

/**
 * Whether a deployment may be used for this repository.
 *
 * The rule is provenance, not a list of names. A backend this setup created is ours to use; a
 * backend that was already configured here is somebody's — possibly another client's, possibly
 * an internal one, possibly the right one pasted in by hand — and the person running setup has
 * to say so explicitly before a campaign is attached to it.
 *
 * Naming particular deployments would be weaker and worse. Weaker because it protects only the
 * ones someone remembered to list, and worse because this file ships to every client, so one
 * client's backend name would travel to all the others.
 */
export function decideTarget(options: {
  deployment: string | null;
  provisionedByThisSetup?: boolean;
  confirmedByClient?: boolean;
}): TargetDecision {
  const deployment = normalize(options.deployment);
  if (!deployment) {
    return { ok: false, problem: "No backend has been selected yet." };
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(deployment)) {
    return { ok: false, problem: "That backend name is not one Convex would have issued." };
  }
  if (options.provisionedByThisSetup !== true && options.confirmedByClient !== true) {
    return {
      ok: false,
      needsConfirmation: true,
      problem: "This folder is already pointing at a backend that setup did not create."
        + " It may belong to another campaign.",
    };
  }
  return { ok: true, deployment };
}

/**
 * A freshly generated service token.
 *
 * Thirty-two random bytes as hex, which is the shape the pipeline and the QA checker already
 * require. Generated rather than chosen so a client never invents a weak one, and never
 * reuses one from another campaign.
 */
export function isServiceToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value.trim());
}
