import { spawnSync } from "node:child_process";
import { loadCredential } from "../setup/environment.ts";
import {
  buildRailwayVariableValues,
  RAILWAY_SCHEDULED_VARIABLE_NAMES,
} from "./variables.ts";

const PIPELINE_CONFIG_BUILD = "../../dist/pipeline/config.js";
type LoadCampaignConfig = typeof import("../../pipeline/src/config.ts").loadCampaignConfig;

function argument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function railway(args: string[], input?: string): string {
  const command = process.platform === "win32" ? "railway.cmd" : "railway";
  const result = spawnSync(command, args, {
    cwd: process.cwd(),
    encoding: "utf8",
    input,
    shell: process.platform === "win32",
    timeout: 30_000,
  });
  if (result.status !== 0) {
    throw new Error(`Railway CLI failed while running ${args.slice(0, 2).join(" ")}. No value was printed.`);
  }
  return result.stdout;
}

async function credential(name: string): Promise<string> {
  const loaded = await loadCredential(process.cwd(), name);
  if (loaded.presence !== "present") throw new Error(`${name} is not saved in the local credential file`);
  return loaded.value;
}

async function main(): Promise<void> {
  const campaignSlug = argument("--campaign");
  const service = argument("--service");
  const includeInstantly = process.argv.includes("--include-instantly");
  const { loadCampaignConfig } = await import(PIPELINE_CONFIG_BUILD) as {
    loadCampaignConfig: LoadCampaignConfig;
  };
  const config = await loadCampaignConfig(campaignSlug);
  railway(["status", "--json"]);

  const values = buildRailwayVariableValues({
    campaignSlug,
    environment: config.environment,
    apifyToken: await credential("APIFY_API_TOKEN"),
    convexDeployKey: await credential("CONVEX_DEPLOY_KEY"),
    convexUrl: await credential("CONVEX_URL"),
    pipelineServiceToken: await credential("PIPELINE_SERVICE_TOKEN"),
  });

  for (const name of RAILWAY_SCHEDULED_VARIABLE_NAMES) {
    railway([
      "variable", "set", name, "--stdin", "--skip-deploys",
      "--service", service, "--environment", "production", "--json",
    ], `${values[name]}\n`);
  }
  if (includeInstantly) {
    // Only use this option after the separate paused-lead-upload approval. The upload
    // switch still remains off; setting a credential is not itself upload permission.
    railway([
      "variable", "set", "INSTANTLY_API_KEY", "--stdin", "--skip-deploys",
      "--service", service, "--environment", "production", "--json",
    ], `${await credential("INSTANTLY_API_KEY")}\n`);
  }

  const listed = JSON.parse(railway([
    "variable", "list", "--service", service, "--environment", "production", "--json",
  ])) as Record<string, unknown>;
  const missing: string[] = RAILWAY_SCHEDULED_VARIABLE_NAMES.filter((name) => !(name in listed));
  if (includeInstantly && !("INSTANTLY_API_KEY" in listed)) missing.push("INSTANTLY_API_KEY");
  if (missing.length > 0) throw new Error(`Railway did not report these variable names: ${missing.join(", ")}`);

  process.stdout.write(
    `Railway variables are ready for ${campaignSlug}. Values were not printed. `
    + "Background sourcing remains disabled. No deployment was started.\n",
  );
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Railway variables could not be configured."}\n`);
  process.exitCode = 1;
});
