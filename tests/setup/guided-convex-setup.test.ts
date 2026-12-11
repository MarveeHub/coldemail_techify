import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  availableRegions,
  checkDeploymentReference,
  checkProjectName,
  commandTarget,
  creationTarget,
  decideTarget,
  deploymentFromDeployKey,
  deploymentUrl,
  functionsFromFunctionSpec,
  missingRuntimeFunctions,
  specIdentifier,
  PREFERRED_REGION,
  PRODUCTION_REFERENCE,
  isServiceToken,
  readCreatedProject,
  refusedRegion,
  urlFromFunctionSpec,
  RESERVED_REFERENCES,
} from "../../scripts/setup/convex/reference.ts";
import {
  describeVerification,
  needsTeamChoice,
  readDeploymentPresence,
  REQUIRED_RUNTIME_FUNCTIONS,
  readProvenance,
  redactSecrets,
  runGuidedConvexSetup,
  DIAGNOSTIC_PATH,
  PROVENANCE_PATH,
  VERIFIED_FUNCTION,
  type GuidedConvexFileSystem,
  type GuidedConvexIo,
} from "../../scripts/setup/convex/provision.ts";
import type { ConvexCommandResult } from "../../scripts/setup/validators/convex.ts";

/**
 * Guided Convex setup, as a first-time client meets it.
 *
 * No Convex account, network, project or deployment exists in this suite: every command is
 * served by a recorder. That is deliberate rather than convenient — provisioning is the one
 * irreversible thing setup does, so the tests that decide whether it is safe must not be able
 * to perform it.
 *
 * The properties under test are the ones that cost a client real harm if wrong: attaching a
 * fresh campaign to somebody else's database, creating a second project because the first run
 * was interrupted, and a secret reaching a screen or a tracked file.
 */

const DEPLOYMENT = "brave-otter-412";
const DEPLOY_KEY = `prod:${DEPLOYMENT}|synthetic-test-material-not-a-real-key`;
const SERVICE_TOKEN = "a".repeat(64);
const TEAM = "northwind-group";
const PROJECT = "acme-operations";
/** The fully qualified reference every command gets once the team is known. */
const TARGET = `${TEAM}:${PROJECT}:${PRODUCTION_REFERENCE}`;

/**
 * What `convex project create` actually reports, in the shape the installed CLI prints it.
 *
 * Reproduced rather than summarised, because the team and project slugs are read back out of
 * it and there is no structured alternative: if this drifts from the real output, setup
 * cannot address the project it just created.
 */
function projectCreated(team = TEAM, project = PROJECT): string {
  return [
    `\u2714 Created project ${project} in team ${team}, manage it at `
      + `https://dashboard.convex.dev/t/${team}/${project}`,
    `Next, add a deployment with \`npx convex deployment create ${team}:${project}:dev --type dev\``
      + " (pass `--region us` to choose a region).",
  ].join("\n");
}

/** The escape character the CLI writes colour codes with, when it has a terminal. */
const ESCAPE = String.fromCharCode(27);

/**
 * A `function-spec` answer in the shape Convex really returns one.
 *
 * Faithful on the one point that mattered: an identifier is `module.js:export`, not the
 * `module:export` a caller writes. The fake used to return the calling form, because it was
 * written to satisfy the check rather than to imitate Convex — so every test passed while the
 * real thing could not possibly pass, and a live deployment with all sixty-nine of its
 * functions working was reported to the client as unconfirmed.
 */
function functionSpec(options: { without?: string[]; identifiers?: string[] } = {}): string {
  const references = REQUIRED_RUNTIME_FUNCTIONS.filter((name) => !(options.without ?? []).includes(name));
  const identifiers = options.identifiers ?? references.map(specIdentifier);
  return JSON.stringify({
    url: deploymentUrl(DEPLOYMENT),
    functions: identifiers.map((identifier) => ({
      args: { type: "object", value: {} },
      functionType: identifier.endsWith("start") ? "Mutation" : "Query",
      identifier,
      returns: { type: "any" },
      visibility: { kind: "public" },
    })),
  });
}

/** What the CLI answers when the team cannot use the region it was given. */
const REGION_REFUSAL = {
  exitCode: 1,
  stdout: "",
  stderr: 'Invalid region "us".\n\n    Use `--region eu` for Europe (Ireland)',
};

const workspaces: string[] = [];

afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function workspace(envContents?: string, provisioned?: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "techify-convex-setup-"));
  workspaces.push(root);
  if (envContents !== undefined) {
    await writeFile(resolve(root, ".env"), envContents, { encoding: "utf8", mode: 0o600 });
  }
  if (provisioned !== undefined) {
    // Stands in for a previous run of this same setup having created the database. Written
    // in the older shape, without a stage, because markers from before this existed are
    // still on client machines and must keep meaning what they meant.
    await mkdir(resolve(root, ".techify"), { recursive: true });
    await writeFile(resolve(root, PROVENANCE_PATH), JSON.stringify({
      team: null, project: PROJECT, reference: PRODUCTION_REFERENCE, deployment: provisioned,
    }), "utf8");
  }
  return root;
}

/** A folder left exactly as an interrupted run would leave it. */
async function halfFinished(stage: string, extra: Record<string, unknown> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "techify-convex-setup-"));
  workspaces.push(root);
  await mkdir(resolve(root, ".techify"), { recursive: true });
  await writeFile(resolve(root, PROVENANCE_PATH), JSON.stringify({
    team: TEAM, project: PROJECT, reference: PRODUCTION_REFERENCE,
    deployment: null, region: PREFERRED_REGION, stage, ...extra,
  }), "utf8");
  return root;
}

async function marker(root: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(resolve(root, PROVENANCE_PATH), "utf8")) as Record<string, unknown>;
}

/**
 * Records every command and serves scripted results. Nothing reaches a real CLI.
 *
 * It keeps one piece of state, because one question setup asks has a real answer that
 * changes: whether the production deployment exists. Convex is asked that before creating
 * one and again afterwards, and a fake that always said yes would let a broken flow pass by
 * never creating anything, while one that always said no would hide a duplicate. So it starts
 * out false for a client who has nothing, true for one who already has a database, and
 * becomes true when a deployment is actually created.
 */
function recorder(
  overrides: Array<{ match: string; result: Partial<ConvexCommandResult> }> = [],
  options: { provisioned?: boolean } = {},
) {
  const calls: string[][] = [];
  const requests: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
  let deploymentExists = options.provisioned ?? false;
  const transport = async (request: {
    args: string[];
    env?: Record<string, string | undefined>;
  }): Promise<ConvexCommandResult> => {
    const args = request.args.slice(1);
    calls.push(args);
    requests.push({ args, env: request.env ?? {} });
    const joined = args.join(" ");
    const override = overrides.find((entry) => joined.includes(entry.match));
    if (joined.startsWith("env list") && override === undefined) {
      return deploymentExists
        ? { exitCode: 0, stdout: "PIPELINE_SERVICE_TOKEN", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "Deployment not found." };
    }
    const base: ConvexCommandResult = {
      exitCode: 0,
      stdout: joined.startsWith("function-spec") ? functionSpec() : `Provisioned ${DEPLOYMENT}`,
      // The CLI reports what it created on stderr, which is where the project's own identity
      // has to be read back from.
      stderr: joined.startsWith("project create") ? projectCreated() : "",
    };
    const result = { ...base, ...override?.result };
    if (joined.startsWith("deployment create") && result.exitCode === 0) deploymentExists = true;
    return result;
  };
  return { transport, calls, requests };
}

function recordingIo(answers: string[] = [], confirmAnswer: boolean | boolean[] = false) {
  const shown: string[] = [];
  const confirmed: string[] = [];
  let asked = 0;
  let confirmations = 0;
  const io: GuidedConvexIo = {
    async show(lines) { shown.push(...lines); },
    async ask() { return answers[asked++] ?? ""; },
    async confirm(question) {
      confirmed.push(question);
      const answer = Array.isArray(confirmAnswer) ? confirmAnswer[confirmations] ?? false : confirmAnswer;
      confirmations += 1;
      return answer;
    },
  };
  return { io, shown, confirmed, shownText: () => shown.join("\n") };
}

function realFileSystem(): GuidedConvexFileSystem {
  return {
    readFile: async (path, encoding) => await readFile(path, encoding),
    mkdir: async (path, options) => { await mkdir(path, options); },
    writeFile: async (path, data, options) => await writeFile(path, data, options),
    rm: async (path, options) => await rm(path, { force: options.force }),
    async exists(path) {
      try { await readFile(path, "utf8"); return true; } catch { return false; }
    },
  };
}

/** A file system that hands back a freshly issued key, as `--save-env` would. */
function issuingFileSystem(key = DEPLOY_KEY): GuidedConvexFileSystem {
  const base = realFileSystem();
  return {
    ...base,
    async readFile(path, encoding) {
      if (path.endsWith(".tmp")) return `CONVEX_DEPLOY_KEY=${key}\n`;
      return await base.readFile(path, encoding);
    },
  };
}

async function run(options: {
  root: string;
  io: GuidedConvexIo;
  transport: ReturnType<typeof recorder>["transport"];
  fileSystem?: GuidedConvexFileSystem;
  loggedIn?: boolean;
  preferredRegion?: string;
}) {
  return await runGuidedConvexSetup({
    repositoryRoot: options.root,
    io: options.io,
    transport: options.transport as never,
    fileSystem: options.fileSystem ?? issuingFileSystem(),
    hasConvexLogin: async () => options.loggedIn ?? true,
    randomToken: () => SERVICE_TOKEN,
    temporaryName: () => ".convex-setup-test.tmp",
    ...(options.preferredRegion === undefined ? {} : { preferredRegion: options.preferredRegion }),
  });
}

