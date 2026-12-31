import { spawnSync } from "node:child_process";
import { loadCredential } from "../setup/environment.ts";
import { buildBackgroundVariableValues } from "../background/variables.ts";

/**
 * Runs the hourly lead-sourcing job on Render, through Render's public API.
 *
 *   npm run render -- check
 *   npm run render -- status
 *   npm run render -- deploy --campaign <slug> [--include-instantly] [--branch main] [--region oregon]
 *   npm run render -- switch schedule|upload on|off
 *   npm run render -- run
 *   npm run render -- logs [--limit 50]
 *
 * The job is a Render cron job built from the repository's Dockerfile. Its image CMD runs one
 * bounded firing and exits, so the same runtime works on Render and on Railway. Values from
 * `.env` are sent to Render and never printed.
 */
const API = "https://api.render.com/v1";
const SERVICE_NAME = "lead-sourcing";
const SCHEDULE = "0 * * * *";
const SWITCHES = { schedule: "PIPELINE_SCHEDULE_ENABLED", upload: "PIPELINE_UPLOAD_ENABLED" } as const;
const PIPELINE_CONFIG_BUILD = "../../dist/pipeline/config.js";
type LoadCampaignConfig = typeof import("../../pipeline/src/config.ts").loadCampaignConfig;

type EnvVar = { key: string; value: string };
type Service = {
  id: string;
  name: string;
  repo?: string;
  branch?: string;
  dashboardUrl?: string;
  suspended?: string;
  serviceDetails?: { schedule?: string; plan?: string; region?: string; lastSuccessfulRunAt?: string };
};
type Deploy = { id: string; status: string; commit?: { id?: string; message?: string } };

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function credential(name: string): Promise<string> {
  const loaded = await loadCredential(process.cwd(), name);
  if (loaded.presence !== "present" || /^<YOUR_[A-Z0-9_]+>$/.test(loaded.value.trim())) {
    throw new Error(`${name} is not saved in .env`);
  }
  return loaded.value.trim();
}

let apiKey: string | null = null;

