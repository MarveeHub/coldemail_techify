import { access, readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { executeScheduledPipeline } from "../../pipeline/src/scheduled-command";
import type { ScheduledSourcingOutcome } from "../../pipeline/src/scheduled-sourcing";
import { scheduledRuntimeVariables } from "../helpers/scheduled-environment";

/**
 * The Railway execution itself: what one firing decides before it does any work, and what
 * the image it runs in has to contain.
 *
 * Scheduled execution has to be enabled deliberately, and the campaign has to be named
 * deliberately. Nothing about which client is being worked on is baked into the image.
 */

const quiet: ScheduledSourcingOutcome = { status: "complete", detail: "sourcing_batch_complete" };

describe("Railway one-shot scheduled runtime", () => {
  it("is inert by default and starts no sourcing iteration at all", async () => {
    const stdout: string[] = [];
    let iterations = 0;
    const exitCode = await executeScheduledPipeline({}, {
      runIteration: async () => { iterations += 1; return { outcome: quiet, exitCode: 0 }; },
      stdout: (line) => stdout.push(line),
    });

    expect(exitCode).toBe(0);
    expect(iterations).toBe(0);
    expect(JSON.parse(stdout[0]!)).toEqual({
      status: "disabled", detail: "pipeline_schedule_disabled", providerCalls: 0,
    });
  });

  it("stays inert for any value other than a deliberate true", async () => {
    for (const value of ["false", "TRUE", "1", "yes", ""]) {
      let iterations = 0;
      await executeScheduledPipeline({
        PIPELINE_SCHEDULE_ENABLED: value, TECHIFY_CAMPAIGN_SLUG: "synthetic-campaign",
      }, {
        runIteration: async () => { iterations += 1; return { outcome: quiet, exitCode: 0 }; },
        stdout: () => undefined,
      });
      expect(iterations).toBe(0);
    }
  });

  it("passes the configured campaign slug through, and hard-codes none", async () => {
    const calls: Array<{ campaign: string; environment: Record<string, string | undefined> }> = [];
    const environment = {
      PIPELINE_SCHEDULE_ENABLED: "true",
      TECHIFY_CAMPAIGN_SLUG: "synthetic-campaign",
      PIPELINE_ENVIRONMENT: "development",
    };
    const exitCode = await executeScheduledPipeline(environment, {
      runIteration: async (campaign, receivedEnvironment) => {
        calls.push({ campaign, environment: receivedEnvironment });
        return { outcome: quiet, exitCode: 0 };
      },
      stdout: () => undefined,
    });

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ campaign: "synthetic-campaign", environment }]);
  });

  it("starts no iteration when an enabled schedule has no safe campaign slug", async () => {
    for (const slug of [undefined, "", "../unsafe", "Acme_Campaign", "/etc/passwd"]) {
      const stderr: string[] = [];
      let iterations = 0;
      const exitCode = await executeScheduledPipeline({
        PIPELINE_SCHEDULE_ENABLED: "true",
        ...(slug === undefined ? {} : { TECHIFY_CAMPAIGN_SLUG: slug }),
      }, {
        runIteration: async () => { iterations += 1; return { outcome: quiet, exitCode: 0 }; },
        stderr: (line) => stderr.push(line),
      });

      expect(exitCode).toBe(1);
      expect(iterations).toBe(0);
      expect(JSON.parse(stderr[0]!)).toEqual({
        status: "failed", detail: "campaign_slug_missing_or_invalid", providerCalls: 0,
      });
    }
  });

  it("returns the iteration's exit code and reports a failure on the error stream", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await executeScheduledPipeline({
      PIPELINE_SCHEDULE_ENABLED: "true", TECHIFY_CAMPAIGN_SLUG: "synthetic-campaign",
    }, {
      runIteration: async () => ({
        outcome: { status: "blocked", detail: "sourcing_not_approved" }, exitCode: 1,
      }),
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });

    expect(exitCode).toBe(1);
    expect(stdout).toEqual([]);
    expect(JSON.parse(stderr[0]!)).toEqual({ status: "blocked", detail: "sourcing_not_approved" });
  });

  it("uses a short-lived one-shot command and requires no web server", async () => {
    const [dockerfile, packageJson, runtime] = await Promise.all([
      readFile("Dockerfile", "utf8"),
      readFile("package.json", "utf8"),
      readFile("pipeline/src/scheduled-cli.ts", "utf8"),
    ]);
    const scripts = JSON.parse(packageJson).scripts as Record<string, string>;

    expect(dockerfile).toContain('CMD ["npm", "run", "pipeline:scheduled"]');
    expect(scripts["pipeline:scheduled"]).toBe("node dist/pipeline/scheduled-cli.js");
    expect(runtime).not.toMatch(/listen\s*\(|createServer|PORT/);
  });
});