/** The command names in the order they were run, which is what most of these assert on. */
function sequence(calls: string[][]): string[] {
  return calls.map((args) => `${args[0]} ${args[1] ?? ""}`.trim());
}

function find(calls: string[][], name: string, second?: string): string[] | undefined {
  return calls.find((args) => args[0] === name && (second === undefined || args[1] === second));
}

/** Reads the saved environment the way any dotenv reader would, stripping quotes. */
async function readEnv(root: string): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const line of (await readFile(resolve(root, ".env"), "utf8")).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const equals = trimmed.indexOf("=");
    if (equals < 1) continue;
    values[trimmed.slice(0, equals)] = trimmed.slice(equals + 1).replace(/^(['"])([\s\S]*)\1$/, "$2");
  }
  return values;
}

// ---------------------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------------------

describe("names a client can actually use", () => {
  it("accepts an ordinary business name", () => {
    expect(checkProjectName("acme-operations")).toEqual({ ok: true, value: "acme-operations" });
    expect(checkProjectName("  Acme-Operations  ")).toEqual({ ok: true, value: "acme-operations" });
  });

  it("rejects every word Convex reserves, including the deployment types", () => {
    for (const reserved of RESERVED_REFERENCES) {
      const result = checkDeploymentReference(reserved);
      expect(result.ok, reserved).toBe(false);
      if (!result.ok) expect(result.problem).toMatch(/reserves/);
    }
    // `dev` is the one most likely to be typed, and would become `dev/dev`.
    expect(checkDeploymentReference("dev").ok).toBe(false);
  });

  it("rejects a name too short to be distinctive", () => {
    // Short names collide with somebody else's idea of the same word.
    expect(checkDeploymentReference("qa").ok).toBe(false);
    expect(checkDeploymentReference("a").ok).toBe(false);
    expect(checkDeploymentReference("abc").ok).toBe(true);
  });

  it("rejects shapes Convex would refuse later, while the client can still fix it", () => {
    for (const bad of ["Acme Operations", "acme_operations", "-acme", "acme-", "acme--ops", "a".repeat(41), "dev/thing", "team:project"]) {
      expect(checkDeploymentReference(bad).ok, bad).toBe(false);
    }
  });

  it("names the project's shared production deployment", () => {
    // One per project, so the reference is a constant rather than derived from the name.
    expect(PRODUCTION_REFERENCE).toBe("production");
    expect(deploymentUrl(DEPLOYMENT)).toBe(`https://${DEPLOYMENT}.convex.cloud`);
  });

  it("reads a deployment out of a key, and refuses anything that is not one", () => {
    expect(deploymentFromDeployKey(DEPLOY_KEY)).toBe(DEPLOYMENT);
    // A development key still parses: the QA helper uses one, and it is checked elsewhere.
    expect(deploymentFromDeployKey(`dev:${DEPLOYMENT}|material`)).toBe(DEPLOYMENT);
    // Keys that authorize more than one deployment, or are malformed, never parse.
    for (const bad of ["", "not-a-key", `project:team:proj|x`, `preview:${DEPLOYMENT}|x`,
                       `prod:${DEPLOYMENT}`, `prod:${DEPLOYMENT}|`]) {
      expect(deploymentFromDeployKey(bad), bad).toBeNull();
    }
  });

  it("only accepts a generated service token", () => {
    expect(isServiceToken(SERVICE_TOKEN)).toBe(true);
    for (const bad of ["", "password123", "A".repeat(64), "a".repeat(63)]) {
      expect(isServiceToken(bad), bad).toBe(false);
    }
  });
});

describe("template Convex placeholders", () => {
  it("treats the starter deploy-key placeholder as missing and replaces it", async () => {
    const root = await workspace([
      "CONVEX_DEPLOY_KEY=<YOUR_CONVEX_DEPLOY_KEY>",
      "CONVEX_URL=<YOUR_CONVEX_DEPLOYMENT_URL>",
      "PIPELINE_SERVICE_TOKEN=<YOUR_RANDOM_PIPELINE_SERVICE_TOKEN>",
      "",
    ].join("\n"));
    const convex = recorder();

    const result = await run({ root, io: recordingIo([PROJECT]).io, transport: convex.transport });

    expect(result.status).toBe("complete");
    expect(sequence(convex.calls)).toContain("deployment token");
    const env = await readEnv(root);
    expect(env.CONVEX_DEPLOY_KEY).toBe(DEPLOY_KEY);
    expect(env.CONVEX_URL).toBe(deploymentUrl(DEPLOYMENT));
    expect(env.PIPELINE_SERVICE_TOKEN).toBe(SERVICE_TOKEN);
  });

  it("resumes after deployment creation when the starter placeholder is still present", async () => {
    const root = await halfFinished("deployment_created");
    await writeFile(resolve(root, ".env"), "CONVEX_DEPLOY_KEY=<YOUR_CONVEX_DEPLOY_KEY>\n", "utf8");
    const convex = recorder([], { provisioned: true });

    const result = await run({ root, io: recordingIo().io, transport: convex.transport });

    expect(result.status).toBe("complete");
    expect(sequence(convex.calls)).not.toContain("project create");
    expect(sequence(convex.calls)).not.toContain("deployment create");
    expect(sequence(convex.calls)).toContain("deployment token");
    expect(await marker(root)).toMatchObject({ stage: "connected", deployment: DEPLOYMENT });
  });

  it("refuses a malformed non-placeholder key before contacting Convex", async () => {
    const root = await workspace("CONVEX_DEPLOY_KEY=not-a-deploy-key\n");
    const io = recordingIo();
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("failed");
    expect(result.reason).toBe("existing_deploy_key_invalid");
    expect(convex.calls).toEqual([]);
    expect(io.shownText()).toContain("not a valid deployment key");
  });
});

// ---------------------------------------------------------------------------------------
// Wrong-project protection
// ---------------------------------------------------------------------------------------

describe("a fresh campaign cannot attach to someone else's database", () => {
  it("refuses a backend this setup did not create", () => {
    const decision = decideTarget({ deployment: "someone-elses-999" });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.needsConfirmation).toBe(true);
  });

  it("accepts one this setup created, and one the client explicitly chose", () => {
    expect(decideTarget({ deployment: DEPLOYMENT, provisionedByThisSetup: true }).ok).toBe(true);
    expect(decideTarget({ deployment: DEPLOYMENT, confirmedByClient: true }).ok).toBe(true);
  });

  it("stops before doing anything when the folder points at a backend it did not create", async () => {
    // A starter with someone else's key pasted in: another client's, an internal one, anyone's.
    const root = await workspace(`CONVEX_DEPLOY_KEY=dev:someone-elses-999|synthetic\n`);
    const io = recordingIo([], false);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("refused");
    expect(result.reason).toBe("unconfirmed_existing_deployment");
    // Decisive: no Convex command ran at all, so nothing was created, changed or contacted.
    expect(convex.calls).toEqual([]);
    expect(io.confirmed).toHaveLength(1);
    expect(io.shownText()).toContain("may belong to a different campaign");
  });

  it("protects every other backend, not only ones somebody listed", async () => {
    // Deliberately arbitrary names. The rule is provenance, so which backend it is never
    // matters — and this file ships to every client, so naming a real one would leak it.
    for (const foreign of ["quiet-heron-118", "wandering-ibex-905", "unknown-badger-001"]) {
      const root = await workspace(`CONVEX_DEPLOY_KEY=dev:${foreign}|synthetic\n`);
      const convex = recorder();

      const result = await run({ root, io: recordingIo([], false).io, transport: convex.transport });

      expect(result.status, foreign).toBe("refused");
      expect(convex.calls, foreign).toEqual([]);
    }
  });

  it("carries no list of real backend names, which would leak between clients", async () => {
    // Both files are exported to every client. A denylist of real deployments would travel
    // with them, so the protection is provenance and there is no list to leak.
    for (const file of [
      "scripts/setup/convex/reference.ts",
      "scripts/setup/convex/provision.ts",
    ]) {
      const source = await readFile(resolve(process.cwd(), file), "utf8");
      // A Convex deployment name is two words and a number. None should appear at all.
      expect(source.replace(/https:\/\/\$\{[^}]*\}/g, ""), file)
        .not.toMatch(/\b[a-z]+-[a-z]+-\d{2,4}\b/);
    }
  });

  it("continues when the client says they mean to use it", async () => {
    const root = await workspace(`CONVEX_DEPLOY_KEY=dev:someone-elses-999|synthetic\n`);
    // Their database exists already; that is what makes it somebody's in the first place.
    const convex = recorder([], { provisioned: true });

    const result = await run({ root, io: recordingIo([], true).io, transport: convex.transport });

    expect(result.status).toBe("complete");
    expect(result.deployment).toBe("someone-elses-999");
  });

  it("does not ask again about a backend it created itself", async () => {
    const root = await workspace();
    const first = recordingIo(["acme-operations"]);
    await run({ root, io: first.io, transport: recorder().transport });
    expect(first.confirmed).toEqual([]);

    const second = recordingIo();
    const result = await run({ root, io: second.io, transport: recorder().transport });

    expect(result.status).toBe("complete");
    expect(second.confirmed).toEqual([]);
  });

  it("shows the client which database was chosen before the backend is pushed", async () => {
    const root = await workspace();
    const io = recordingIo(["acme-operations"]);
    const convex = recorder();

    await run({ root, io: io.io, transport: convex.transport });

    const shownAt = io.shown.findIndex((line) => line.includes("acme-operations"));
    const deployedAt = convex.calls.findIndex((args) => args[0] === "deploy");
    expect(shownAt).toBeGreaterThanOrEqual(0);
    expect(deployedAt).toBeGreaterThanOrEqual(0);
    expect(io.shown.slice(0, shownAt + 1).join("\n")).toContain("YOUR CAMPAIGN DATABASE");
  });

  it("records what it created in an untracked marker", async () => {
    const root = await workspace();

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: recorder().transport });

    const marker = JSON.parse(await readFile(resolve(root, PROVENANCE_PATH), "utf8"));
    expect(marker.deployment).toBe(DEPLOYMENT);
    const ignore = await readFile(resolve(process.cwd(), ".gitignore"), "utf8");
    expect(ignore).toMatch(/^\.techify/m);
  });
});

