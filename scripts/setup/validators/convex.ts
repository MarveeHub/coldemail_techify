import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { validationResult, type CredentialValidationResult, type ValidatorClock } from "./types.ts";

export type ConvexCommandResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  launchFailed?: boolean;
};

export type ConvexCommandTransport = (request: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}) => Promise<ConvexCommandResult>;

const defaultClock: ValidatorClock = () => new Date();

const defaultTransport: ConvexCommandTransport = async (request) => {
  const result = spawnSync(request.command, request.args, {
    cwd: request.cwd,
    encoding: "utf8",
    env: request.env,
    timeout: request.timeoutMs,
  });
  const errorCode = (result.error as (Error & { code?: string }) | undefined)?.code;
  return {
    exitCode: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: errorCode === "ETIMEDOUT",
    launchFailed: Boolean(result.error) && errorCode !== "ETIMEDOUT",
  };
};

function hasValidFunctionSpec(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const root = value as Record<string, unknown>;
  return typeof root.url === "string" && /^https:\/\//.test(root.url)
    && typeof root.functions === "object" && root.functions !== null;
}

export async function validateConvexDeployCredential(options: {
  credential: string;
  repositoryRoot: string;
  transport?: ConvexCommandTransport;
  timeoutMs?: number;
  clock?: ValidatorClock;
}): Promise<CredentialValidationResult> {
  const clock = options.clock ?? defaultClock;
  if (!options.credential.trim()) {
    return validationResult("convex", "invalid", "Convex deploy credential is missing.", "invalid_authentication", clock);
  }
  // Deployment-scoped keys only, production or development. A `project:` or `preview:` key
  // authorizes more than one deployment, so a read made with it proves nothing about which
  // one the campaign is actually pointed at.
  if (!/^(?:prod|dev):[a-z0-9-]+\|.+$/i.test(options.credential.trim())) {
    return validationResult(
      "convex",
      "unavailable_or_uncertain",
      "Only a deployment-scoped Convex key can be checked safely during setup.",
      "validator_unavailable",
      clock,
    );
  }
  const transport = options.transport ?? defaultTransport;
  let result: ConvexCommandResult;
  try {
    result = await transport({
      command: process.execPath,
      args: [resolve(options.repositoryRoot, "node_modules/convex/bin/main.js"), "function-spec"],
      cwd: options.repositoryRoot,
      env: { PATH: process.env.PATH, CONVEX_DEPLOY_KEY: options.credential },
      timeoutMs: options.timeoutMs ?? 15_000,
    });
  } catch {
    return validationResult(
      "convex",
      "unavailable_or_uncertain",
      "Convex could not run the read-only contract check. The credential was not marked invalid.",
      "validator_unavailable",
      clock,
    );
  }
  if (result.timedOut) {
    return validationResult(
      "convex",
      "unavailable_or_uncertain",
      "Convex validation timed out. The credential was not marked invalid.",
      "timeout",
      clock,
    );
  }
  if (result.launchFailed) {
    return validationResult(
      "convex",
      "unavailable_or_uncertain",
      "The local Convex validator is unavailable. Install dependencies and try again.",
      "validator_unavailable",
      clock,
    );
  }
  if (result.exitCode !== 0) {
    const diagnostic = `${result.stdout} ${result.stderr}`.toLowerCase();
    if (/accesstokeninvalid|invalid (?:access |deploy )?(?:token|key)|401|unauthorized/.test(diagnostic)) {
      return validationResult(
        "convex",
        "invalid",
        "Convex rejected the deploy credential. Check the local value and try again.",
        "invalid_authentication",
        clock,
      );
    }
    if (/missing.?scope|insufficient.?permission|permission.?denied|403|forbidden/.test(diagnostic)) {
      return validationResult(
        "convex",
        "insufficient_permission",
        "The Convex credential does not have permission to inspect the selected deployment contract.",
        "permission_denied",
        clock,
      );
    }
    return validationResult(
      "convex",
      "unavailable_or_uncertain",
      "Convex could not confirm the credential right now. The credential was not marked invalid.",
      "provider_unavailable",
      clock,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return validationResult(
      "convex",
      "unavailable_or_uncertain",
      "Convex returned an unexpected contract response. The credential was not marked invalid.",
      "malformed_response",
      clock,
    );
  }
  if (!hasValidFunctionSpec(parsed)) {
    return validationResult(
      "convex",
      "unavailable_or_uncertain",
      "Convex returned an unexpected contract response. The credential was not marked invalid.",
      "malformed_response",
      clock,
    );
  }
  return validationResult(
    "convex",
    "validated",
    "Convex read-only deployment authentication succeeded.",
    "authenticated",
    clock,
  );
}