/**
 * The product's executable surface.
 *
 * A command that looks like it runs the pipeline but quietly does nothing is worse than no
 * command at all: it invites someone to believe work happened. `npm run pipeline` was
 * exactly that — its default mode opened a Convex run, closed it, and reported zero
 * provider calls, while its undocumented `--proof-one-lead` flag was the one local command
 * in the repository that could upload a lead to Instantly. Both are gone, and these tests
 * exist so neither comes back by accident.
 */
describe("no product command routes to a no-op skeleton", () => {
  const sourceFiles = async (): Promise<string[]> => {
    const listed = async (directory: string): Promise<string[]> =>
      (await readdir(directory, { recursive: true }))
        .filter((entry) => entry.endsWith(".ts"))
        .map((entry) => `${directory}/${entry}`);
    return [...(await listed("pipeline/src")), ...(await listed("tests/pipeline"))];
  };

  it("has removed the skeleton and the command that fronted it", async () => {
    for (const removed of [
      "pipeline/src/pipeline.ts", "pipeline/src/command.ts", "pipeline/src/cli.ts",
      "tests/pipeline/pipeline.test.ts", "tests/pipeline/command.test.ts",
    ]) await expect(access(resolve(process.cwd(), removed))).rejects.toThrow();
  });

  it("mentions the skeleton nowhere in the pipeline or its tests", async () => {
    for (const file of await sourceFiles()) {
      const source = await readFile(file, "utf8");
      // This file names them only to forbid them, so it is the one exception.
      if (file.endsWith("scheduled-runtime.test.ts")) continue;
      expect(source, file).not.toMatch(/runPipelineSkeleton|executePipelineCommand/);
    }
  });

  it("offers no npm script that would run the removed command", async () => {
    const scripts = JSON.parse(await readFile("package.json", "utf8")).scripts as Record<string, string>;

    expect(scripts["pipeline"]).toBeUndefined();
    for (const command of Object.values(scripts)) {
      expect(command).not.toMatch(/dist\/pipeline\/cli\.js/);
    }
  });

  it("points every command it does offer at a file that exists", async () => {
    const scripts = JSON.parse(await readFile("package.json", "utf8")).scripts as Record<string, string>;

    for (const [name, command] of Object.entries(scripts)) {
      for (const match of command.matchAll(/(?:^|\s)((?:scripts|dist)\/\S+\.(?:ts|js|mjs))(?=\s|$)/g)) {
        // A built entry point is checked against the source it is compiled from, since the
        // build output does not exist until `build:pipeline` has run.
        const target = (match[1] as string).replace(/^dist\/pipeline\/(.+)\.js$/, "pipeline/src/$1.ts");
        await expect(access(resolve(process.cwd(), target)), `${name} -> ${target}`).resolves.toBeUndefined();
      }
    }
  });

  it("leaves exactly one pipeline entry point, and it is the scheduled one", async () => {
    const entryPoints = (await readdir("pipeline/src"))
      .filter((name) => name.endsWith("-cli.ts") || name === "cli.ts");

    expect(entryPoints).toEqual(["prepare-paused-campaign-cli.ts", "scheduled-cli.ts"]);
  });
});

/**
 * The image has to contain both runtimes the sourcing run uses.
 *
 * The data steps are reviewed Python contracts that the runtime shells out to, so a Node-only
 * image would pass every test on a developer's laptop and then fail in the container at the
 * first normalization — after the source Actor had already been paid for.
 */