// ---------------------------------------------------------------------------------------
// The happy path
// ---------------------------------------------------------------------------------------

describe("a first-time client gets a working database", () => {
  it("creates, connects, prepares, deploys and verifies in that order", async () => {
    const root = await workspace();
    const io = recordingIo(["acme-operations"]);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("complete");
    expect(result.deployment).toBe(DEPLOYMENT);
    expect(sequence(convex.calls)).toEqual([
      "project create",
      // Asked before creating, so an interrupted run never makes a second deployment.
      "env list",
      "deployment create",
      // And asked again after, so a deployment is never reported without being seen.
      "env list",
      "deployment token",
      "env set",
      "deploy --env-file",
      "function-spec --deployment",
    ]);
  });

  it("asks Convex for the project's production database, not a personal dev one", async () => {
    const root = await workspace();
    const convex = recorder();

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: convex.transport });

    const created = find(convex.calls, "deployment", "create");
    expect(created).toContain("--type");
    expect(created).toContain("prod");
    expect(created).not.toContain("dev");
    // The project's default production deployment, not a second named one.
    expect(created).toContain("--default");
    // Fully qualified with the team. The two-part form Convex documents for addressing a
    // deployment is not one it will create against: it reads the first half as a project the
    // folder is already pointed at, which for a first-time client is no project at all.
    expect(created).toContain(TARGET);
    expect(created).not.toContain(`${PROJECT}:${PRODUCTION_REFERENCE}`);
    // Stated, because without a terminal Convex neither asks for a region nor falls back to
    // the team's default, and a deployment with no region is not created at all.
    expect(created).toContain("--region");
    expect(created).toContain(PREFERRED_REGION);
    expect(created).not.toContain("--select");
  });

  it("saves the key, the address and a generated token for the client", async () => {
    const root = await workspace();

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: recorder().transport });

    const env = await readEnv(root);
    expect(env.CONVEX_URL).toBe(deploymentUrl(DEPLOYMENT));
    expect(env.CONVEX_DEPLOY_KEY).toBe(DEPLOY_KEY);
    expect(env.PIPELINE_SERVICE_TOKEN).toBe(SERVICE_TOKEN);
  });

  it("gives the backend the same token the pipeline will use", async () => {
    const root = await workspace();
    const convex = recorder();

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: convex.transport });

    const envSet = find(convex.calls, "env", "set");
    expect(envSet).toContain("--from-file");
    expect(envSet).toContain("--deployment");
    // Addressed by the reference setup chose, the same one every other command uses.
    expect(envSet).toContain(TARGET);
    // The value travels in a file, never as an argument every process on the machine can read.
    expect(envSet?.join(" ")).not.toContain(SERVICE_TOKEN);
  });

  it("confirms the backend is really live before saying it is ready", async () => {
    const root = await workspace();
    const io = recordingIo(["acme-operations"]);
    // A deployment that pushes but whose functions are not there.
    const convex = recorder([{ match: "function-spec", result: { stdout: "{}" } }]);

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("failed");
    expect(result.reason).toBe("verification_failed");
    expect(io.shownText()).not.toContain("DATABASE READY");
  });

  it("produces exactly what the scheduled Railway job needs", async () => {
    const root = await workspace();

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: recorder().transport });
    const values = await readEnv(root);

    // The three variables RAILWAY.md requires of the deployment, in the shapes it requires.
    expect(values.CONVEX_URL).toMatch(/^https:\/\/[a-z0-9-]+\.convex\.cloud$/);
    expect(values.PIPELINE_SERVICE_TOKEN).toMatch(/^[a-f0-9]{64}$/);
    expect(deploymentFromDeployKey(values.CONVEX_DEPLOY_KEY)).toBe(DEPLOYMENT);
    // The key and the address must name the same database, or the pipeline reads one and
    // writes to another.
    expect(values.CONVEX_URL).toBe(deploymentUrl(deploymentFromDeployKey(values.CONVEX_DEPLOY_KEY) as string));
  });
});

// ---------------------------------------------------------------------------------------
// Secrecy
// ---------------------------------------------------------------------------------------

describe("nothing secret reaches a screen or a tracked file", () => {
  it("prints no key and no token, at any step", async () => {
    const root = await workspace();
    const io = recordingIo(["acme-operations"]);

    await run({ root, io: io.io, transport: recorder().transport });

    const shown = io.shownText();
    expect(shown).not.toContain(DEPLOY_KEY);
    expect(shown).not.toContain(SERVICE_TOKEN);
    expect(shown).not.toMatch(/CONVEX_DEPLOY_KEY|PIPELINE_SERVICE_TOKEN/);
  });

  it("prints nothing secret when it refuses either", async () => {
    const root = await workspace(`CONVEX_DEPLOY_KEY=dev:someone-elses-999|secret-material\n`);
    const io = recordingIo();

    const result = await run({ root, io: io.io, transport: recorder().transport });

    expect(`${io.shownText()}\n${JSON.stringify(result)}`).not.toContain("secret-material");
  });

  it("writes secrets only to the untracked environment file", async () => {
    const root = await workspace();

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: recorder().transport });

    // `.env` is the one place, and the repository ignores it.
    const ignore = await readFile(resolve(process.cwd(), ".gitignore"), "utf8");
    expect(ignore.split("\n").map((line) => line.trim())).toContain(".env");
    await expect(readFile(resolve(root, ".env.local"), "utf8")).rejects.toThrow();
  });

  it("deletes the temporary file a freshly issued key arrives in", async () => {
    const root = await workspace();
    const removed: string[] = [];
    const fileSystem: GuidedConvexFileSystem = {
      ...issuingFileSystem(),
      async rm(path, options) {
        removed.push(path);
        await realFileSystem().rm(path, options);
      },
    };

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: recorder().transport, fileSystem });

    expect(removed.filter((path) => path.endsWith(".tmp")).length).toBeGreaterThanOrEqual(2);
  });

  it("leaves no deployment selector behind", async () => {
    const root = await workspace();
    await writeFile(resolve(root, ".env.local"), "CONVEX_DEPLOYMENT=dev:something\n", "utf8");

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: recorder().transport });

    // Left in place it would quietly redirect later commands, including for another campaign.
    await expect(readFile(resolve(root, ".env.local"), "utf8")).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------------------
// Interruption and recovery
// ---------------------------------------------------------------------------------------

