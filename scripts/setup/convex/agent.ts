import { spawn, spawnSync } from "node:child_process";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  runGuidedConvexSetup,
  type GuidedConvexFileSystem,
  type GuidedConvexIo,
  type GuidedConvexOptions,
  type GuidedConvexResult,
} from "./provision.ts";
import type { ConvexCommandResult } from "../validators/convex.ts";
import {
  createFreshSetupState,
  inspectSetupState,
  recordSectionComplete,
  writeSetupState,
} from "../state.ts";
import { CONVEX_SETUP_SECTION } from "./provision.ts";

export type AgentConvexRequest = {
  projectName?: string;
  team?: string;
  useExistingDeployment?: boolean;
  interruptedProjectExists?: boolean;
};

type InputField = keyof AgentConvexRequest;

class ConvexInputRequired extends Error {
  readonly field: InputField;
  readonly question: string;

  constructor(field: InputField, question: string) {
    super(question);
    this.field = field;
    this.question = question;
  }
}

export type AgentConvexResult = GuidedConvexResult | {
  status: "input_required";
  field: InputField;
  question: string;
  summary: string[];
};

async function hasConvexLogin(repositoryRoot: string): Promise<boolean> {
  const result = spawnSync(process.execPath, [
    resolve(repositoryRoot, "node_modules/convex/bin/main.js"), "login", "status",
  ], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return result.status === 0 && /Status:\s+Logged in\b/i.test(`${result.stdout}\n${result.stderr}`);
}

const fileSystem: GuidedConvexFileSystem = {
  readFile: (path, encoding) => readFile(path, encoding),
  mkdir: async (path, options) => { await mkdir(path, options); },
  writeFile: (path, data, options) => writeFile(path, data, options),
  rm: (path, options) => rm(path, { force: options.force }),
  async exists(path) {
    try { await access(path); return true; } catch { return false; }
  },
};

function openBrowser(url: string): void {
  const launch = process.platform === "win32"
    ? { command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] }
    : process.platform === "darwin"
      ? { command: "open", args: [url] }
      : { command: "xdg-open", args: [url] };
  const child = spawn(launch.command, launch.args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => undefined);
  child.unref();
}

async function runConvexCommand(request: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<ConvexCommandResult> {
  return await new Promise((resolveResult) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let authorizationOpened = false;
    const child = spawn(request.command, request.args, {
      cwd: request.cwd,
      env: request.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const finish = (result: ConvexCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolveResult(result);
    };
    const inspectAuthorizationUrl = () => {
      if (authorizationOpened || !request.args.includes("--no-open")) return;
      const match = `${stdout}\n${stderr}`.match(/https:\/\/auth\.convex\.dev\/device\?[^\s]+/);
      if (!match) return;
      authorizationOpened = true;
      openBrowser(match[0]);
    };

    child.stdout.on("data", (chunk) => {
      stdout += new TextDecoder().decode(chunk);
      inspectAuthorizationUrl();
    });
    child.stderr.on("data", (chunk) => {
      stderr += new TextDecoder().decode(chunk);
      inspectAuthorizationUrl();
    });
    child.once("error", () => finish({
      exitCode: null,
      stdout,
      stderr,
      launchFailed: true,
    }));
    child.once("close", (exitCode) => finish({ exitCode, stdout, stderr }));

    const timeout = setTimeout(() => {
      child.kill();
      finish({ exitCode: null, stdout, stderr, timedOut: true });
    }, request.timeoutMs);
  });
}

function ioFor(request: AgentConvexRequest, summary: string[]): GuidedConvexIo {
  return {
    async show(lines) { summary.push(...lines); },
    async ask(question) {
      const field: InputField = question.startsWith("Which workspace") ? "team" : "projectName";
      const answer = request[field];
      if (typeof answer !== "string" || !answer.trim()) throw new ConvexInputRequired(field, question);
      return answer;
    },
    async confirm(question) {
      const field: InputField = question.startsWith("Do you see a project")
        ? "interruptedProjectExists"
        : "useExistingDeployment";
      const answer = request[field];
      if (typeof answer !== "boolean") throw new ConvexInputRequired(field, question);
      return answer;
    },
  };
}

export async function runAgentConvexSetup(
  repositoryRoot: string,
  request: AgentConvexRequest = {},
  overrides: Partial<GuidedConvexOptions> = {},
): Promise<AgentConvexResult> {
  const summary: string[] = [];
  try {
    const result = await runGuidedConvexSetup({
      repositoryRoot,
      io: ioFor(request, summary),
      transport: runConvexCommand,
      fileSystem,
      hasConvexLogin: () => hasConvexLogin(repositoryRoot),
      ...overrides,
    });
    if (result.status === "complete") {
      const inspection = await inspectSetupState(repositoryRoot);
      const state = inspection.kind === "fresh" ? createFreshSetupState() : inspection.state;
      await writeSetupState(repositoryRoot, recordSectionComplete(state, CONVEX_SETUP_SECTION));
    }
    return result;
  } catch (error) {
    if (error instanceof ConvexInputRequired) {
      return { status: "input_required", field: error.field, question: error.question, summary };
    }
    throw error;
  }
}