describe("the deployed image supports the runtimes sourcing actually uses", () => {
  it("installs Python alongside Node and proves both at build time", async () => {
    const dockerfile = await readFile("Dockerfile", "utf8");

    expect(dockerfile).toMatch(/^FROM node:/m);
    expect(dockerfile).toMatch(/apt-get install[^\n]*python3/);
    expect(dockerfile).toMatch(/python3 --version/);
    expect(dockerfile).toMatch(/node --version/);
  });

  it("ships every Python processor the sourcing run shells out to", async () => {
    const processors = await readFile("pipeline/src/bounded-sourcing-processors.ts", "utf8");
    const dockerfile = await readFile("Dockerfile", "utf8");
    const dockerignore = await readFile(".dockerignore", "utf8");
    const ignored = dockerignore.split("\n").map((entry) => entry.trim()).filter(Boolean);

    const scripts = [...processors.matchAll(/"(skills\/[^"]+\.py)"/g)].map((match) => match[1] as string);
    expect(scripts.length).toBeGreaterThanOrEqual(5);

    for (const script of scripts) {
      // Present in the repository, so `COPY . .` can carry it into the image.
      await expect(access(resolve(process.cwd(), script))).resolves.toBeUndefined();
      // Not excluded on the way in.
      expect(ignored.some((entry) => script.startsWith(entry.replace(/\/$/, "")))).toBe(false);
      // Compile-checked at build, so a missing or unparseable processor fails the build
      // rather than a firing that has already spent money.
      const directory = script.slice(0, script.lastIndexOf("/"));
      expect(dockerfile).toContain(directory);
    }
  });

  it("keeps the campaign's own files in the image, since the run reads them", async () => {
    const dockerignore = await readFile(".dockerignore", "utf8");
    const ignored = dockerignore.split("\n").map((entry) => entry.trim()).filter(Boolean);

    expect(ignored).not.toContain("scripts");
    expect(ignored).not.toContain("skills");
    // Credentials never travel in the image; they are supplied as runtime variables.
    expect(ignored).toContain(".env");
    expect(ignored).toContain(".env.*");
  });
});

/**
 * Deploy and runtime behaviour defined by Railway IaC and verified in the dashboard.
 *
 * A schedule, a restart policy and a replica count are all safety-relevant. They used to be
 * committed as `railway.json`, but Railway no longer reads that file for new services (its
 * Config as Code is deprecated, and the new Infrastructure as Code file is only applied by the
 * Railway CLI, never on deploy). A committed file Railway ignores is worse than none: the guide
 * told clients there was nothing to configure, and the hourly job would never have fired.
 *
 * The current Infrastructure as Code SDK can declare these settings. The agent previews the plan,
 * applies it only after explicit approval, and the client verifies the result in the dashboard.
 */