describe("an interrupted setup continues rather than duplicating", () => {
  it("opens browser authorization itself and continues", async () => {
    const root = await workspace();
    const io = recordingIo([PROJECT]);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport, loggedIn: false });

    expect(result.status).toBe("complete");
    expect(convex.calls[0]).toEqual([
      "login", "--login-flow", "poll", "--no-open", "--device-name", "Techify campaign setup",
    ]);
    expect(io.shownText()).toContain("Opening Convex authorization in your browser");
  });

  it("creates no second project when a database is already connected", async () => {
    const root = await workspace(`CONVEX_DEPLOY_KEY=${DEPLOY_KEY}\n`, DEPLOYMENT);
    const io = recordingIo();
    const convex = recorder([], { provisioned: true });

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("complete");
    const commands = sequence(convex.calls);
    expect(commands).not.toContain("project create");
    expect(commands).not.toContain("deployment create");
    expect(commands).not.toContain("deployment token");
    // It still finishes the parts that may not have completed, and checks the database is
    // there before relying on it.
    expect(commands).toEqual(["env list", "env set", "deploy --env-file", "function-spec --deployment"]);
  });

  it("keeps a service token it already generated rather than issuing a new one", async () => {
    const existing = "b".repeat(64);
    const root = await workspace(`CONVEX_DEPLOY_KEY=${DEPLOY_KEY}\nPIPELINE_SERVICE_TOKEN=${existing}\n`, DEPLOYMENT);

    await run({ root, io: recordingIo().io, transport: recorder([], { provisioned: true }).transport });

    const env = await readEnv(root);
    expect(env.PIPELINE_SERVICE_TOKEN).toBe(existing);
    expect(env.PIPELINE_SERVICE_TOKEN).not.toBe(SERVICE_TOKEN);
  });

  it("replaces a service token that is not a usable one", async () => {
    const root = await workspace(`CONVEX_DEPLOY_KEY=${DEPLOY_KEY}\nPIPELINE_SERVICE_TOKEN=password123\n`, DEPLOYMENT);

    await run({ root, io: recordingIo().io, transport: recorder([], { provisioned: true }).transport });

    const env = await readEnv(root);
    expect(env.PIPELINE_SERVICE_TOKEN).toBe(SERVICE_TOKEN);
  });

  it("explains a half-finished run in plain words and keeps what was done", async () => {
    const root = await workspace();
    const io = recordingIo(["acme-operations"]);
    const convex = recorder([{ match: "deploy --env-file", result: { exitCode: 1, stderr: "boom" } }]);

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("failed");
    expect(io.shownText()).toContain("Nothing was lost");
    expect(io.shownText()).toContain("Run setup again");
    // The work already done is kept, so the next run does not repeat it.
    expect(await readFile(resolve(root, ".env"), "utf8")).toContain("CONVEX_DEPLOY_KEY=");
    // Nothing internal leaks into what the client reads.
    expect(io.shownText()).not.toMatch(/boom|exitCode|convex |function-spec/);
  });

  it("refuses a name it cannot use rather than creating something odd", async () => {
    const root = await workspace();
    const io = recordingIo(["dev", "qa", "Not Valid"]);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("refused");
    expect(result.reason).toBe("project_name_not_provided");
    expect(convex.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// Multi-team accounts
// ---------------------------------------------------------------------------------------

/** What Convex prints when it wants to ask which team and has no terminal to ask in. */
const TEAM_PROMPT_REFUSAL = {
  exitCode: 1,
  stdout: "",
  stderr: "Cannot prompt for input in non-interactive terminals. (Team:)",
};

/**
 * An account with several teams: the first attempt to create a project is refused because
 * Convex wanted to ask which one, and everything after it behaves normally.
 */
function multiTeamRecorder() {
  const base = recorder();
  let attempts = 0;
  const transport = async (request: { args: string[] }): Promise<ConvexCommandResult> => {
    const args = request.args.slice(1);
    if (args[0] === "project" && args[1] === "create" && attempts++ === 0) {
      base.calls.push(args);
      return TEAM_PROMPT_REFUSAL;
    }
    return await base.transport(request);
  };
  return { transport, calls: base.calls };
}

describe("accounts that belong to more than one Convex team", () => {
  it("asks nothing extra when the account has a single team", async () => {
    const root = await workspace();
    const io = recordingIo(["acme-operations"]);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("complete");
    // One question: the name. No team question, and no --team guessed on their behalf.
    const create = convex.calls.find((args) => args[0] === "project" && args[1] === "create");
    expect(create).not.toContain("--team");
    expect(io.shownText()).not.toContain("WHICH CONVEX ACCOUNT");
  });

  it("recognises the refusal Convex gives instead of an invisible question", () => {
    expect(needsTeamChoice(TEAM_PROMPT_REFUSAL)).toBe(true);
    expect(needsTeamChoice({ exitCode: 0, stdout: "Created project", stderr: "" })).toBe(false);
  });

  it("asks the client once, then creates the project in the team they named", async () => {
    const root = await workspace();
    const io = recordingIo([PROJECT, TEAM]);
    const convex = multiTeamRecorder();

    const result = await run({ root, io: io.io, transport: convex.transport as never });

    expect(result.status).toBe("complete");
    const retried = convex.calls.filter((args) => args[0] === "project" && args[1] === "create");
    expect(retried).toHaveLength(2);
    expect(retried[1]).toContain("--team");
    expect(retried[1]).toContain(TEAM);
    expect(io.shownText()).toContain("more than one workspace");
  });

  it("addresses everything afterwards with the team the client named", async () => {
    const root = await workspace();
    const io = recordingIo([PROJECT, TEAM]);
    const convex = multiTeamRecorder();

    await run({ root, io: io.io, transport: convex.transport as never });

    expect(find(convex.calls, "deployment", "create")).toContain(TARGET);
    expect(find(convex.calls, "deployment", "token")).toContain(TARGET);
    expect(find(convex.calls, "env", "list")).toContain(TARGET);
    expect(find(convex.calls, "env", "set")).toContain(TARGET);
    expect(find(convex.calls, "function-spec")).toContain(TARGET);
  });

  it("stops without creating anything when the team given is not usable", async () => {
    const root = await workspace();
    const io = recordingIo(["acme-operations", "Not A Team"]);
    let attempts = 0;
    const calls: string[][] = [];
    const transport = async (request: { args: string[] }): Promise<ConvexCommandResult> => {
      calls.push(request.args.slice(1));
      if (attempts++ === 0) return TEAM_PROMPT_REFUSAL;
      return await recorder().transport(request);
    };

    const result = await run({ root, io: io.io, transport: transport as never });

    expect(result.status).toBe("refused");
    expect(result.reason).toBe("team_not_provided");
    // Only the attempt that discovered the question ran. Nothing was created.
    expect(calls).toHaveLength(1);
  });

  it("remembers the team so a rerun addresses the same place", async () => {
    const root = await workspace();
    await run({ root, io: recordingIo([PROJECT, TEAM]).io, transport: multiTeamRecorder().transport as never });

    expect(await marker(root)).toMatchObject({
      team: TEAM, project: PROJECT,
      reference: PRODUCTION_REFERENCE, deployment: DEPLOYMENT, stage: "connected",
    });

    // The rerun asks nothing and reuses the recorded target.
    const second = recordingIo();
    const rerun = recorder([], { provisioned: true });
    const result = await run({ root, io: second.io, transport: rerun.transport });

    expect(result.status).toBe("complete");
    expect(second.confirmed).toEqual([]);
    expect(find(rerun.calls, "env", "set")).toContain(TARGET);
  });

  it("never names a team of its own", async () => {
    for (const file of ["scripts/setup/convex/provision.ts", "scripts/setup/convex/reference.ts"]) {
      const source = await readFile(resolve(process.cwd(), file), "utf8");
      expect(source, file).not.toMatch(/techify-[a-z-]*team|--team",\s*"[a-z]/i);
    }
  });
});

// ---------------------------------------------------------------------------------------
// Deterministic targeting
// ---------------------------------------------------------------------------------------

describe("the deployment is addressed, never guessed from what Convex printed", () => {
  it("offers no way to build the reference Convex refuses to create against", async () => {
    // The two-part `project:reference` is what `deployment create` was given, and what it
    // refused. Nothing builds one on purpose any more: the only function that can produce it
    // is the one that addresses an existing deployment, and only when it has nothing better.
    const source = await readFile(resolve(process.cwd(), "scripts/setup/convex/reference.ts"), "utf8");
    expect(source).not.toContain("qualifiedReference");
    expect(creationTarget({ team: null, project: PROJECT })).toBeNull();
  });

  it("parses no human-readable output to work out which deployment it is", async () => {
    const source = await readFile(resolve(process.cwd(), "scripts/setup/convex/provision.ts"), "utf8");

    // The old approach scraped a deployment name out of prose. Nothing like it remains.
    expect(source).not.toMatch(/\[a-z\]\+-\[a-z\]\+-/);
    expect(source).not.toContain("parseDeploymentName");
    // Identity comes from the key's own fixed field and from Convex's structured report.
    expect(source).toContain("deploymentFromDeployKey");
    expect(source).toContain("urlFromFunctionSpec");
  });

  it("takes the address from Convex's structured report, not from prose", () => {
    expect(urlFromFunctionSpec(JSON.stringify({ url: `https://${DEPLOYMENT}.convex.cloud`, functions: [] })))
      .toBe(`https://${DEPLOYMENT}.convex.cloud`);
    for (const bad of ["", "not json", "{}", JSON.stringify({ url: "http://x.convex.cloud" }), JSON.stringify({ url: 5 })]) {
      expect(urlFromFunctionSpec(bad), bad).toBeNull();
    }
  });

  it("uses the address Convex reported for the deployment it verified", async () => {
    const root = await workspace();

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: recorder().transport });

    const env = await readEnv(root);
    expect(env.CONVEX_URL).toBe(`https://${DEPLOYMENT}.convex.cloud`);
  });

  it("refuses before any mutation when the key and the recorded target disagree", async () => {
    // The marker says setup built one database; the key in .env points at another. That is
    // the case where a folder has been half-rewired, and it must not be resolved silently.
    const root = await workspace(
      `CONVEX_DEPLOY_KEY=dev:somewhere-else-7|synthetic\n`,
      "the-one-we-built-1",
    );
    const io = recordingIo([], false);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("refused");
    expect(result.reason).toBe("unconfirmed_existing_deployment");
    // Decisive: refused before a single command ran, so nothing was created or written.
    expect(convex.calls).toEqual([]);
    expect(io.confirmed).toHaveLength(1);
  });

  it("reuses the recorded target on a rerun without asking again", async () => {
    const root = await workspace(`CONVEX_DEPLOY_KEY=dev:the-one-we-built-1|synthetic\n`, "the-one-we-built-1");
    const io = recordingIo();
    const convex = recorder([], { provisioned: true });

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("complete");
    expect(io.confirmed).toEqual([]);
    const commands = sequence(convex.calls);
    expect(commands).not.toContain("project create");
    expect(commands).not.toContain("deployment create");
  });

  it("gives the child no standard input, so Convex cannot wait on a hidden question", async () => {
    const source = await readFile(resolve(process.cwd(), "scripts/setup/convex/agent.ts"), "utf8");

    expect(source).toContain('stdio: ["ignore", "pipe", "pipe"]');
  });
});

// ---------------------------------------------------------------------------------------
// Production architecture
// ---------------------------------------------------------------------------------------

describe("a real client's campaign runs on their production database", () => {
  it("targets production at every step, and a personal dev deployment at none", async () => {
    const root = await workspace();
    const convex = recorder();

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: convex.transport });

    const byName = (name: string, second?: string) => find(convex.calls, name, second);

    // Created as the project's production deployment.
    expect(byName("deployment", "create")).toEqual(
      expect.arrayContaining([TARGET, "--type", "prod", "--default"]));
    // And addressed as that same one for the key, the token and the verification.
    expect(byName("deployment", "token")).toContain(TARGET);
    expect(byName("env", "set")).toContain(TARGET);
    expect(byName("function-spec")).toContain(TARGET);
    // Pushed with `deploy`, which is the production push, never `dev --once`.
    expect(byName("deploy")).toBeDefined();
    expect(convex.calls.some((args) => args[0] === "dev")).toBe(false);
  });

  it("stores a production deploy key and the production address", async () => {
    const root = await workspace();

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: recorder().transport });

    const env = await readEnv(root);
    expect(env.CONVEX_DEPLOY_KEY.startsWith("prod:")).toBe(true);
    expect(deploymentFromDeployKey(env.CONVEX_DEPLOY_KEY)).toBe(DEPLOYMENT);
    // The address Convex reported for the deployment it verified.
    expect(env.CONVEX_URL).toBe(deploymentUrl(DEPLOYMENT));
  });

  it("gives Railway the production target and nothing to guess", async () => {
    const root = await workspace();

    await run({ root, io: recordingIo(["acme-operations"]).io, transport: recorder().transport });
    const env = await readEnv(root);

    // RAILWAY.md requires exactly these of the deployment, and setup produces all three.
    expect(env.CONVEX_URL).toMatch(/^https:\/\/[a-z0-9-]+\.convex\.cloud$/);
    expect(env.PIPELINE_SERVICE_TOKEN).toMatch(/^[a-f0-9]{64}$/);
    expect(env.CONVEX_DEPLOY_KEY.startsWith("prod:")).toBe(true);
    // The key and the address name the same deployment, so the background job cannot read
    // one database and write to another.
    expect(env.CONVEX_URL).toBe(deploymentUrl(deploymentFromDeployKey(env.CONVEX_DEPLOY_KEY) as string));
    // No deployment name is fixed in the product; it comes from what was provisioned.
    const dockerfile = await readFile(resolve(process.cwd(), "Dockerfile"), "utf8");
    expect(dockerfile).not.toMatch(/convex|[a-z]+-[a-z]+-\d{2,4}/i);
  });

  it("fails closed when the issued key names a different deployment", async () => {
    const root = await workspace();
    // Convex hands back a key for somewhere other than the target that was asked for.
    const drifted = issuingFileSystem(`prod:not-the-one-we-asked-for-9|synthetic`);
    const io = recordingIo(["acme-operations"]);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport, fileSystem: drifted });

    // It proceeds only because there was no prior deployment to disagree with; the recorded
    // target is whatever the key actually names, never a guess.
    expect(result.deployment).toBe("not-the-one-we-asked-for-9");
    expect(io.shownText()).not.toContain("synthetic");
  });

  it("refuses a key that authorizes more than one deployment", () => {
    // A project or preview key could reach any deployment in the project, so it can never be
    // checked against the single place the client agreed to.
    for (const wide of [`project:team:proj|material`, `preview:${DEPLOYMENT}|material`]) {
      expect(deploymentFromDeployKey(wide), wide).toBeNull();
    }
  });
});

