import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

export const REQUIRED_STARTER_FILES = [
  ".env.example",
  ".nvmrc",
  "package.json",
  "scripts/setup/agent-cli.ts",
] as const;

export type PreflightCheck = {
  name: "node" | "npm" | "repository" | "filesystem";
  passed: boolean;
  message: string;
};

export type PreflightResult = {
  root: string;
  nodeVersion: string;
  npmVersion: string;
  checks: PreflightCheck[];
};

export class SetupPreflightError extends Error {
  readonly checks: PreflightCheck[];

  constructor(checks: PreflightCheck[]) {
    super(checks.filter((check) => !check.passed).map((check) => check.message).join(" "));
    this.name = "SetupPreflightError";
    this.checks = checks;
  }
}

export function isSupportedNodeVersion(version: string): boolean {
  const match = /^v?(\d+)\./.exec(version.trim());
  return match !== null && Number(match[1]) === 24;
}

export function detectNpmVersion(): string {
  const npmCli = process.env.npm_execpath;
  const options = { encoding: "utf8" as const, env: process.env };
  const result = npmCli
    ? spawnSync(process.execPath, [npmCli, "--version"], options)
    : process.platform === "win32"
      ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "npm.cmd --version"], options)
      : spawnSync("npm", ["--version"], options);
  if (result.error || result.status !== 0) return "unavailable";
  return result.stdout.trim() || "unavailable";
}

async function repositoryCheck(root: string): Promise<PreflightCheck> {
  const missing: string[] = [];
  for (const path of REQUIRED_STARTER_FILES) {
    try {
      if (!(await stat(resolve(root, path))).isFile()) missing.push(path);
    } catch {
      missing.push(path);
    }
  }
  if (missing.length > 0) {
    return {
      name: "repository",
      passed: false,
      message: `Run setup from the repository root. Missing required file(s): ${missing.join(", ")}.`,
    };
  }
  try {
    const packageJson = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
    if (typeof packageJson?.scripts?.["setup:agent"] !== "string"
      || !packageJson.scripts["setup:agent"].includes("agent-cli.ts")) {
      throw new Error("agent setup script is missing");
    }
  } catch {
    return { name: "repository", passed: false, message: "package.json does not contain the expected setup command." };
  }
  return { name: "repository", passed: true, message: `Repository root found: ${root}` };
}

export async function runPreflight(options: {
  root: string;
  nodeVersion?: string;
  npmVersion?: string;
}): Promise<PreflightResult> {
  const nodeVersion = options.nodeVersion ?? process.version;
  const npmVersion = options.npmVersion ?? detectNpmVersion();
  const checks: PreflightCheck[] = [
    isSupportedNodeVersion(nodeVersion)
      ? { name: "node", passed: true, message: `Node ${nodeVersion.replace(/^v/, "")} is supported.` }
      : {
        name: "node",
        passed: false,
        message: `Node 24 LTS is required. Current version: ${nodeVersion.replace(/^v/, "") || "unknown"}. Run 'nvm use' and try again.`,
      },
    npmVersion !== "unavailable"
      ? { name: "npm", passed: true, message: `npm ${npmVersion} is available.` }
      : { name: "npm", passed: false, message: "npm is unavailable. Install npm with Node 24 LTS and try again." },
    await repositoryCheck(options.root),
  ];
  try {
    await access(options.root, constants.W_OK);
    checks.push({ name: "filesystem", passed: true, message: "Local setup files can be written here." });
  } catch {
    checks.push({ name: "filesystem", passed: false, message: "This folder is not writable. Check folder permissions and try again." });
  }
  if (checks.some((check) => !check.passed)) throw new SetupPreflightError(checks);
  return { root: options.root, nodeVersion, npmVersion, checks };
}
