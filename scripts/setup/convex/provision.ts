import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { loadCredential, storeCredential } from "../environment.ts";
import type { ConvexCommandResult, ConvexCommandTransport } from "../validators/convex.ts";
import {
  availableRegions,
  functionsFromFunctionSpec,
  missingRuntimeFunctions,
  checkDeploymentReference,
  checkProjectName,
  commandTarget,
  creationTarget,
  decideTarget,
  deploymentFromDeployKey,
  deploymentUrl,
  PREFERRED_REGION,
  PRODUCTION_REFERENCE,
  isServiceToken,
  readCreatedProject,
  readDeployKey,
  refusedRegion,
  urlFromFunctionSpec,
} from "./reference.ts";

/**
 * Setting up a client's own Convex backend, start to finish, without asking them to
 * understand Convex.
 *
 * Everything a first-time client used to do by hand happens here: the project, the production
 * deployment, the deploy key, the shared service token, putting that token where the backend
 * can read it, pushing the functions, and proving afterwards that they are actually live. The
 * client picks a name and, once, signs in through their browser.
 *
 * Four rules shape the design.
 *
 * Nothing secret is ever printed or passed on a command line. The deploy key is written
 * straight from Convex into the local environment file by the Convex CLI itself, and the
 * service token reaches the backend through a temporary file that is deleted immediately.
 * A value on a command line is visible to every other process on the machine.
 *
 * Nothing is created before the target is confirmed. Provisioning is the one irreversible
 * part, so the team, project and deployment are decided and shown first, and a deployment
 * that belongs to somebody else is refused outright rather than validated against.
 *
 * Re-running is normal, not exceptional. Setup gets interrupted — a browser login, a closed
 * laptop, a wrong name typed, a deployment that would not start. Every step therefore asks
 * what already exists before it builds anything, so a second run continues rather than
 * creating a second project.
 *
 * Progress is written down the instant it happens, not at the end. Convex creates a project
 * and its production deployment in two separate calls, and the second one can fail on its
 * own. If the first were not recorded immediately, a re-run would have nothing to continue
 * from: it would ask for a name again and build a second project beside the first. So the
 * project is recorded before the deployment exists, and the deployment before anything is
 * pushed to it.
 */

export const CONVEX_SETUP_SECTION = "convex_backend";

/**
 * What the campaign runtime will call, and therefore what "deployed" has to mean.
 *
 * The last step of setup proves the client's database is genuinely working. The proof it used
 * to look for was a single function name searched for in Convex's output as plain text, and
 * it never once passed against a real deployment: `function-spec` spells a function
 * `pipeline.js:start`, so the string `pipeline:start` could not appear. A fully deployed,
 * perfectly working database was reported to the client as unconfirmed.
 *
 * The replacement is not a looser check but a stricter and more honest one. This is every
 * function the scheduled Railway runner holds a reference to: if one of them is missing, the
 * campaign cannot run, whatever else the deployment contains. Written in the calling form the
 * runtime itself uses, so there is one spelling to maintain and the translation to Convex's
 * reporting form happens in one place.
 *
 * A test pins this list against the runtime's own references, so a function added there
 * cannot quietly go unverified here.
 */
export const REQUIRED_RUNTIME_FUNCTIONS: readonly string[] = [
  "pipeline:advanceSourcingBatch",
  "pipeline:applySourcingEmployment",
  "pipeline:applySourcingQualification",
  "pipeline:completeLeadUpload",
  "pipeline:completeProviderRequest",
  "pipeline:fail",
  "pipeline:failProviderRequest",
  "pipeline:findSourcedPeople",
  "pipeline:finish",
  "pipeline:getLeadUploadCandidate",
  "pipeline:getProviderRequest",
  "pipeline:getSourcingBatch",
  "pipeline:importSourcedCandidates",
  "pipeline:ingestSourcingVerifications",
  "pipeline:listEligibleLeadUploads",
  "pipeline:listHeldCandidates",
  "pipeline:listSourcedCandidateIds",
  "pipeline:markLeadUploadAttempted",
  "pipeline:markLeadUploadNeedsReview",
  "pipeline:markProviderRequestAttempted",
  "pipeline:markProviderRequestNeedsReview",
  "pipeline:openSourcingBatch",
  "pipeline:prepareLeadUpload",
  "pipeline:prepareProviderRequest",
  "pipeline:recordInfrastructureState",
  "pipeline:recordInstantlyCampaign",
  "pipeline:recordProviderRequestExternalRun",
  "pipeline:recoverLeadUpload",
  "pipeline:sourcingAllowance",
  "pipeline:start",
  "pipeline:syncBackgroundUploadApproval",
  "pipeline:syncSourcingEnvelope",
];

/** The runtime's entry point, named separately because it is the one worth saying out loud. */
export const VERIFIED_FUNCTION = "pipeline:start";

const DEPLOY_KEY_VARIABLE = "CONVEX_DEPLOY_KEY";
const URL_VARIABLE = "CONVEX_URL";
const SERVICE_TOKEN_VARIABLE = "PIPELINE_SERVICE_TOKEN";

export type GuidedConvexIo = {
  /** A heading and lines, in the client's language. Never receives a secret. */
  show(lines: string[]): Promise<void>;
  /** Free text, such as a project name. */
  ask(question: string): Promise<string>;
  /** An explicit yes or no. Anything other than a clear yes is a no. */
  confirm(question: string): Promise<boolean>;
};