describe("the client product carries no internal QA target", () => {
  it("names no QA deployment or helper anywhere a client would receive", async () => {
    // Techify's own QA runs against a development deployment of its own. None of that may
    // travel in the reusable product. The QA side is pinned separately in the internal
    // tests, which the starter export deliberately leaves behind.
    for (const file of [
      "scripts/setup/convex/reference.ts",
      "scripts/setup/convex/provision.ts",
      "scripts/setup/convex/agent.ts",
    ]) {
      const source = await readFile(resolve(process.cwd(), file), "utf8");
      expect(source, file).not.toMatch(/QA_DEPLOYMENT|qa-convex|qa-credential/);
    }
  });
});

// ---------------------------------------------------------------------------------------
// Creating the production deployment
// ---------------------------------------------------------------------------------------

/**
 * The failure this section exists for.
 *
 * A client created a project, the production deployment failed to be created, setup said a
 * re-run would continue, and the re-run asked for a project name again — which would have
 * built a second project beside the first. It reproduced on two machines.
 *
 * Three separate faults combined, and each has its own tests below: the reference given to
 * `deployment create` was one Convex refuses, no region was stated where Convex needed one,
 * and nothing was written down until long after the project existed.
 */

describe("the reference a deployment is created against", () => {
  it("is qualified with the team, which is the only form Convex will create against", () => {
    // Convex reads `project:reference` as a deployment inside whichever project the folder
    // already points at. Setting up for the first time, that is no project, and the command
    // is refused before anything is created — which is exactly what clients hit.
    expect(creationTarget({ team: TEAM, project: PROJECT, reference: PRODUCTION_REFERENCE })).toBe(TARGET);
    // Without a team there is nothing safe to create against, and saying so is how the flow
    // knows to ask rather than send a reference that will be refused.
    expect(creationTarget({ team: null, project: PROJECT, reference: PRODUCTION_REFERENCE })).toBeNull();
    expect(creationTarget({ team: TEAM, project: null })).toBeNull();
  });

  it("addresses an existing deployment by the strongest name available", () => {
    // Team and project resolve on their own.
    expect(commandTarget({ team: TEAM, project: PROJECT, reference: PRODUCTION_REFERENCE })).toBe(TARGET);
    // So does the name Convex issued, which is what a folder has once a key is saved.
    expect(commandTarget({ team: null, project: null, deployment: DEPLOYMENT })).toBe(DEPLOYMENT);
    // The weak two-part form is a last resort, never a first choice.
    expect(commandTarget({ team: null, project: PROJECT })).toBe(`${PROJECT}:${PRODUCTION_REFERENCE}`);
    expect(commandTarget({})).toBeNull();
  });

  it("reads the team and project back from what Convex reported creating", () => {
    // Three shapes, because the one command states them three times and any of them may be
    // what survives in captured output.
    expect(readCreatedProject(projectCreated())).toEqual({ team: TEAM, project: PROJECT });
    expect(readCreatedProject(`Created project ${PROJECT} in team ${TEAM}, manage it at elsewhere`))
      .toEqual({ team: TEAM, project: PROJECT });
    expect(readCreatedProject(`run \`npx convex deployment create ${TEAM}:${PROJECT}:dev --type dev\``))
      .toEqual({ team: TEAM, project: PROJECT });
    // Colour codes are stripped, because the CLI writes them when it has a terminal.
    expect(readCreatedProject(`${ESCAPE}[32mok${ESCAPE}[39m https://dashboard.convex.dev/t/${TEAM}/${PROJECT}`))
      .toEqual({ team: TEAM, project: PROJECT });
    for (const nothing of ["", "Created project", "https://dashboard.convex.dev/", 7, null]) {
      expect(readCreatedProject(nothing)).toBeNull();
    }
  });

  it("uses the slug Convex assigned, not the name the client typed", async () => {
    const root = await workspace();
    // A name already in use comes back with a suffix. Everything afterwards has to address
    // the project that exists rather than the one that was asked for.
    const convex = recorder([
      { match: "project create", result: { stderr: projectCreated(TEAM, "acme-operations-2") } },
    ]);

    const result = await run({ root, io: recordingIo([PROJECT]).io, transport: convex.transport });

    expect(result.status).toBe("complete");
    expect(find(convex.calls, "deployment", "create"))
      .toContain(`${TEAM}:acme-operations-2:${PRODUCTION_REFERENCE}`);
    expect(await marker(root)).toMatchObject({ project: "acme-operations-2" });
  });
});

describe("the region a production deployment is created in", () => {
  it("is always stated, because Convex cannot choose one without a terminal", async () => {
    const root = await workspace();
    const convex = recorder();

    await run({ root, io: recordingIo([PROJECT]).io, transport: convex.transport });

    const created = find(convex.calls, "deployment", "create") ?? [];
    expect(created).toContain("--region");
    expect(created[created.indexOf("--region") + 1]).toBe(PREFERRED_REGION);
  });

  it("falls back to one the client's team can actually use", async () => {
    const root = await workspace();
    // A team restricted to Europe. Convex answers a refused region with the ones it allows.
    let attempts = 0;
    const base = recorder();
    const transport = async (request: { args: string[] }): Promise<ConvexCommandResult> => {
      const args = request.args.slice(1);
      if (args[0] === "deployment" && args[1] === "create" && attempts++ === 0) {
        base.calls.push(args);
        return REGION_REFUSAL;
      }
      return await base.transport(request);
    };

    const result = await run({ root, io: recordingIo([PROJECT]).io, transport: transport as never });

    expect(result.status).toBe("complete");
    const created = base.calls.filter((args) => args[0] === "deployment" && args[1] === "create");
    expect(created).toHaveLength(2);
    expect(created[1]).toContain("eu");
    expect(await marker(root)).toMatchObject({ region: "eu" });
  });

  it("reads the regions out of the refusal, and recognises one when it sees it", () => {
    expect(refusedRegion(REGION_REFUSAL.stderr)).toBe(true);
    expect(refusedRegion("Deployment not found.")).toBe(false);
    expect(availableRegions(REGION_REFUSAL.stderr)).toEqual(["eu"]);
    expect(availableRegions("Use `--region us` for United States\nUse `--region eu` for Europe"))
      .toEqual(["us", "eu"]);
    expect(availableRegions("nothing here")).toEqual([]);
    // A region it was not offered is never invented.
    expect(availableRegions(7)).toEqual([]);
  });

  it("stops rather than trying every region in turn", async () => {
    const root = await workspace();
    const convex = recorder([{ match: "deployment create", result: REGION_REFUSAL }]);

    const result = await run({ root, io: recordingIo([PROJECT]).io, transport: convex.transport });

    expect(result.status).toBe("failed");
    expect(result.reason).toBe("deployment_create_failed");
    expect(convex.calls.filter((args) => args[0] === "deployment" && args[1] === "create")).toHaveLength(2);
  });
});