async function render<T>(method: string, path: string, body?: unknown): Promise<T> {
  apiKey ??= await credential("RENDER_API_KEY");
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      accept: "application/json",
      authorization: `Bearer ${apiKey}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) {
    // Render's error bodies carry a message, never the values we sent.
    let message = text.slice(0, 500);
    try { message = String((JSON.parse(text) as { message?: unknown }).message ?? message); } catch { /* plain text */ }
    if (response.status === 401) message = "Render refused RENDER_API_KEY. Create a new API key in Render and save it in .env";
    // Render says "unfetchable" when its GitHub app cannot see the private repository.
    if (/unfetchable/i.test(message)) message = "Render cannot read this GitHub repository. In Render, open Account settings, "
      + "Git Deployment Credentials, GitHub, Options, Configure on GitHub. Give the Render app access to this repository, then run deploy again";
    throw new Error(`Render ${method} ${path.split("?")[0]} failed (${response.status}): ${message}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

function gitRepository(): string {
  const result = spawnSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" });
  const remote = result.status === 0 ? result.stdout.trim().replace(/\/$/, "").replace(/\.git$/, "") : "";
  const match = /github\.com(?::|\/)([^/\s]+\/[^/\s]+)$/.exec(remote);
  if (!match) throw new Error("The Git origin must be a GitHub repository. Render builds the job from it.");
  return `https://github.com/${match[1]}`;
}

async function ownerId(): Promise<string> {
  const owners = await render<Array<{ owner: { id: string; name: string } }>>("GET", "/owners?limit=20");
  const wanted = option("--workspace");
  const matches = wanted
    ? owners.filter(({ owner }) => owner.id === wanted || owner.name === wanted)
    : owners;
  if (matches.length === 1) return matches[0]!.owner.id;
  if (matches.length === 0) throw new Error(`No Render workspace matches ${wanted ?? "this API key"}.`);
  throw new Error(`This API key sees several Render workspaces: ${
    owners.map(({ owner }) => `${owner.name} (${owner.id})`).join(", ")}. Pass --workspace <name or id>.`);
}

async function findService(owner: string): Promise<Service | null> {
  const listed = await render<Array<{ service: Service }>>(
    "GET",
    `/services?ownerId=${owner}&name=${SERVICE_NAME}&type=cron_job&limit=20`,
  );
  const exact = listed.map(({ service }) => service).filter((service) => service.name === SERVICE_NAME);
  if (exact.length > 1) throw new Error(`Render has ${exact.length} cron jobs named ${SERVICE_NAME}. Delete the extra one first.`);
  return exact[0] ?? null;
}

async function requireService(): Promise<Service> {
  const service = await findService(await ownerId());
  if (!service) throw new Error(`Render has no ${SERVICE_NAME} cron job yet. Run: npm run render -- deploy --campaign <slug>`);
  return service;
}

async function envVars(serviceId: string): Promise<EnvVar[]> {
  const listed = await render<Array<{ envVar: EnvVar }>>("GET", `/services/${serviceId}/env-vars?limit=100`);
  return listed.map(({ envVar }) => envVar);
}

async function waitForDeploy(serviceId: string, deployId: string): Promise<Deploy> {
  const deadline = Date.now() + 20 * 60_000;
  let last = "";
  for (;;) {
    const deploy = await render<Deploy>("GET", `/services/${serviceId}/deploys/${deployId}`);
    if (deploy.status !== last) {
      process.stdout.write(`Deploy ${deploy.status.replaceAll("_", " ")}\n`);
      last = deploy.status;
    }
    if (!["created", "queued", "build_in_progress", "update_in_progress", "pre_deploy_in_progress"].includes(deploy.status)) {
      return deploy;
    }
    if (Date.now() > deadline) throw new Error("The Render deploy did not finish within 20 minutes. Check it with: npm run render -- status");
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
}

/** The newest deploy Render lists for the service, if any. */
async function latestDeploy(serviceId: string): Promise<Deploy | null> {
  const listed = await render<Array<{ deploy: Deploy }>>("GET", `/services/${serviceId}/deploys?limit=1`);
  return listed?.[0]?.deploy ?? null;
}

async function deployAndWait(serviceId: string): Promise<void> {
  // Render answers a deploy request with an empty body when it queues it behind one already
  // running, so fall back to the newest listed deploy rather than reading an id from nothing.
  const requested = await render<Deploy | null>("POST", `/services/${serviceId}/deploys`, {});
  const deploy = requested ?? await latestDeploy(serviceId);
  if (!deploy) throw new Error("Render accepted the deploy request but lists no deploy. Check it with: npm run render -- status");
  const finished = await waitForDeploy(serviceId, deploy.id);
  if (finished.status !== "live") {
    throw new Error(`The Render deploy ended as ${finished.status}. Read the build log in the Render dashboard.`);
  }
}

function describe(service: Service, variables: EnvVar[]): string {
  const value = (key: string) => variables.find((variable) => variable.key === key)?.value;
  const details = service.serviceDetails ?? {};
  const secrets = ["APIFY_API_TOKEN", "CONVEX_DEPLOY_KEY", "CONVEX_URL", "PIPELINE_SERVICE_TOKEN", "INSTANTLY_API_KEY"];
  return [
    `Render cron job: ${service.name}`,
    `Dashboard: ${service.dashboardUrl ?? "n/a"}`,
    `Repository: ${service.repo ?? "n/a"} (${service.branch ?? "default branch"})`,
    `Schedule: ${details.schedule ?? "n/a"} (UTC)  Plan: ${details.plan ?? "n/a"}  Region: ${details.region ?? "n/a"}`,
    `Suspended: ${service.suspended ?? "n/a"}  Last successful run: ${details.lastSuccessfulRunAt ?? "none yet"}`,
    `Campaign: ${value("TECHIFY_CAMPAIGN_SLUG") ?? "not set"}  Environment: ${value("PIPELINE_ENVIRONMENT") ?? "not set"}`,
    `Background search: ${value(SWITCHES.schedule) === "true" ? "on" : "off"}  Lead upload: ${value(SWITCHES.upload) === "true" ? "on" : "off"}`,
    `Keys saved (values not shown): ${secrets.filter((key) => value(key)).join(", ") || "none"}`,
  ].join("\n");
}

async function deploy(): Promise<void> {
  const campaignSlug = option("--campaign");
  if (!campaignSlug) throw new Error("Pass --campaign <slug>.");
  const { loadCampaignConfig } = await import(PIPELINE_CONFIG_BUILD) as { loadCampaignConfig: LoadCampaignConfig };
  const config = await loadCampaignConfig(campaignSlug);
  const values: Record<string, string> = buildBackgroundVariableValues({
    campaignSlug,
    environment: config.environment,
    apifyToken: await credential("APIFY_API_TOKEN"),
    convexDeployKey: await credential("CONVEX_DEPLOY_KEY"),
    convexUrl: await credential("CONVEX_URL"),
    pipelineServiceToken: await credential("PIPELINE_SERVICE_TOKEN"),
  });
  if (process.argv.includes("--include-instantly")) values.INSTANTLY_API_KEY = await credential("INSTANTLY_API_KEY");

  const owner = await ownerId();
  const existing = await findService(owner);
  if (!existing) {
    const created = await render<{ service: Service; deployId?: string }>("POST", "/services", {
      type: "cron_job",
      name: SERVICE_NAME,
      ownerId: owner,
      repo: gitRepository(),
      branch: option("--branch") ?? "main",
      autoDeployTrigger: "commit",
      envVars: Object.entries(values).map(([key, value]) => ({ key, value })),
      serviceDetails: {
        schedule: SCHEDULE,
        runtime: "docker",
        region: option("--region") ?? "oregon",
        envSpecificDetails: { dockerfilePath: "./Dockerfile", dockerContext: "." },
      },
    });
    process.stdout.write(`Created the ${SERVICE_NAME} cron job on Render.\n`);
    if (created.deployId) {
      const finished = await waitForDeploy(created.service.id, created.deployId);
      if (finished.status !== "live") throw new Error(`The first Render deploy ended as ${finished.status}. Read the build log in the Render dashboard.`);
    } else {
      // Creating a service starts its first build by itself; wait for that one instead of
      // queueing a duplicate behind it.
      const first = await latestDeploy(created.service.id);
      if (first) {
        const finished = await waitForDeploy(created.service.id, first.id);
        if (finished.status !== "live") throw new Error(`The first Render deploy ended as ${finished.status}. Read the build log in the Render dashboard.`);
      } else {
        await deployAndWait(created.service.id);
      }
    }
    process.stdout.write(`${describe(created.service, await envVars(created.service.id))}\n`);
    return;
  }

  // Refresh keys and campaign, but keep both switches as they are, so rotating a key never
  // silently stops or starts background work.
  const current = await envVars(existing.id);
  for (const key of Object.values(SWITCHES)) {
    const kept = current.find((variable) => variable.key === key);
    if (kept) values[key] = kept.value;
  }
  const merged = new Map(current.map((variable) => [variable.key, variable.value]));
  for (const [key, value] of Object.entries(values)) merged.set(key, value);
  await render("PUT", `/services/${existing.id}/env-vars`, [...merged].map(([key, value]) => ({ key, value })));
  process.stdout.write(`Updated the ${SERVICE_NAME} keys on Render. Values were not printed.\n`);
  await deployAndWait(existing.id);
  process.stdout.write(`${describe(existing, await envVars(existing.id))}\n`);
}

async function switchVariable(): Promise<void> {
  const which = process.argv[3] as keyof typeof SWITCHES | undefined;
  const state = process.argv[4];
  if (!which || !(which in SWITCHES) || (state !== "on" && state !== "off")) {
    throw new Error("Use: npm run render -- switch schedule|upload on|off");
  }
  const service = await requireService();
  await render("PUT", `/services/${service.id}/env-vars/${SWITCHES[which]}`, { value: state === "on" ? "true" : "false" });
  process.stdout.write(`${which === "schedule" ? "Background search" : "Lead upload"} switched ${state}. Redeploying so it takes effect.\n`);
  await deployAndWait(service.id);
  process.stdout.write(`${describe(service, await envVars(service.id))}\n`);
}

async function runNow(): Promise<void> {
  const service = await requireService();
  // Render cancels a run that is still going when a manual run starts. Convex records each
  // paid request before it starts, so the next firing collects that work instead of paying again.
  const run = await render<{ id: string; status: string }>("POST", `/cron-jobs/${service.id}/runs`);
  process.stdout.write(`Started one run now (${run.status}). Read the result with: npm run render -- logs\n`);
}

async function logs(): Promise<void> {
  const service = await requireService();
  const limit = Number(option("--limit") ?? 50);
  const owner = await ownerId();
  const result = await render<{ logs: Array<{ timestamp: string; message: string }> }>(
    "GET",
    // Only the firings' own output; build lines would bury each firing's result line.
    `/logs?ownerId=${owner}&resource=${service.id}&type=app&direction=backward&limit=${Math.min(Math.max(limit, 1), 100)}`,
  );
  for (const entry of [...result.logs].sort((a, b) => a.timestamp.localeCompare(b.timestamp))) process.stdout.write(`${entry.timestamp}  ${entry.message}\n`);
  if (result.logs.length === 0) process.stdout.write("No log lines yet.\n");
}

async function main(): Promise<void> {
  const operation = process.argv[2];
  if (operation === "check") {
    const owner = await ownerId();
    const service = await findService(owner);
    process.stdout.write(`Render accepted RENDER_API_KEY (workspace ${owner}). ${
      service ? `The ${SERVICE_NAME} cron job exists.` : `No ${SERVICE_NAME} cron job yet.`}\n`);
  } else if (operation === "status") {
    const service = await requireService();
    process.stdout.write(`${describe(service, await envVars(service.id))}\n`);
    const [latest] = await render<Array<{ deploy: Deploy }>>("GET", `/services/${service.id}/deploys?limit=1`);
    process.stdout.write(`Latest deploy: ${latest?.deploy.status ?? "none"}${
      latest?.deploy.commit?.id ? ` (commit ${latest.deploy.commit.id.slice(0, 7)})` : ""}\n`);
  } else if (operation === "deploy") {
    await deploy();
  } else if (operation === "switch") {
    await switchVariable();
  } else if (operation === "run") {
    await runNow();
  } else if (operation === "logs") {
    await logs();
  } else {
    throw new Error("Use one of: check, status, deploy, switch, run, logs.");
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
