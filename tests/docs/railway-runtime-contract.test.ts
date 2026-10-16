import { readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

import { environmentMatchesDeployment } from "../../pipeline/src/config";
import { SCHEDULED_ENTRY, scheduledRuntimeVariables } from "../helpers/scheduled-environment";

/**
 * What a Railway deployment actually needs, derived from the runtime rather than from prose.
 *
 * The client instructions for Railway were previously checked against `RAILWAY.md` and
 * `.env.example`, which is documentation agreeing with documentation. It agreed while all
 * three were wrong: the scheduled runtime reads `CONVEX_DEPLOY_KEY` to confirm the campaign's
 * environment matches the deployment it is pointed at, nothing said so, and a client who
 * followed the guide exactly would have had every firing refuse.
 *
 * So the required set is recovered by walking the module graph from the scheduled entry point
 * and reading what that code actually asks the environment for. The documents are then held to
 * it. A new variable on that path fails this test until the client is told about it.
 */

const REPOSITORY_ROOT = process.cwd();

const SOP = resolve(REPOSITORY_ROOT, "docs/client-setup.md");
const RAILWAY = resolve(REPOSITORY_ROOT, "RAILWAY.md");
const ENV_EXAMPLE = resolve(REPOSITORY_ROOT, ".env.example");

/**
 * The variables the agent-owned Railway guide tells the assistant to create, read back out of
 * the operator documentation rather than restated here. The client SOP deliberately keeps these
 * implementation names out of the normal journey.
 */
async function documentedRailwayVariables(): Promise<Map<string, string>> {
  const railway = await readFile(RAILWAY, "utf8");
  const section = railway.slice(
    railway.indexOf("Required runtime variables:"),
    railway.indexOf("Provider credentials are added"),
  );
  const rows = [...section.matchAll(/^- `([A-Z][A-Z0-9_]*)`: (.+)$/gm)];
  return new Map(rows.map((row) => [row[1]!, row[2]!]));
}

describe("the Railway variables a client is told to set come from the runtime", () => {
  it("redeploys after variables without reapplying destructive IaC", async () => {
    const [agents, railway] = await Promise.all([
      readFile(resolve(REPOSITORY_ROOT, "AGENTS.md"), "utf8"),
      readFile(RAILWAY, "utf8"),
    ]);
    expect(agents).toContain("Do not reapply the IaC plan then");
    expect(railway).toContain("Do not run `railway config apply` again after adding variables");
    expect(railway).toContain("redeploy the existing GitHub-backed service");
  });

  it("derives the required set from the scheduled entry point's own code", async () => {
    // Pinned so that adding or removing a variable on this path is a deliberate, reviewed act
    // rather than something that quietly changes what a client has to configure.
    expect(await scheduledRuntimeVariables()).toEqual([
      "APIFY_API_TOKEN",
      "CONVEX_DEPLOY_KEY",
      "CONVEX_URL",
      "INSTANTLY_API_KEY",
      "PIPELINE_ENVIRONMENT",
      "PIPELINE_SCHEDULE_ENABLED",
      "PIPELINE_SERVICE_TOKEN",
      "PIPELINE_UPLOAD_ENABLED",
      "TECHIFY_CAMPAIGN_SLUG",
    ]);
  });

  it("lists every one of them in the agent-owned Railway instructions", async () => {
    const documented = await documentedRailwayVariables();
    const missing = (await scheduledRuntimeVariables()).filter((name) => !documented.has(name));
    expect(missing, "the scheduled runtime reads these but RAILWAY.md never tells the agent to set them").toEqual([]);
  });

  it("includes CONVEX_DEPLOY_KEY, whose absence blocks every production firing", async () => {
    const documented = await documentedRailwayVariables();
    expect(documented.has("CONVEX_DEPLOY_KEY")).toBe(true);
    for (const [path, label] of [[RAILWAY, "RAILWAY.md"], [ENV_EXAMPLE, ".env.example"]] as const) {
      expect(await readFile(path, "utf8"), label).toContain("CONVEX_DEPLOY_KEY");
    }
  });

  it("tells the agent to set nothing the runtime does not read", async () => {
    const runtime = new Set(await scheduledRuntimeVariables());
    const extra = [...(await documentedRailwayVariables()).keys()].filter((name) => !runtime.has(name));
    expect(extra, "RAILWAY.md asks for variables the scheduled runtime never reads").toEqual([]);
  });

  it("documents the same required set in RAILWAY.md", async () => {
    const railway = await readFile(RAILWAY, "utf8");
    const section = railway.slice(
      railway.indexOf("Required runtime variables:"),
      railway.indexOf("Provider credentials are added"),
    );
    const listed = new Set([...section.matchAll(/^- `([A-Z][A-Z0-9_]*)`/gm)].map((match) => match[1]!));
    expect([...listed].sort()).toEqual(await scheduledRuntimeVariables());
  });
});

describe("the deployment gate the deploy key feeds is real", () => {
  /** The exact environment the SOP's table produces for a real client campaign. */
  const productionDeployKey = "prod:techify-example-123|abcdef0123456789";

  it("refuses a production campaign when the deploy key is absent", async () => {
    expect(environmentMatchesDeployment("production", undefined)).toEqual({
      ok: false, reason: "convex_deploy_key_unreadable",
    });
    expect(environmentMatchesDeployment("production", "")).toEqual({
      ok: false, reason: "convex_deploy_key_unreadable",
    });
  });

  it("accepts a production campaign once the documented key is present", async () => {
    expect(environmentMatchesDeployment("production", productionDeployKey)).toEqual({ ok: true });
  });

  it("still refuses a production campaign pointed at a development deployment", async () => {
    expect(environmentMatchesDeployment("production", "dev:techify-example-123|abcdef0123456789")).toEqual({
      ok: false, reason: "campaign_production_on_development_database",
    });
  });
});

describe("the scheduled service reaches only separately approved paused lead uploads", () => {
  it("reads the Instantly key only in the guarded upload path", async () => {
    expect(await scheduledRuntimeVariables()).toContain("INSTANTLY_API_KEY");
    expect(await scheduledRuntimeVariables()).not.toContain("INBOX_INSIDERS_API_KEY");
  });

  it("documents the Instantly key as conditional and never asks for Inbox Insiders", async () => {
    const documented = await documentedRailwayVariables();
    expect(documented.get("INSTANTLY_API_KEY")).toContain("conditional");
    expect(documented.has("INBOX_INSIDERS_API_KEY")).toBe(false);
    const railway = await readFile(RAILWAY, "utf8");
    const required = railway.slice(
      railway.indexOf("Required runtime variables:"),
      railway.indexOf("Provider credentials are added"),
    );
    expect(required).toContain("- `INSTANTLY_API_KEY`");
    expect(required).not.toContain("- `INBOX_INSIDERS_API_KEY`");
  });

  it("keeps the Instantly key in the local credential validator", async () => {
    // It is still a real requirement of the build; it is simply not this deployment's.
    const credentials = await readFile(resolve(REPOSITORY_ROOT, "scripts/setup/credentials.ts"), "utf8");
    expect(credentials).toContain("INSTANTLY_API_KEY");
  });
});

describe("scheduled sourcing is connected switched off", () => {
  it("is documented as false everywhere a client or operator reads it", async () => {
    const [sop, railway, example] = await Promise.all([
      readFile(SOP, "utf8"), readFile(RAILWAY, "utf8"), readFile(ENV_EXAMPLE, "utf8"),
    ]);
    const documented = await documentedRailwayVariables();
    expect(documented.get("PIPELINE_SCHEDULE_ENABLED")).toMatch(/`false`/);
    expect(example).toContain("PIPELINE_SCHEDULE_ENABLED=false");
    expect(railway).toContain("Keep `PIPELINE_SCHEDULE_ENABLED=false`");
    // Enabling it is its own approval, after the connection is made.
    const railwayStart = sop.search(/^## Step \d+\. Review the Railway deployment plan$/m);
    const railwaySection = railwayStart < 0 ? "" : sop.slice(railwayStart, sop.indexOf("# PART 5", railwayStart));
    expect(railwaySection).toContain("background sourcing switched off");
    expect(railwaySection).toContain("Do not enable the sourcing switch");
  });

  it("names the module that enforces it, so the default cannot drift unnoticed", async () => {
    const command = await readFile(resolve(REPOSITORY_ROOT, "pipeline/src/scheduled-command.ts"), "utf8");
    // Anything other than a deliberate "true" is inert, which is what makes `false` safe advice.
    expect(command).toContain('environment.PIPELINE_SCHEDULE_ENABLED === "true"');
  });

  it("reaches the scheduled runtime from the image's own start command", async () => {
    const [dockerfile, packageJson] = await Promise.all([
      readFile(resolve(REPOSITORY_ROOT, "Dockerfile"), "utf8"),
      readFile(resolve(REPOSITORY_ROOT, "package.json"), "utf8"),
    ]);
    // Railway runs the Dockerfile's CMD when no start command is entered in the dashboard, and
    // the client guide enters none, so this line is what actually starts each firing.
    const cmd = /^CMD \[(.+)\]$/m.exec(dockerfile)?.[1];
    expect(cmd, "the Dockerfile declares a CMD").toBeDefined();
    const start = (JSON.parse(`[${cmd}]`) as string[]).join(" ");
    expect(start).toBe("npm run pipeline:scheduled");
    const script = JSON.parse(packageJson).scripts["pipeline:scheduled"] as string;
    expect(script).toContain("scheduled-cli");
    // The graph this file derives from is the one Railway actually starts.
    // Compared with forward slashes on every platform: `relative` answers in the host's own
    // separator, and on Windows that is a backslash.
    expect(relative(REPOSITORY_ROOT, SCHEDULED_ENTRY).split(sep).join("/")).toBe("pipeline/src/scheduled-cli.ts");
  });
});