describe("the Railway service settings are declared and documented", () => {
  const cronSchedule = /\*\*Cron Schedule\*\*[^\n]*?`([^`]+)`/;
  const clientSchedule = /\*\*Schedule\*\*[^\n]*?`([^`]+)`/;
  const renderSection = (sop: string) => {
    const start = sop.search(/^## Step \d+\. Approve the background job$/m);
    return start < 0 ? "" : sop.slice(start, sop.indexOf("# PART 5", start));
  };

  it("runs the one-shot command from the image, so no start command is entered", async () => {
    const dockerfile = await readFile("Dockerfile", "utf8");

    expect(dockerfile).toMatch(/^CMD \["npm", "run", "pipeline:scheduled"\]$/m);
    expect(dockerfile).not.toMatch(/TOKEN|API_KEY|SECRET|CONVEX_URL|TECHIFY_CAMPAIGN_SLUG|scripts\/campaigns/);
  });

  it("gives the deployment notes and the client guide the same five-field hourly schedule", async () => {
    const railway = await readFile("RAILWAY.md", "utf8");
    const sop = await readFile("docs/client-setup.md", "utf8");

    const documented = cronSchedule.exec(railway)?.[1];
    expect(documented, "RAILWAY.md names the Cron Schedule to enter").toBeDefined();
    expect(documented!.trim().split(/\s+/)).toHaveLength(5);
    expect(documented).toBe("0 * * * *");
    expect(clientSchedule.exec(renderSection(sop))?.[1], "the Render client is told the same schedule").toBe(documented);
    expect(cronSchedule.exec(renderSection(sop))?.[1], "the Railway client is told the same schedule").toBe(documented);
    expect(await readFile("RENDER.md", "utf8")).toContain(`Schedule \`${documented}\``);
  });

  it("keeps one firing at a time and no blind restart on both hosts", async () => {
    const railway = await readFile("RAILWAY.md", "utf8");
    const render = await readFile("RENDER.md", "utf8");
    const sop = await readFile("docs/client-setup.md", "utf8");

    // A restart would re-enter paid work because a schedule fired, which is exactly the
    // blind retry the bounded runtime exists to prevent. Railway's default is On Failure.
    for (const text of [railway, renderSection(sop)]) {
      expect(text).toMatch(/\*\*Restart Policy\*\*[^\n]*\*\*Never\*\*/);
      expect(text).toMatch(/one replica|Replicas[^\n]*1\b/i);
    }
    // Render cron jobs allow one active run per job and do not retry a finished run.
    expect(render).toContain("Render never runs two firings of the same cron job at once");
  });

  it("declares the safe one-shot settings in Railway IaC", async () => {
    const iac = await readFile(".railway/railway.ts", "utf8");

    expect(iac).toContain('cronSchedule: "0 * * * *"');
    expect(iac).toContain('restartPolicyType: "NEVER"');
    expect(iac).toContain("numReplicas: 1");
    expect(iac).toContain('builder: "DOCKERFILE"');
    expect(iac).not.toMatch(/domains\s*:/);
    expect(iac).not.toMatch(/PIPELINE_SCHEDULE_ENABLED\s*:\s*["']true["']/);
  });

  it("includes Railway IaC in the sanitized client template export", async () => {
    const exporter = await readFile("scripts/export-template.mjs", "utf8");

    expect(exporter).toMatch(/TOP_LEVEL_ALLOWLIST[\s\S]*["']\.railway["']/);
  });

  it("no longer tells anyone that a committed Railway config file applies", async () => {
    const railway = await readFile("RAILWAY.md", "utf8");
    const sop = await readFile("docs/client-setup.md", "utf8");

    // RAILWAY.md may name the file to say it is not used; it may not say Railway reads it.
    expect(railway).not.toMatch(/Railway (reads|applies)[^\n]*`railway\.(json|toml)`/);
    expect(railway).not.toContain("applies automatically on deploy");
    expect(sop).not.toMatch(/railway\.(json|toml)/);
    expect(sop).not.toContain("There is nothing to configure here");
    await expect(readFile("railway.json", "utf8")).rejects.toThrow();
  });
});

describe("the deployment notes describe the real job", () => {
  it("documents environment-only secrets and every external authorization boundary", async () => {
    const notes = await readFile("RAILWAY.md", "utf8");
    expect(notes).toContain("Do not upload the local `.env` file");
    for (const boundary of [
      "provider calls", "spending", "purchases", "lead upload", "tracking",
      "campaign activation", "sending", "automatic paid retries",
    ]) expect(notes).toContain(boundary);
    expect(notes).toContain("does not require one specific source provider");
  });

  it("names every variable the scheduled runtime and the sourcing run read", async () => {
    const notes = await readFile("RAILWAY.md", "utf8");
    // Derived from the entry point's own module graph rather than listed here. A hardcoded
    // list is what let the Convex deploy key go undocumented while this test stayed green.
    for (const variable of await scheduledRuntimeVariables()) expect(notes, variable).toContain(variable);
  });

  it("says that the job sources leads and stops, and never sends", async () => {
    const notes = await readFile("RAILWAY.md", "utf8");
    expect(notes).toMatch(/Python/);
    expect(notes).toMatch(/will not/i);
  });
});