export type GuidedConvexFileSystem = {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  mkdir(path: string, options: { recursive: true }): Promise<void>;
  writeFile(path: string, data: string, options: { encoding: "utf8"; mode: number }): Promise<void>;
  rm(path: string, options: { force: boolean }): Promise<void>;
  exists(path: string): Promise<boolean>;
};

export type GuidedConvexOptions = {
  repositoryRoot: string;
  io: GuidedConvexIo;
  transport: ConvexCommandTransport;
  fileSystem: GuidedConvexFileSystem;
  /** Whether this machine has already signed in to Convex. */
  hasConvexLogin: () => Promise<boolean>;
  randomToken?: () => string;
  /** Supplied by tests so a run is deterministic. */
  temporaryName?: () => string;
  /** The region asked for first. Overridden only by what Convex says the team may use. */
  preferredRegion?: string;
};

/** The untracked marker recording which backend this setup created for this folder. */
export const PROVENANCE_PATH = ".techify/convex-setup.json";

/**
 * How far this folder's backend got.
 *
 * Convex builds a client's database in two irreversible steps, and the marker has to be able
 * to describe the gap between them — otherwise an interrupted run is indistinguishable from
 * one that never started, and the next run duplicates the work.
 *
 * - `creating`            a project was asked for; nobody knows yet whether it exists.
 * - `project_created`     the project exists. Its production deployment may not.
 * - `deployment_created`  both exist. The key, the token or the push may still be missing.
 * - `connected`           the deployment is known by name and the key names it too.
 */
export type ConvexSetupStage = "creating" | "project_created" | "deployment_created" | "connected";

/**
 * What this setup created for this folder: the team, the project and the deployment
 * reference it targets, the region it sits in, the deployment Convex issued, and how far the
 * work got.
 *
 * All of it is recorded so a re-run addresses exactly the same place rather than working it
 * out again, and so a folder pointing somewhere else is recognised as such.
 */
export type ConvexProvenance = {
  team: string | null;
  project: string;
  reference: string;
  /** Null until Convex has issued a key that names the deployment. */
  deployment: string | null;
  region: string | null;
  stage: ConvexSetupStage;
};

export function readProvenance(raw: string): ConvexProvenance | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const value = parsed as Record<string, unknown>;
  if (typeof value.project !== "string" || typeof value.reference !== "string") return null;
  const deployment = typeof value.deployment === "string" && value.deployment ? value.deployment : null;
  const stages: ConvexSetupStage[] = ["creating", "project_created", "deployment_created", "connected"];
  const recorded = stages.find((stage) => stage === value.stage);
  return {
    team: typeof value.team === "string" ? value.team : null,
    project: value.project,
    reference: value.reference,
    deployment,
    region: typeof value.region === "string" ? value.region : null,
    // A marker written before stages existed recorded only finished work, so a deployment
    // name in it means the same thing `connected` means now.
    stage: recorded ?? (deployment === null ? "creating" : "connected"),
  };
}

async function provisionedHere(options: GuidedConvexOptions): Promise<ConvexProvenance | null> {
  try {
    return readProvenance(
      await options.fileSystem.readFile(resolve(options.repositoryRoot, PROVENANCE_PATH), "utf8"),
    );
  } catch {
    return null;
  }
}

/**
 * Writes down what exists, and says whether it managed to.
 *
 * The caller has to know. This marker is the only record that a project was created, so a run
 * that creates one and cannot write it down has produced something a re-run can neither find
 * nor avoid duplicating. That is worth stopping for, which is why the failure is returned
 * rather than swallowed.
 */