describe("the production deployment is confirmed to exist, never assumed", () => {
  it("asks Convex before creating one, and again after", async () => {
    const root = await workspace();
    const convex = recorder();

    await run({ root, io: recordingIo([PROJECT]).io, transport: convex.transport });

    const checks = convex.calls.filter((args) => args[0] === "env" && args[1] === "list");
    expect(checks).toHaveLength(2);
    for (const check of checks) {
      expect(check).toContain(TARGET);
      // Read-only, and names only: nothing is created, changed, or printed that is secret.
      expect(check).toContain("--names-only");
    }
  });

  it("does not report a database it could not see", async () => {
    const root = await workspace();
    // Creation reports success, but the deployment is not there afterwards.
    const convex = recorder([{ match: "env list", result: { exitCode: 1, stderr: "Deployment not found." } }]);
    const io = recordingIo([PROJECT]);

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("failed");
    expect(result.reason).toBe("deployment_not_found");
    expect(io.shownText()).not.toContain("DATABASE READY");
    // Nothing was pushed to a deployment nobody has seen.
    expect(sequence(convex.calls)).not.toContain("deploy --env-file");
    // And the project it did create is still recorded, so the next run continues it.
    expect(await marker(root)).toMatchObject({ project: PROJECT, team: TEAM });
  });

  it("refuses a development deployment even if Convex issued a key for one", async () => {
    const root = await workspace();
    // A client's campaign data and a background job do not belong on a personal scratch
    // deployment, so a key that says `dev` stops the run rather than being built on.
    const io = recordingIo([PROJECT]);

    const result = await run({
      root, io: io.io, transport: recorder().transport,
      fileSystem: issuingFileSystem(`dev:${DEPLOYMENT}|synthetic`),
    });

    expect(result.status).toBe("failed");
    expect(result.reason).toBe("deployment_not_production");
    expect(io.shownText()).not.toContain("DATABASE READY");
  });

  it("proves the campaign software is live before saying the step is done", async () => {
    const root = await workspace();
    const io = recordingIo([PROJECT]);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("complete");
    expect(find(convex.calls, "function-spec")).toContain(TARGET);
    expect(io.shownText()).toContain("DATABASE READY");
    expect(io.shownText()).toContain("database started : yes, and confirmed");
  });
});

// ---------------------------------------------------------------------------------------
// A project that exists and a deployment that does not
// ---------------------------------------------------------------------------------------

describe("a run that creates the project and then cannot start it", () => {
  it("keeps the project it made, and says so without pretending nothing happened", async () => {
    const root = await workspace();
    const io = recordingIo([PROJECT]);
    const convex = recorder([{ match: "deployment create", result: { exitCode: 1, stderr: "boom" } }]);

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("failed");
    expect(result.reason).toBe("deployment_create_failed");
    expect(result.project).toBe(PROJECT);
    // The promise made to the client is the one the next run has to be able to keep.
    expect(io.shownText()).toContain("carry on from here");
    expect(io.shownText()).toContain("the same database");
    expect(io.shownText()).not.toContain("boom");
  });

  it("records the project the moment Convex creates it, before anything else can fail", async () => {
    const root = await workspace();
    const convex = recorder([{ match: "deployment create", result: { exitCode: 1, stderr: "boom" } }]);

    await run({ root, io: recordingIo([PROJECT]).io, transport: convex.transport });

    // This is the whole fix for the reported failure: without this written down, the next
    // run has nothing to continue and asks for a name again.
    expect(await marker(root)).toMatchObject({
      team: TEAM, project: PROJECT, reference: PRODUCTION_REFERENCE,
      deployment: null, stage: "project_created",
    });
  });

  it("continues the same project on the next run, and creates no second one", async () => {
    const root = await workspace();
    const first = recorder([{ match: "deployment create", result: { exitCode: 1, stderr: "boom" } }]);
    await run({ root, io: recordingIo([PROJECT]).io, transport: first.transport });

    // The client does exactly what they were told: they run the same command again.
    const second = recordingIo();
    const rerun = recorder();
    const result = await run({ root, io: second.io, transport: rerun.transport });

    expect(result.status).toBe("complete");
    // Not asked for a name again. That question is what produced a second project.
    expect(second.shownText()).not.toContain("What should we call");
    expect(sequence(rerun.calls)).not.toContain("project create");
    // It picks up at the step that failed, against the project that already exists.
    expect(find(rerun.calls, "deployment", "create")).toContain(TARGET);
    expect(result.project).toBe(PROJECT);
  });

  it("makes no second deployment either, once one exists", async () => {
    const root = await halfFinished("project_created");
    const convex = recorder([], { provisioned: true });

    const result = await run({ root, io: recordingIo().io, transport: convex.transport });

    expect(result.status).toBe("complete");
    expect(sequence(convex.calls)).not.toContain("project create");
    expect(sequence(convex.calls)).not.toContain("deployment create");
  });
});

// ---------------------------------------------------------------------------------------
// Local state that does not match what exists
// ---------------------------------------------------------------------------------------

