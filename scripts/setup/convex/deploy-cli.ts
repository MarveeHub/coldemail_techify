import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { REQUIRED_RUNTIME_FUNCTIONS } from "./provision.ts";
import { missingRuntimeFunctions } from "./reference.ts";

/**
 * Bring a campaign's database up to the code in this folder, then prove it.
 *
 * Setup deploys the database once. A template update can change the database code too, and
 * the update command never deploys anything by itself, so this is the step after an update:
 * it deploys with the deploy key setup saved, then checks that every function the campaign
 * calls is live. It needs no sign-in, because the key names one deployment and no other.
 *
 * It changes only the campaign's own database. Existing leads stay as they are.
 */
const root = process.cwd();
const RULE = "=".repeat(60);

function say(heading: string, lines: string[]): void {
  process.stdout.write(`${[RULE, heading, RULE, "", ...lines, ""].join("\n")}\n`);
}

function convex(args: string[]): { ok: boolean; stdout: string } {
  const result = spawnSync(process.execPath, [resolve(root, "node_modules/convex/bin/main.js"), ...args], {
    cwd: root, encoding: "utf8",
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "" };
}

const envText = await readFile(resolve(root, ".env"), "utf8").catch(() => "");
const hasKey = /^CONVEX_DEPLOY_KEY=\S+/m.test(envText);
if (!hasKey) {
  say("DATABASE NOT UPDATED", [
    "This folder has no saved database key, so nothing was deployed.",
    "Run the database step of setup first: npm run setup:agent -- database",
  ]);
  process.exitCode = 1;
} else if (!convex(["deploy", "--env-file", ".env"]).ok) {
  say("DATABASE NOT UPDATED", [
    "The database could not be updated. Nothing was lost; your leads are as they were.",
    "Run this again. If it fails twice, your coding agent can find out why.",
  ]);
  process.exitCode = 1;
} else {
  const spec = convex(["function-spec"]);
  const missing = spec.ok ? missingRuntimeFunctions(spec.stdout, REQUIRED_RUNTIME_FUNCTIONS) : null;
  if (missing === null || missing.length > 0) {
    say("DATABASE NOT CONFIRMED", [
      "The database was updated but could not be confirmed as complete.",
      "Run this again. If it does not confirm, your coding agent can find out why.",
    ]);
    process.exitCode = 1;
  } else {
    say("DATABASE UPDATED", [
      "Your campaign database now runs this version, and every part the campaign uses is live.",
      "Nothing was sent and no campaign was started.",
    ]);
  }
}