async function recordProvisioned(
  options: GuidedConvexOptions,
  provenance: ConvexProvenance,
): Promise<boolean> {
  try {
    // The folder may not exist on a first run.
    await options.fileSystem.mkdir(resolve(options.repositoryRoot, ".techify"), { recursive: true });
    await options.fileSystem.writeFile(
      resolve(options.repositoryRoot, PROVENANCE_PATH),
      `${JSON.stringify(provenance, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether Convex stopped because it wanted to ask which team to use.
 *
 * The CLI refuses to prompt when its input is not a terminal, which is how this flow runs it,
 * so a multi-team account fails immediately and visibly instead of waiting forever on a
 * question nobody can see. This recognises that particular refusal so the client can be asked
 * the question properly. It is control flow, not identity: if the match were ever wrong the
 * result is that the client is asked, which is never unsafe.
 */
export function needsTeamChoice(result: ConvexCommandResult): boolean {
  const output = `${result.stdout} ${result.stderr}`.toLowerCase();
  return output.includes("non-interactive") || output.includes("team:");
}

export type GuidedConvexResult = {
  status: "complete" | "refused" | "failed";
  /** Lines already shown to the client. Returned so a caller can log them. */
  summary: string[];
  deployment?: string;
  project?: string;
  reason?: string;
};

function defaultToken(): string {
  return randomBytes(32).toString("hex");
}

/** Every value that could identify a deployment, and nothing that could authenticate to one. */
type Existing = {
  deployKeyPresent: boolean;
  deployKeyInvalid: boolean;
  deployment: string | null;
  url: string | null;
  serviceTokenPresent: boolean;
  serviceToken: string | null;
};

async function readExisting(repositoryRoot: string): Promise<Existing> {
  const [deployKey, url, serviceToken] = await Promise.all([
    loadCredential(repositoryRoot, DEPLOY_KEY_VARIABLE),
    loadCredential(repositoryRoot, URL_VARIABLE),
    loadCredential(repositoryRoot, SERVICE_TOKEN_VARIABLE),
  ]);
  const deployKeyValue = deployKey.presence === "present" ? deployKey.value.trim() : null;
  const deployKeyIsPlaceholder = deployKeyValue === "<YOUR_CONVEX_DEPLOY_KEY>";
  const deployment = deployKeyValue !== null && !deployKeyIsPlaceholder
    ? deploymentFromDeployKey(deployKeyValue)
    : null;
  return {
    deployKeyPresent: deployKeyValue !== null && !deployKeyIsPlaceholder,
    deployKeyInvalid: deployKeyValue !== null && !deployKeyIsPlaceholder && deployment === null,
    deployment,
    url: url.presence === "present" ? url.value : null,
    serviceTokenPresent: serviceToken.presence === "present",
    serviceToken: serviceToken.presence === "present" ? serviceToken.value : null,
  };
}

/**
 * Run one Convex CLI command with no secret on its command line, signed in as the client.
 *
 * The deploy key is deliberately kept out of the environment, and that is load-bearing rather
 * than tidy. Convex has two separate credentials: the account you signed in with, which can
 * see your teams and projects, and a deploy key, which authenticates to one deployment and
 * nothing else. When `CONVEX_DEPLOY_KEY` is set the CLI uses it for everything — including
 * the calls that have to look a team and project up — and those fail, because a deployment
 * key is not an account credential.
 *
 * The CLI reads `.env` itself, so simply not passing the key is not enough: it has to be set
 * to empty, which the CLI reads as absent. Otherwise every command here would start failing
 * the moment the key is saved, which is exactly halfway through a first setup.
 *
 * The one command that does use the key is `deploy`, and it asks for it by name with
 * `--env-file`. Everything else names its target with the fully qualified reference, which
 * identifies one deployment as precisely as a key does.
 */
async function convex(
  options: GuidedConvexOptions,
  args: string[],
  extraEnv: Record<string, string | undefined> = {},
): Promise<ConvexCommandResult> {
  return await options.transport({
    command: process.execPath,
    args: [resolve(options.repositoryRoot, "node_modules/convex/bin/main.js"), ...args],
    cwd: options.repositoryRoot,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      [DEPLOY_KEY_VARIABLE]: "",
      ...extraEnv,
    },
    timeoutMs: args[0] === "login" ? 330_000 : 180_000,
  });
}

/** Where the real reason a Convex command failed is kept, for the coding agent rather than the client. */
export const DIAGNOSTIC_PATH = ".techify/convex-setup.log";

const MAXIMUM_DIAGNOSTIC_LENGTH = 32_000;

/**
 * How much of one command's output is kept.
 *
 * A whole `function-spec` answer is about a hundred and sixty thousand characters, and
 * writing one into the log pushed everything else out of it — including, on the one occasion
 * it mattered, the evidence that the deployment was fine. A command that has a summary worth
 * writing gets the summary instead; anything else is cut, and says that it was.
 */
const MAXIMUM_ENTRY_LENGTH = 4_000;

function shorten(text: string): string {
  return text.length <= MAXIMUM_ENTRY_LENGTH
    ? text
    : `${text.slice(0, MAXIMUM_ENTRY_LENGTH)}\n[... ${text.length - MAXIMUM_ENTRY_LENGTH} more characters not kept]`;
}

/**
 * What the verification actually found, in a few lines instead of the whole deployment.
 *
 * This is the line somebody reads when a client's setup will not confirm, so it says the
 * thing that decides it: which functions the campaign needs and could not find. The full
 * report answers that question far worse than one sentence does.
 */
export function describeVerification(
  spec: ConvexCommandResult,
  missing: string[] | null,
): string | undefined {
  if (spec.exitCode !== 0 || spec.timedOut || spec.launchFailed) return undefined;
  const deployed = functionsFromFunctionSpec(spec.stdout);
  if (missing === null || deployed === null) {
    return `Convex answered, but its report of the deployed functions could not be read.`
      + ` It was ${spec.stdout.length} characters and did not parse as a function listing.`;
  }
  return [
    `the deployment exposes ${deployed.length} functions;`
      + ` the campaign runtime needs ${REQUIRED_RUNTIME_FUNCTIONS.length} of them.`,
    `missing: ${missing.join(", ")}`,
  ].join("\n");
}

/**
 * Convex's own words, with anything that could authenticate taken out.
 *
 * The log is a local file rather than a screen, but it is still the wrong place for a key: it
 * outlives the run, and somebody will eventually paste it into a support thread.
 */
export function redactSecrets(text: string): string {
  return text
    // A project- or preview-scoped key carries the team and project too, so the name part
    // may itself contain colons. What identifies all of them is the material after the bar.
    .replace(/\b(?:prod|dev|project|preview):[a-z0-9:-]+\|\S+/gi, "[deploy key removed]")
    .replace(/\b[a-f0-9]{64}\b/g, "[token removed]");
}

/**
 * Records what actually went wrong, where the coding agent can read it and the client never has to.
 *
 * The client is owed a sentence they can act on, and nothing more; a failure they cannot
 * diagnose is not theirs to diagnose. But somebody has to be able to tell a refused region
 * from an expired login, and the generic sentence on its own turned a live failure into a
 * guessing game. So the sentence stays, and Convex's own words are kept here.
 */
async function recordFailure(
  options: GuidedConvexOptions,
  step: string,
  result: ConvexCommandResult,
  summary?: string,
): Promise<void> {
  const entry = [
    `--- ${new Date().toISOString()} ${step}`,
    `exit ${result.exitCode}`
      + (result.timedOut ? " (timed out)" : "")
      + (result.launchFailed ? " (could not start)" : ""),
    shorten(redactSecrets(summary ?? `${result.stdout}\n${result.stderr}`).trim()),
    "",
  ].join("\n");
  try {
    const path = resolve(options.repositoryRoot, DIAGNOSTIC_PATH);
    let existing = "";
    try {
      existing = await options.fileSystem.readFile(path, "utf8");
    } catch {
      // A first failure in this folder. The log starts here.
    }
    const combined = `${existing}${entry}`;
    await options.fileSystem.mkdir(resolve(options.repositoryRoot, ".techify"), { recursive: true });
    await options.fileSystem.writeFile(
      path,
      combined.length > MAXIMUM_DIAGNOSTIC_LENGTH ? combined.slice(-MAXIMUM_DIAGNOSTIC_LENGTH) : combined,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    // A diagnostic that cannot be written is not a reason to fail differently. The client
    // still gets the same sentence, and the run still stops in the same place.
  }
}

function failed(result: ConvexCommandResult): boolean {
  return result.exitCode !== 0 || Boolean(result.timedOut) || Boolean(result.launchFailed);
}

/**
 * Whether the deployment is there, is not there, or could not be asked about.
 *
 * Read-only, and the cheapest question Convex will answer about a single deployment: listing
 * variable names neither creates nor changes anything. It is asked in two places — before
 * creating, so an interrupted run does not make a second deployment, and after creating, so
 * setup never reports a database it has not seen.
 *
 * The third answer is the important one. "Not there" and "could not ask" look identical from
 * an exit code, and treating the second as the first is how a login problem turned into "your
 * database was created but could not be started" — a sentence about the wrong thing entirely,
 * pointing the client at a step that had worked. So only Convex actually saying the
 * deployment is missing counts as missing; anything else stops the run and is reported as
 * what it is.
 */
export function readDeploymentPresence(result: ConvexCommandResult): "present" | "absent" | "unknown" {
  if (result.exitCode === 0 && !result.timedOut && !result.launchFailed) return "present";
  // Convex names the reference it could not find. Every other failure — no access to the
  // project, a credential it would not accept, a network that did not answer — is unknown.
  return /deployment\b[^\n]*\bnot found/i.test(`${result.stdout}\n${result.stderr}`)
    ? "absent"
    : "unknown";
}

async function deploymentPresence(options: GuidedConvexOptions, target: string): Promise<{
  state: "present" | "absent" | "unknown";
  result: ConvexCommandResult;
}> {
  const result = await convex(options, ["env", "list", "--names-only", "--deployment", target]);
  return { state: readDeploymentPresence(result), result };
}

/**
 * Creates the project's shared production deployment.
 *
 * Two things are stated outright that Convex would otherwise work out for itself only when it
 * has a terminal to fall back on, and this runs it without one:
 *
 * The reference is fully qualified. `team:project:production` resolves from nothing but its
 * own words; the shorter `project:production` is read as a deployment inside whichever
 * project the folder already points at, which in a folder being set up for the first time is
 * no project at all, and the command is refused before anything is created.
 *
 * The region is named. Without a terminal Convex neither prompts for one nor falls back to
 * the team's default, so an unstated region is no region. When the team cannot use the one
 * asked for, Convex answers with the ones it can, and the first of those is used.
 */
async function createProductionDeployment(options: GuidedConvexOptions, target: string, preferred: string): Promise<
  { ok: true; region: string } | { ok: false; result: ConvexCommandResult }
> {
  const attempt = async (region: string): Promise<ConvexCommandResult> => await convex(options, [
    "deployment", "create", target, "--type", "prod", "--default", "--region", region,
  ]);

  let region = preferred;
  let created = await attempt(region);
  if (failed(created) && refusedRegion(`${created.stdout}\n${created.stderr}`)) {
    const alternative = availableRegions(`${created.stdout}\n${created.stderr}`)
      .find((offered) => offered !== region);
    if (alternative !== undefined) {
      region = alternative;
      created = await attempt(region);
    }
  }
  return failed(created) ? { ok: false, result: created } : { ok: true, region };
}

export async function runGuidedConvexSetup(options: GuidedConvexOptions): Promise<GuidedConvexResult> {
  const summary: string[] = [];
  const say = async (lines: string[]): Promise<void> => {
    summary.push(...lines);
    await options.io.show(lines);
  };

  // ---- 1. Signing in is the one step that needs a person and a browser ----------------
  if (!await options.hasConvexLogin()) {
    await say([
      "CONNECT YOUR CAMPAIGN DATABASE",
      "",
      "Opening Convex authorization in your browser.",
      "Sign in or create your account there. Setup will continue automatically after authorization.",
    ]);
    const login = await convex(options, [
      "login", "--login-flow", "poll", "--no-open", "--device-name", "Techify campaign setup",
    ]);
    if (failed(login)) {
      await recordFailure(options, "authorizing Convex", login);
      await say([
        "Convex authorization did not finish. No database was created or changed.",
        "The details have been saved for your coding agent.",
      ]);
      return { status: "failed", summary, reason: "convex_login_failed" };
    }
  }

  const existing = await readExisting(options.repositoryRoot);

  if (existing.deployKeyInvalid) {
    await say([
      "SETUP STOPPED",
      "",
      "The saved Convex connection entry is not a valid deployment key.",
      "It was not changed, and no database was created or modified.",
      "",
      "Your coding agent can find out why before setup continues.",
    ]);
    return { status: "failed", summary, reason: "existing_deploy_key_invalid" };
  }

  // ---- 2. Never silently attach to a backend this setup did not create ----------------
  const ours = await provisionedHere(options);
  let confirmedByClient = false;
  if (existing.deployment && existing.deployment !== ours?.deployment) {
    await say([
      "A DATABASE IS ALREADY CONNECTED",
      "",
      "This folder is already pointing at a campaign database that setup did not create.",
      "It may belong to a different campaign.",
      "",
      "If you carry on, this campaign will use that database and write to it.",
    ]);
    confirmedByClient = await options.io.confirm(
      "Do you want to use the database already connected to this folder?",
    );
    if (!confirmedByClient) {
      await say([
        "SETUP STOPPED",
        "",
        "Nothing was changed and no database was contacted.",
        "",
        "Your coding agent can check this folder before setup continues.",
      ]);
      return { status: "refused", summary, reason: "unconfirmed_existing_deployment" };
    }
  }

  // ---- 3. Continue an interrupted run rather than building a second of everything -----
  // The saved key is the authority on which deployment this folder uses; the marker stands in
  // when a run got far enough to make one but not far enough to save a key for it.
  let deployment = existing.deployment ?? ours?.deployment ?? null;
  let projectName = ours?.project ?? null;
  let reference = ours?.reference ?? null;
  let team: string | null = ours?.team ?? null;
  let region: string | null = ours?.region ?? null;
  let stage: ConvexSetupStage | null = ours?.stage ?? null;
  // Ours to write to: either this run made it, an earlier run of this setup did, or the
  // client has just said in so many words that they mean to use it.
  let ourProject = ours !== null;
  let createdNow = false;

  /** Records the marker, and stops the whole run if it cannot be written. */
  const remember = async (next: Partial<ConvexProvenance> = {}): Promise<boolean> => {
    stage = next.stage ?? stage ?? "creating";
    return await recordProvisioned(options, {
      team, project: projectName ?? "", reference: reference ?? PRODUCTION_REFERENCE,
      deployment, region, stage,
      ...next,
    });
  };

  /** Stops the run: one sentence for the client, the real reason kept for the coding agent. */
  const stopped = async (
    step: string,
    result: ConvexCommandResult,
    lines: string[],
    reason: string,
    extra: Partial<GuidedConvexResult> = {},
    // Named apart from the run's own `summary`, which is the lines the client was shown.
    detail?: string,
  ): Promise<GuidedConvexResult> => {
    await recordFailure(options, step, result, detail);
    await say([...lines, "", "The details have been saved for your coding agent."]);
    return { status: "failed", summary, reason, ...extra };
  };

  const unrecorded = async (): Promise<GuidedConvexResult> => {
    await say([
      "SETUP STOPPED",
      "",
      "Your database was created, but this folder could not keep a note of it, so running",
      "setup again would make a second one.",
      "",
      "Nothing else was changed. Your coding agent must fix the note before running this again.",
    ]);
    return { status: "failed", summary, reason: "provenance_not_written",
      ...(projectName === null ? {} : { project: projectName }) };
  };

  /** The one question a client can answer about a workspace, asked the same way everywhere. */
  const askWorkspace = async (): Promise<string | null> => {
    await say([
      "WHICH CONVEX ACCOUNT?",
      "",
      "Your Convex login belongs to more than one workspace, so we need to know which one",
      "this campaign should use.",
      "",
      "You can see the name in your Convex dashboard address, just after /t/.",
    ]);
    const answered = await options.io.ask("Which workspace should this campaign use?");
    const checked = checkProjectName(answered);
    if (!checked.ok) {
      await say([checked.problem, "", "Nothing was created. Run setup again when you have it."]);
      return null;
    }
    return checked.value;
  };

  /** Creates the project, asking which workspace only if Convex says it has to. */
  const createProject = async (name: string): Promise<ConvexCommandResult | null> => {
    // Most people belong to one Convex team, and Convex picks it without being asked. When
    // somebody belongs to several it has to be told which, so the first attempt runs with no
    // terminal attached: Convex then refuses to ask rather than waiting on a question the
    // client cannot see, and we ask it properly instead.
    let created = await convex(options, ["project", "create", name]);
    if (failed(created) && needsTeamChoice(created)) {
      const chosenTeam = await askWorkspace();
      if (chosenTeam === null) return null;
      team = chosenTeam;
      created = await convex(options, ["project", "create", name, "--team", team]);
    }
    return created;
  };

  if (stage === "creating" && projectName && deployment === null) {
    // ---- 3a. A run that asked for a project and never found out whether it got one ----
    // Nothing local can answer that, and Convex has no command that lists projects, so the
    // client is asked the one version of the question they can actually see the answer to.
    // Either way no second project is created.
    await say([
      "PICKING UP WHERE SETUP STOPPED",
      "",
      `Last time, setup began creating a database called "${projectName}" but could not`,
      "confirm it finished. Before carrying on, we need to know whether it exists, so that",
      "this run continues it rather than making a second one.",
      "",
      "Open your Convex dashboard in your browser and look at the list of projects.",
    ]);
    const alreadyThere = await options.io.confirm(
      `Do you see a project called "${projectName}" in your Convex dashboard?`,
    );
    if (alreadyThere) {
      if (team === null) {
        team = await askWorkspace();
        if (team === null) return { status: "refused", summary, reason: "team_not_provided" };
      }
      reference = reference ?? PRODUCTION_REFERENCE;
      if (!await remember({ stage: "project_created" })) return await unrecorded();
    } else {
      const created = await createProject(projectName);
      if (created === null) return { status: "refused", summary, reason: "team_not_provided" };
      if (failed(created)) {
        return await stopped("creating the project", created, [
          "Your database could not be created just now. Nothing was changed.",
          "Try again in a moment. If it keeps happening, your coding agent can find out why.",
        ], "project_create_failed");
      }
      const identified = readCreatedProject(`${created.stdout}\n${created.stderr}`);
      if (identified !== null) {
        team = identified.team;
        projectName = identified.project;
      }
      reference = reference ?? PRODUCTION_REFERENCE;
      if (!await remember({ stage: "project_created" })) return await unrecorded();
    }
  } else if (deployment && reference) {
    await say([
      "CONNECTING YOUR CAMPAIGN DATABASE",
      "",
      "You already have a database connected to this campaign. Checking it rather than making",
      "another one.",
    ]);
  } else if (deployment && !reference) {
    // A key is present but this setup has no record of the target. It was confirmed above,
    // so it is used as-is rather than re-provisioned.
    ourProject = true;
    await say([
      "CONNECTING YOUR CAMPAIGN DATABASE",
      "",
      "Using the database already connected to this campaign.",
    ]);
  } else if (projectName) {
    // A recorded project, whose deployment may or may not have been made. Both are handled
    // below, by asking Convex rather than by assuming either way.
    await say([
      "CONNECTING YOUR CAMPAIGN DATABASE",
      "",
      "Carrying on with the database setup started earlier rather than making another one.",
    ]);
  } else {
    // ---- 4. Name it, check the name, then create ------------------------------------
    let chosen: string | null = null;
    for (let attempt = 0; attempt < 3 && chosen === null; attempt += 1) {
      const answer = await options.io.ask(
        "What should we call your campaign database? Most people use their business name, in lowercase with hyphens, for example acme-operations.",
      );
      const checkedProject = checkProjectName(answer);
      if (!checkedProject.ok) {
        await say([checkedProject.problem]);
        continue;
      }
      const checkedReference = checkDeploymentReference(checkedProject.value);
      if (!checkedReference.ok) {
        await say([checkedReference.problem]);
        continue;
      }
      chosen = checkedReference.value;
    }
    if (chosen === null) {
      await say(["Setup stopped without creating anything. Run it again when you have a name ready."]);
      return { status: "refused", summary, reason: "project_name_not_provided" };
    }
    projectName = chosen;
    reference = PRODUCTION_REFERENCE;
    ourProject = true;

    // Written before the project exists, so that a run interrupted between the call and its
    // answer leaves behind the name it asked for. The next run then has something to ask the
    // client about instead of silently creating a second project of the same name.
    if (!await remember({ stage: "creating" })) {
      await say([
        "SETUP STOPPED",
        "",
        "This folder could not be written to, so setup cannot keep track of what it creates.",
        "Nothing was created. Your coding agent must fix the folder before running this again.",
      ]);
      return { status: "failed", summary, reason: "provenance_not_written" };
    }

    const created = await createProject(chosen);
    if (created === null) return { status: "refused", summary, reason: "team_not_provided" };
    if (failed(created)) {
      return await stopped("creating the project", created, [
        "Your database could not be created just now. Nothing was changed.",
        "Try again in a moment. If it keeps happening, your coding agent can find out why.",
      ], "project_create_failed");
    }

    // The project's identity comes back from Convex, because neither half of it is ours to
    // decide: the team was picked by the account, and the slug is assigned rather than taken
    // from the typed name — a name already in use comes back with a suffix. Recorded
    // immediately, because from here on a re-run must continue this project and no other.
    const identified = readCreatedProject(`${created.stdout}\n${created.stderr}`);
    if (identified !== null) {
      team = identified.team;
      projectName = identified.project;
    }
    if (!await remember({ stage: "project_created" })) return await unrecorded();
    createdNow = true;
  }

  // ---- 5. Every later command addresses this one target, by name ----------------------
  let target = commandTarget({ team, project: projectName, reference, deployment });
  if (target === null) {
    await say([
      "SETUP STOPPED",
      "",
      "Setup could not work out which database this campaign should use, so it did not",
      "touch anything. Your coding agent can find out why; nothing was changed.",
    ]);
    return { status: "failed", summary, reason: "target_unknown" };
  }

  await say([
    "YOUR CAMPAIGN DATABASE",
    "",
    `  name : ${projectName ?? reference ?? deployment}`,
    "  type : private, and used only by this campaign",
    "",
    "Everything your campaign stores will live here, and only here.",
  ]);

  // ---- 5a. The production deployment: made if missing, and confirmed either way -------
  // A project and its deployment are two separate acts in Convex, and only the first had
  // happened on the runs that stalled here. Asking first is what keeps a re-run from making
  // a second deployment, and asking again afterwards is what keeps setup from reporting a
  // database that was never actually started.
  let checked = await deploymentPresence(options, target);
  if (checked.state !== "present" && creationTarget({ team, project: projectName, reference }) === null) {
    // The only missing piece is the workspace, and the client can read it off their own
    // dashboard address. Asked once, then the project is addressed outright — and asked
    // again, because a reference without a team resolves to nothing, so the deployment may
    // have been there all along.
    const chosenTeam = await askWorkspace();
    if (chosenTeam === null) return { status: "refused", summary, reason: "team_not_provided" };
    team = chosenTeam;
    if (!await remember()) return await unrecorded();
    target = commandTarget({ team, project: projectName, reference, deployment }) ?? target;
    checked = await deploymentPresence(options, target);
  }
  if (checked.state === "unknown") {
    // Convex could not tell us. Creating now would be guessing with the one command that
    // cannot be taken back, and saying the database failed to start would be describing a
    // step that worked.
    return await stopped("checking the deployment", checked.result, [
      "Setup could not check your campaign database just now, so it stopped rather than",
      "guessing. Nothing was created or changed, and your database is untouched.",
      "",
      "Run setup again in a moment. If it stops here twice, your coding agent can find out why.",
    ], "deployment_check_failed", projectName === null ? {} : { project: projectName });
  }
  if (checked.state === "absent") {
    const creating = creationTarget({ team, project: projectName, reference });
    if (creating === null) {
      await say([
        "SETUP STOPPED",
        "",
        "Setup could not work out where to create your database, so it created nothing.",
        "Your coding agent can find out why; nothing was changed.",
      ]);
      return { status: "failed", summary, reason: "target_unknown" };
    }

    const provisioned = await createProductionDeployment(
      options, creating, options.preferredRegion ?? PREFERRED_REGION,
    );
    if (!provisioned.ok) {
      return await stopped("starting the deployment", provisioned.result, [
        "Your database was created but could not be started. Nothing else was changed.",
        "Run setup again and it will carry on from here, with the same database.",
      ], "deployment_create_failed", projectName === null ? {} : { project: projectName });
    }
    region = provisioned.region;
    target = commandTarget({ team, project: projectName, reference, deployment }) ?? creating;

    // Confirmed against Convex rather than inferred from the command having exited well.
    const confirmed = await deploymentPresence(options, target);
    if (confirmed.state !== "present") {
      return await stopped("confirming the deployment", confirmed.result, [
        "Your database was created but could not be confirmed as started. Nothing else was",
        "changed. Run setup again and it will carry on from here, with the same database.",
      ], "deployment_not_found", projectName === null ? {} : { project: projectName });
    }
    createdNow = true;
  }
  if (ourProject && stage !== "connected") {
    if (!await remember({ stage: "deployment_created" })) return await unrecorded();
  }

  // ---- 6. The deploy key, written by Convex straight into the local file --------------
  if (!existing.deployKeyPresent) {
    const temporary = resolve(options.repositoryRoot, options.temporaryName?.() ?? ".convex-key.tmp");
    const issued = await convex(options, [
      "deployment", "token", "create", "techify-campaign-setup",
      "--deployment", target, "--save-env", temporary,
    ]);
    if (failed(issued)) {
      await options.fileSystem.rm(temporary, { force: true });
      return await stopped("connecting the database", issued, [
        "Your database could not be connected. Nothing was deployed.",
        "Run setup again to continue.",
      ], "deploy_key_failed", deployment === null ? {} : { deployment });
    }
    let issuedKey = "";
    try {
      const contents = await options.fileSystem.readFile(temporary, "utf8");
      const match = /^CONVEX_DEPLOY_KEY=(.*)$/m.exec(contents);
      issuedKey = (match?.[1] ?? "").trim().replace(/^(['"])([\s\S]*)\1$/, "$2");
    } finally {
      // The temporary file holds a live key. It goes whether or not reading it worked.
      await options.fileSystem.rm(temporary, { force: true });
    }
    // The key names its own deployment in a fixed field, and says whether that deployment is
    // a production one. That is the identity and the type — both read from a structured value
    // Convex issued, not from anything it printed for a person to read.
    const issuedScope = readDeployKey(issuedKey);
    if (issuedScope === null || (deployment !== null && issuedScope.deployment !== deployment)) {
      await say([
        "SETUP STOPPED",
        "",
        "Your Convex project and production deployment exist, but setup could not create a",
        "valid connection key. Nothing was installed into the database.",
        "",
        "Run setup again. If it stops here a second time, your coding agent can find out why.",
      ]);
      return { status: "failed", summary, reason: "deploy_key_mismatch" };
    }
    if (ourProject && issuedScope.scope !== "prod") {
      // A development deployment is a personal scratch space. A client's campaign data and a
      // background job running continuously do not belong on one, so this fails rather than
      // quietly building the campaign somewhere it should not live.
      await say([
        "Your database was not set up as a live one, so nothing was deployed.",
        "Your coding agent can set up a production deployment in this Convex project instead.",
      ]);
      return { status: "failed", summary, reason: "deployment_not_production" };
    }
    deployment = issuedScope.deployment;
    await storeCredential(options.repositoryRoot, DEPLOY_KEY_VARIABLE, issuedKey);
  }

  // ---- 6a. Confirm the target before anything is written to it -----------------------
  const decision = decideTarget({
    deployment,
    provisionedByThisSetup: createdNow || ourProject || deployment === ours?.deployment,
    confirmedByClient,
  });
  if (!decision.ok) {
    await say(["SETUP STOPPED", "", decision.problem, "", "Nothing was deployed."]);
    return { status: "refused", summary, reason: "target_not_confirmed" };
  }
  deployment = decision.deployment;
  projectName = projectName ?? deployment;
  reference = reference ?? PRODUCTION_REFERENCE;
  if (!await remember({ stage: "connected" })) return await unrecorded();
  target = commandTarget({ team, project: projectName, reference, deployment }) ?? target;

  // ---- 7. The shared service token, generated rather than invented --------------------
  const serviceToken = isServiceToken(existing.serviceToken)
    ? (existing.serviceToken as string)
    : (options.randomToken ?? defaultToken)();
  if (!isServiceToken(serviceToken)) {
    await say(["Setup could not prepare your database safely. Nothing was deployed."]);
    return { status: "failed", summary, reason: "service_token_invalid", deployment };
  }
  if (!existing.serviceTokenPresent || !isServiceToken(existing.serviceToken)) {
    await storeCredential(options.repositoryRoot, SERVICE_TOKEN_VARIABLE, serviceToken);
  }

  // The backend needs the same token. It travels through a file rather than an argument,
  // because a command line is readable by every other process on the machine.
  const tokenFile = resolve(options.repositoryRoot, options.temporaryName?.() ?? ".convex-token.tmp");
  let tokenSet: ConvexCommandResult;
  try {
    await options.fileSystem.writeFile(
      tokenFile, `${SERVICE_TOKEN_VARIABLE}=${serviceToken}\n`, { encoding: "utf8", mode: 0o600 },
    );
    tokenSet = await convex(options, [
      "env", "set", "--from-file", tokenFile, "--deployment", target,
    ]);
  } finally {
    await options.fileSystem.rm(tokenFile, { force: true });
  }
  if (failed(tokenSet)) {
    return await stopped("preparing the database", tokenSet, [
      "Your database could not be prepared. Nothing was deployed.",
      "Run setup again to continue.",
    ], "service_token_not_set", { deployment });
  }

  // ---- 8. Push the backend, then prove it is actually live ---------------------------
  await say(["Setting up your database now. This takes a moment."]);
  // Targeted by the key that was just saved, which names this deployment and no other, so
  // Convex does not ask which deployment is meant and cannot reach a different one.
  const deployed = await convex(options, ["deploy", "--env-file", ".env"]);
  if (failed(deployed)) {
    return await stopped("installing the campaign software", deployed, [
      "Your database is connected but is not ready yet. Nothing was lost.",
      "Run setup again and it will finish from here.",
    ], "deploy_failed", { deployment });
  }

  const spec = await convex(options, ["function-spec", "--deployment", target]);
  const missing = failed(spec) ? null : missingRuntimeFunctions(spec.stdout, REQUIRED_RUNTIME_FUNCTIONS);
  if (missing === null || missing.length > 0) {
    return await stopped("checking the campaign software", spec, [
      "Your database was set up but could not be confirmed as working. Nothing was lost.",
      "Run setup again. If it does not confirm the second time, your coding agent can find out why.",
    ], "verification_failed", { deployment }, describeVerification(spec, missing));
  }

  // The address comes from Convex's own structured report of this deployment, so it cannot
  // disagree with where the functions actually are.
  const reportedUrl = urlFromFunctionSpec(spec.stdout) ?? deploymentUrl(deployment);
  await storeCredential(options.repositoryRoot, URL_VARIABLE, reportedUrl);

  // ---- 9. Leave no deployment selector behind ----------------------------------------
  const envLocal = resolve(options.repositoryRoot, ".env.local");
  if (await options.fileSystem.exists(envLocal)) {
    // Convex writes this when it selects a deployment. Left in place it would quietly
    // redirect later commands, including ones run for a different campaign.
    await options.fileSystem.rm(envLocal, { force: true });
  }

  await say([
    "",
    "DATABASE READY",
    "",
    "  signed in        : yes",
    `  database         : ${projectName ?? deployment}`,
    "  database started : yes, and confirmed",
    "  backend deployed : yes",
    "  checked working  : yes",
    "",
    "Your campaign database is set up. Nothing has been sent and no campaign has started.",
    "",
    "The agent can now continue preparing the project.",
  ]);

  return {
    status: "complete",
    summary,
    deployment,
    ...(projectName === null ? {} : { project: projectName }),
  };
}