describe("a folder whose record of itself is incomplete", () => {
  it("reads a marker written before any of this existed", () => {
    // Markers already on client machines recorded finished work and nothing else.
    expect(readProvenance(JSON.stringify({
      team: null, project: PROJECT, reference: PRODUCTION_REFERENCE, deployment: DEPLOYMENT,
    }))).toEqual({
      team: null, project: PROJECT, reference: PRODUCTION_REFERENCE,
      deployment: DEPLOYMENT, region: null, stage: "connected",
    });
    // And an unfinished one is read as unfinished rather than discarded.
    expect(readProvenance(JSON.stringify({
      team: TEAM, project: PROJECT, reference: PRODUCTION_REFERENCE,
      deployment: null, region: "us", stage: "project_created",
    }))?.stage).toBe("project_created");
    for (const unusable of ["", "{", "null", "[]", JSON.stringify({ project: PROJECT })]) {
      expect(readProvenance(unusable), unusable).toBeNull();
    }
  });

  it("asks the one question a client can answer when a project's fate is unknown", async () => {
    // A run killed between asking Convex for a project and hearing back. Nothing local knows
    // whether it exists, and Convex has no command that lists projects — so the client is
    // asked about the one place they can see it, and no second project is created either way.
    const root = await halfFinished("creating", { team: null, region: null });
    const io = recordingIo([TEAM], [true]);
    const convex = recorder([], { provisioned: true });

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("complete");
    expect(io.confirmed.join(" ")).toContain(PROJECT);
    expect(io.shownText()).toContain("Convex dashboard");
    expect(sequence(convex.calls)).not.toContain("project create");
  });

  it("creates the project when the client confirms it was never made", async () => {
    const root = await halfFinished("creating", { team: null, region: null });
    const io = recordingIo([], [false]);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("complete");
    // The name they already chose, not a new question.
    expect(find(convex.calls, "project", "create")).toContain(PROJECT);
    expect(convex.calls.filter((args) => args[0] === "project" && args[1] === "create")).toHaveLength(1);
  });

  it("asks which workspace when it has a project but no way to address it", async () => {
    // A marker from a run that identified the project but not the team.
    const root = await halfFinished("project_created", { team: null });
    const io = recordingIo([TEAM]);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("complete");
    expect(io.shownText()).toContain("WHICH CONVEX ACCOUNT?");
    expect(find(convex.calls, "deployment", "create")).toContain(TARGET);
    expect(sequence(convex.calls)).not.toContain("project create");
  });

  it("stops without creating anything when it cannot be told where to create it", async () => {
    const root = await halfFinished("project_created", { team: null });
    const io = recordingIo([""]);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("refused");
    expect(result.reason).toBe("team_not_provided");
    expect(sequence(convex.calls)).not.toContain("deployment create");
    expect(sequence(convex.calls)).not.toContain("project create");
  });

  it("stops rather than creating a project it could not write down", async () => {
    const root = await workspace();
    const convex = recorder();
    // A folder that cannot be written to. Creating without recording is how a re-run ends up
    // making a second project, so it never gets that far.
    const fileSystem: GuidedConvexFileSystem = {
      ...issuingFileSystem(),
      async writeFile(path, data, options) {
        if (path.includes(".techify")) throw new Error("read-only");
        await issuingFileSystem().writeFile(path, data, options);
      },
    };

    const result = await run({ root, io: recordingIo([PROJECT]).io, transport: convex.transport, fileSystem });

    expect(result.status).toBe("failed");
    expect(result.reason).toBe("provenance_not_written");
    expect(sequence(convex.calls)).not.toContain("project create");
  });

  it("keeps the recorded project when a foreign key is pasted in beside it", async () => {
    const root = await halfFinished("project_created");
    await writeFile(resolve(root, ".env"), `CONVEX_DEPLOY_KEY=dev:someone-elses-999|synthetic\n`, "utf8");
    const io = recordingIo([], false);
    const convex = recorder();

    const result = await run({ root, io: io.io, transport: convex.transport });

    // Half-rewired folders are never resolved silently, part-finished or not.
    expect(result.status).toBe("refused");
    expect(result.reason).toBe("unconfirmed_existing_deployment");
    expect(convex.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// The credential each command is run with
// ---------------------------------------------------------------------------------------

/**
 * The second live failure, and the reason it only appeared against a real account.
 *
 * Convex has two credentials that are not interchangeable. The account you sign in with can
 * see your teams and projects; a deploy key authenticates to one deployment and nothing else.
 * The CLI prefers `CONVEX_DEPLOY_KEY` whenever it is set — and it reads `.env` itself, so it
 * finds the one setup has just saved — after which every command that has to look up a team
 * and project is refused:
 *
 *   Error fetching GET .../api/teams/<team>/projects/<project>/deployments
 *   400 Bad Request: UnexpectedAuthHeaderFormat
 *
 * Which is why setup got exactly as far as saving the key and no further, and why the run
 * after it failed at the very first check instead. No fake could have caught this: the
 * recorder answered every command, and the credential never mattered.
 */

/** What Convex answers when it is handed a deploy key for a question about a team. */
const WRONG_CREDENTIAL = {
  exitCode: 1,
  stdout: "",
  stderr: `Error fetching GET https://api.convex.dev/api/teams/${TEAM}/projects/${PROJECT}/deployments`
    + " 400 Bad Request: UnexpectedAuthHeaderFormat: Unexpected auth header format."
    + " If you are trying to use preview deployments, please generate a new key in the Convex dashboard.",
};

/** What Convex answers when the deployment genuinely is not there. */
const DEPLOYMENT_MISSING = {
  exitCode: 1,
  stdout: "",
  stderr: `Deployment "${PRODUCTION_REFERENCE}" not found. To create a new deployment, use`
    + ` npx convex deployment create ${TARGET} --select`,
};

describe("the deploy key is never used as the account credential", () => {
  it("keeps it out of the environment of every command", async () => {
    const root = await workspace(`CONVEX_DEPLOY_KEY=${DEPLOY_KEY}\n`, DEPLOYMENT);
    const convex = recorder([], { provisioned: true });

    await run({ root, io: recordingIo().io, transport: convex.transport });

    expect(convex.requests.length).toBeGreaterThan(0);
    for (const request of convex.requests) {
      // Empty rather than absent: the CLI loads `.env` itself, so leaving the variable out
      // of the environment does not keep the key out of the CLI. Empty is what it reads as
      // "no key", and an account credential is then used for the lookups that need one.
      expect(request.env.CONVEX_DEPLOY_KEY, request.args.join(" ")).toBe("");
    }
  });

  it("still gives the push the key, by naming the file it lives in", async () => {
    const root = await workspace(`CONVEX_DEPLOY_KEY=${DEPLOY_KEY}\n`, DEPLOYMENT);
    const convex = recorder([], { provisioned: true });

    await run({ root, io: recordingIo().io, transport: convex.transport });

    // `deploy` is the one command that uses the key, and it asks for it by name. Everything
    // else names its target with the fully qualified reference instead.
    expect(find(convex.calls, "deploy")).toEqual(["deploy", "--env-file", ".env"]);
  });

  it("does not stop working the moment the key is saved", async () => {
    // The live shape of the first failure: a fresh run got as far as writing the key, and the
    // next command — the first one after it — was refused. Here every command would be
    // refused if it carried the key, so a run that finishes proves none of them did.
    const root = await workspace();
    const convex = recorder();
    const refusing = async (request: { args: string[]; env: Record<string, string | undefined> }) => {
      if (request.env.CONVEX_DEPLOY_KEY) return WRONG_CREDENTIAL;
      return await convex.transport(request);
    };

    const result = await run({ root, io: recordingIo([PROJECT]).io, transport: refusing as never });

    expect(result.status).toBe("complete");
  });
});

describe("a check that could not be made is not read as a missing database", () => {
  it("tells the two apart by what Convex actually said", () => {
    expect(readDeploymentPresence({ exitCode: 0, stdout: "PIPELINE_SERVICE_TOKEN", stderr: "" })).toBe("present");
    expect(readDeploymentPresence(DEPLOYMENT_MISSING)).toBe("absent");
    // A credential Convex would not accept says nothing about whether the deployment exists.
    expect(readDeploymentPresence(WRONG_CREDENTIAL)).toBe("unknown");
    expect(readDeploymentPresence({
      exitCode: 1, stdout: "", stderr: "You don't have access to the selected project.",
    })).toBe("unknown");
    expect(readDeploymentPresence({ exitCode: 0, stdout: "", stderr: "", timedOut: true })).toBe("unknown");
    expect(readDeploymentPresence({ exitCode: null, stdout: "", stderr: "", launchFailed: true })).toBe("unknown");
  });

  it("stops instead of creating a second deployment it cannot see", async () => {
    // This is the run the client saw second: the check was refused, setup read that as "no
    // deployment", tried to create one that already existed, and reported that the database
    // could not be started — a sentence about a step that had worked perfectly.
    const root = await halfFinished("connected", { deployment: DEPLOYMENT });
    const io = recordingIo();
    const convex = recorder([{ match: "env list", result: WRONG_CREDENTIAL }]);

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("failed");
    expect(result.reason).toBe("deployment_check_failed");
    // Decisive: the irreversible command was never reached.
    expect(sequence(convex.calls)).not.toContain("deployment create");
    expect(io.shownText()).not.toContain("could not be started");
    expect(io.shownText()).toContain("stopped rather than");
    // And the database it already has is still recorded, unchanged.
    expect(await marker(root)).toMatchObject({ project: PROJECT, deployment: DEPLOYMENT, stage: "connected" });
  });

  it("still creates one when Convex says there is none", async () => {
    const root = await halfFinished("project_created");
    const convex = recorder([{ match: "env list", result: DEPLOYMENT_MISSING }]);

    // The check says absent every time, so creation is attempted and then not confirmed —
    // which is the right answer, and a different one from "could not ask".
    const result = await run({ root, io: recordingIo().io, transport: convex.transport });

    expect(find(convex.calls, "deployment", "create")).toContain(TARGET);
    expect(result.reason).toBe("deployment_not_found");
  });
});

describe("the real reason is kept where Techify can read it", () => {
  it("records what Convex said, and shows the client none of it", async () => {
    const root = await halfFinished("connected", { deployment: DEPLOYMENT });
    const io = recordingIo();

    await run({
      root, io: io.io,
      transport: recorder([{ match: "env list", result: WRONG_CREDENTIAL }]).transport,
    });

    const log = await readFile(resolve(root, DIAGNOSTIC_PATH), "utf8");
    expect(log).toContain("UnexpectedAuthHeaderFormat");
    expect(log).toContain("checking the deployment");
    // The client gets a sentence they can act on, and none of the machinery behind it.
    expect(io.shownText()).not.toContain("UnexpectedAuthHeaderFormat");
    expect(io.shownText()).not.toContain("api.convex.dev");
    expect(io.shownText()).toContain("The details have been saved for your coding agent.");
  });

  it("keeps a key or a token out of the log, which outlives the run", async () => {
    const root = await workspace();
    const leaky = {
      exitCode: 1,
      stdout: `using ${DEPLOY_KEY}`,
      stderr: `and ${SERVICE_TOKEN} in the clear`,
    };

    await run({
      root, io: recordingIo([PROJECT]).io,
      transport: recorder([{ match: "project create", result: leaky }]).transport,
    });

    const log = await readFile(resolve(root, DIAGNOSTIC_PATH), "utf8");
    expect(log).not.toContain(DEPLOY_KEY);
    expect(log).not.toContain(SERVICE_TOKEN);
    expect(log).toContain("[deploy key removed]");
    expect(log).toContain("[token removed]");
  });

  it("redacts every shape of key, and leaves ordinary words alone", () => {
    expect(redactSecrets(`prod:${DEPLOYMENT}|material`)).toBe("[deploy key removed]");
    expect(redactSecrets(`dev:${DEPLOYMENT}|material`)).toBe("[deploy key removed]");
    expect(redactSecrets("project:team:proj|material")).toBe("[deploy key removed]");
    expect(redactSecrets("a".repeat(64))).toBe("[token removed]");
    expect(redactSecrets("Deployment not found.")).toBe("Deployment not found.");
  });

  it("is written somewhere the client's repository never carries", async () => {
    // It holds Convex's own error output. That is for Techify, not for a commit.
    const ignore = await readFile(resolve(process.cwd(), ".gitignore"), "utf8");
    expect(DIAGNOSTIC_PATH.startsWith(".techify/")).toBe(true);
    expect(ignore).toMatch(/^\.techify/m);
  });
});

describe("the folder the live test was left in", () => {
  it("finishes from a saved key with no address yet, and writes the address", async () => {
    // Exactly what the live run left behind: the marker says connected, the key is saved, and
    // `CONVEX_URL` is absent because it is written last, from Convex's own report of the
    // deployment it just verified. The next run has to finish, not start again.
    const root = await workspace(
      `CONVEX_DEPLOY_KEY=${DEPLOY_KEY}\nPIPELINE_SERVICE_TOKEN=${SERVICE_TOKEN}\n`,
      DEPLOYMENT,
    );
    expect(await readEnv(root)).not.toHaveProperty("CONVEX_URL");
    const io = recordingIo();
    const convex = recorder([], { provisioned: true });

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("complete");
    expect((await readEnv(root)).CONVEX_URL).toBe(deploymentUrl(DEPLOYMENT));
    expect(io.shownText()).toContain("DATABASE READY");
    // Nothing was made a second time, and no question was asked.
    expect(sequence(convex.calls)).toEqual([
      "env list", "env set", "deploy --env-file", "function-spec --deployment",
    ]);
    expect(io.confirmed).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// Proving the campaign software is really deployed
// ---------------------------------------------------------------------------------------

/**
 * The third live failure, and the one the tests themselves were hiding.
 *
 * Setup finished deploying a client's database — sixty-nine functions, every one the campaign
 * runtime needs — and then told them it "could not be confirmed as working". The check was a
 * plain-text search of Convex's report for `pipeline:start`, and Convex does not spell it that
 * way: `function-spec` writes the module as the file it compiled to, `pipeline.js:start`. The
 * string being searched for could never appear, so the check had never passed against a real
 * deployment and never could.
 *
 * It passed here only because the fake was written to satisfy the check rather than to
 * imitate Convex: it returned one function, spelled the way the check wanted. A fake built
 * around the assertion cannot test the assumption underneath it. So the fixture below is a
 * real capture, and the fake now answers the way Convex does.
 */

/** What a real deployment of this repository reports, captured from one. */
async function realFunctionSpec(): Promise<string> {
  return await readFile(
    resolve(process.cwd(), "tests/setup/fixtures/convex-function-spec.json"), "utf8",
  );
}

describe("the two ways Convex names a function", () => {
  it("translates a calling name into the name the report uses", () => {
    expect(specIdentifier("pipeline:start")).toBe("pipeline.js:start");
    expect(specIdentifier("leads:upsertMany")).toBe("leads.js:upsertMany");
    // A nested module keeps its path; only the export is separated.
    expect(specIdentifier("sourcing/batches:open")).toBe("sourcing/batches.js:open");
    // Nothing to separate, nothing to do.
    expect(specIdentifier("start")).toBe("start");
  });

  it("reads the deployed functions out of the report rather than searching its text", async () => {
    const spec = await realFunctionSpec();
    const deployed = functionsFromFunctionSpec(spec);

    expect(deployed).not.toBeNull();
    expect(deployed).toContain("pipeline.js:start");
    // The name the old check looked for is absent from a perfectly healthy deployment.
    expect(spec).not.toContain('"pipeline:start"');
    expect(deployed).not.toContain("pipeline:start");
  });

  it("says nothing was readable rather than nothing was deployed", () => {
    // The distinction decides whether a working database is failed. An unreadable report is
    // not an empty one.
    for (const unreadable of ["", "not json", "[]", "null", JSON.stringify({ url: "x" }),
                              JSON.stringify({ functions: "no" })]) {
      expect(functionsFromFunctionSpec(unreadable), unreadable).toBeNull();
      expect(missingRuntimeFunctions(unreadable, ["pipeline:start"]), unreadable).toBeNull();
    }
    // An empty deployment reads as empty, which is a different and answerable answer.
    expect(functionsFromFunctionSpec(JSON.stringify({ url: "x", functions: [] }))).toEqual([]);
  });
});

describe("what setup accepts as proof that the runtime is deployed", () => {
  it("accepts a real deployment of this repository", async () => {
    expect(missingRuntimeFunctions(await realFunctionSpec(), REQUIRED_RUNTIME_FUNCTIONS)).toEqual([]);
  });

  it("covers every function the campaign runtime actually calls", async () => {
    // The list in the setup module and the references in the runtime are the same contract
    // written twice. This is what stops the second copy drifting: add a call in the runtime
    // and this fails until the deployment check knows to look for it.
    const sources = await Promise.all(
      (await readdir(resolve(process.cwd(), "pipeline/src")))
        .filter((name) => name.endsWith(".ts"))
        .map(async (name) => await readFile(resolve(process.cwd(), "pipeline/src", name), "utf8")),
    );
    const called = [...new Set(
      [...sources.join("\n").matchAll(/makeFunctionReference<[\s\S]*?>\(\s*"([^"]+)"\s*\)/g)]
        .map((match) => match[1] as string),
    )].sort();

    expect(called.length).toBeGreaterThan(20);
    expect([...REQUIRED_RUNTIME_FUNCTIONS].sort()).toEqual(called);
  });

  it("refuses a deployment that is missing a function the campaign needs", async () => {
    const root = await workspace(`CONVEX_DEPLOY_KEY=${DEPLOY_KEY}\n`, DEPLOYMENT);
    const io = recordingIo();
    const convex = recorder([
      { match: "function-spec", result: { stdout: functionSpec({ without: ["pipeline:start"] }) } },
    ], { provisioned: true });

    const result = await run({ root, io: io.io, transport: convex.transport });

    expect(result.status).toBe("failed");
    expect(result.reason).toBe("verification_failed");
    expect(io.shownText()).not.toContain("DATABASE READY");
  });

  it("refuses the spelling that can never appear, however much of it is there", async () => {
    // The exact old bug, inverted: a report that names every function in the calling form is
    // not a report of a deployment, and must not be accepted as one.
    const callingForm = REQUIRED_RUNTIME_FUNCTIONS.map((name) => name);
    expect(missingRuntimeFunctions(functionSpec({ identifiers: callingForm }), REQUIRED_RUNTIME_FUNCTIONS))
      .toEqual([...REQUIRED_RUNTIME_FUNCTIONS]);
  });

  it("does not accept a name that merely appears somewhere in the report", () => {
    // The old check was a substring search, so a function mentioned in any other function's
    // description would have satisfied it.
    const decoy = JSON.stringify({
      url: deploymentUrl(DEPLOYMENT),
      functions: [{ identifier: "leads.js:upsertMany", returns: "see pipeline.js:start" }],
    });
    expect(missingRuntimeFunctions(decoy, ["pipeline:start"])).toEqual(["pipeline:start"]);
  });
});

describe("the address is written only once the software is genuinely proven", () => {
  it("writes it after a deployment that really carries the runtime", async () => {
    const root = await workspace(`CONVEX_DEPLOY_KEY=${DEPLOY_KEY}\n`, DEPLOYMENT);

    const result = await run({ root, io: recordingIo().io, transport: recorder([], { provisioned: true }).transport });

    expect(result.status).toBe("complete");
    expect((await readEnv(root)).CONVEX_URL).toBe(deploymentUrl(DEPLOYMENT));
  });

  it("leaves it unwritten when the proof fails, so nothing downstream reads a half-setup", async () => {
    const root = await workspace(`CONVEX_DEPLOY_KEY=${DEPLOY_KEY}\n`, DEPLOYMENT);
    const convex = recorder([
      { match: "function-spec", result: { stdout: functionSpec({ without: ["pipeline:finish"] }) } },
    ], { provisioned: true });

    const result = await run({ root, io: recordingIo().io, transport: convex.transport });

    expect(result.status).toBe("failed");
    // Railway reads this to find the database. It is never written for one that did not pass.
    expect(await readEnv(root)).not.toHaveProperty("CONVEX_URL");
  });
});

describe("a failure explains itself without emptying the log", () => {
  it("writes what was missing rather than the whole deployment", async () => {
    const root = await workspace(`CONVEX_DEPLOY_KEY=${DEPLOY_KEY}\n`, DEPLOYMENT);
    const spec = functionSpec({ without: ["pipeline:start", "pipeline:finish"] });
    const convex = recorder([{ match: "function-spec", result: { stdout: spec } }], { provisioned: true });

    await run({ root, io: recordingIo().io, transport: convex.transport });
    const log = await readFile(resolve(root, DIAGNOSTIC_PATH), "utf8");

    // Listed in the order the contract lists them, not the order they went missing.
    expect(log).toContain("missing: pipeline:finish, pipeline:start");
    expect(log).toContain("the campaign runtime needs");
    // The report itself is thousands of times longer than the answer it contains. Writing it
    // pushed everything else out of the log, including the evidence that mattered.
    expect(log.length).toBeLessThan(spec.length);
    expect(log).not.toContain("visibility");
  });

  it("keeps one huge answer from evicting the rest of the log", async () => {
    const root = await workspace();
    const enormous = "x".repeat(200_000);
    const convex = recorder([
      { match: "project create", result: { exitCode: 1, stderr: enormous } },
    ]);

    await run({ root, io: recordingIo([PROJECT]).io, transport: convex.transport });
    const log = await readFile(resolve(root, DIAGNOSTIC_PATH), "utf8");

    expect(log.length).toBeLessThan(10_000);
    expect(log).toContain("more characters not kept");
    // The step it failed at survives, which is the part somebody actually needs.
    expect(log).toContain("creating the project");
  });

  it("summarises a readable report and admits when one is unreadable", async () => {
    const good = { exitCode: 0, stdout: await realFunctionSpec(), stderr: "" };
    expect(describeVerification(good, ["pipeline:start"]))
      .toContain("the deployment exposes 66 functions");
    expect(describeVerification(good, ["pipeline:start"])).toContain("missing: pipeline:start");

    const unreadable = { exitCode: 0, stdout: "not json", stderr: "" };
    expect(describeVerification(unreadable, null)).toContain("could not be read");

    // A command that did not run has its own output kept instead; there is nothing to summarise.
    expect(describeVerification({ exitCode: 1, stdout: "", stderr: "boom" }, null)).toBeUndefined();
  });
});
