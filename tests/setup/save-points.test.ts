import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  SAVE_CHECKPOINTS,
  saveCheckpoint,
  saveCheckpointInstructions,
} from "../../scripts/setup/save-points.ts";
import { CREDENTIAL_DEFINITIONS } from "../../scripts/setup/credentials.ts";

/**
 * Where the client is told to save their work, and what that instruction may never contain.
 *
 * The property that matters is not that the paths are right in the abstract; it is that the
 * repository would actually refuse to commit a secret if one were ever listed here. So the
 * test asks git, rather than reading the list and agreeing with itself.
 */

// Ask Git inside an isolated repository. A sanitized export can itself live under an ignored
// parent directory during QA; consulting that parent would make every safe client file appear
// ignored and would not represent the repository the client receives.
const ignoreRepository = mkdtempSync(resolve(tmpdir(), "techify-ignore-test-"));
execFileSync("git", ["init", "--quiet"], { cwd: ignoreRepository });
copyFileSync(resolve(process.cwd(), ".gitignore"), resolve(ignoreRepository, ".gitignore"));
afterAll(() => rmSync(ignoreRepository, { recursive: true, force: true }));

/** Whether the exported repository ignores a path, asked of git rather than assumed. */
function ignoredByGit(path: string): boolean {
  try {
    execFileSync("git", ["check-ignore", "--quiet", path], { cwd: ignoreRepository });
    return true;
  } catch {
    return false;
  }
}

const concrete = (path: string) => path.replace("<slug>", "example-campaign");

describe("where the client saves their work", () => {
  it("names few enough checkpoints that the client will still be reading", () => {
    // A commit after every action trains people to ignore the instruction.
    expect(SAVE_CHECKPOINTS.length).toBeLessThanOrEqual(4);
    expect(SAVE_CHECKPOINTS.length).toBeGreaterThanOrEqual(3);
  });

  it("covers the three moments work would otherwise be lost or missing", () => {
    expect(SAVE_CHECKPOINTS.map((entry) => entry.id)).toEqual([
      "setup_approved",
      "copy_approved",
      "before_background_sourcing",
    ]);
  });

  it("gives every checkpoint a plain reason and a short commit message", () => {
    for (const checkpoint of SAVE_CHECKPOINTS) {
      expect(checkpoint.reason.length, checkpoint.id).toBeGreaterThan(40);
      expect(checkpoint.message.length, checkpoint.id).toBeLessThanOrEqual(60);
      // The message describes the client's work, not a file or a phase.
      expect(checkpoint.message, checkpoint.id).not.toMatch(/\.json|\.md|phase|config|commit/i);
      expect(checkpoint.paths.length, checkpoint.id).toBeGreaterThan(0);
    }
  });

  it("never asks the client to commit anything the repository ignores", () => {
    for (const checkpoint of SAVE_CHECKPOINTS) {
      for (const path of checkpoint.paths) {
        expect(ignoredByGit(concrete(path)), `${checkpoint.id}: ${path}`).toBe(false);
      }
    }
  });

  it("names no secret, credential or local setup path anywhere", () => {
    const listed = SAVE_CHECKPOINTS.flatMap((entry) => entry.paths).join(" ");
    expect(listed).not.toMatch(/\.env|\.techify|credentials|\.key|\.pem|secret|token/i);

    // And the repository genuinely refuses those, so a future edit cannot slip one in.
    for (const secret of [".env", ".env.local", ".techify/setup-state.json", "credentials.json"]) {
      expect(ignoredByGit(secret), secret).toBe(true);
    }
  });

  it("never asks the client to commit raw lead exports", () => {
    // Lead CSVs and provider responses carry personal data and stay out of the repository.
    for (const raw of [
      "scripts/campaigns/example-campaign/leads/apify-source-raw.json",
      "scripts/campaigns/example-campaign/leads/email-verified-candidates.csv",
      "scripts/campaigns/example-campaign/leads/harvest-raw.json",
    ]) expect(ignoredByGit(raw), raw).toBe(true);
  });

  it("covers what the background runner needs before it is switched on", () => {
    const before = saveCheckpoint("before_background_sourcing");
    expect(before).toBeDefined();
    const paths = (before?.paths ?? []).join(" ");
    // The runner reads a copy of the repository: the campaign contract, and the approved
    // search limits with their approval, all have to be in it.
    expect(paths).toContain("campaign.config.json");
    expect(paths).toContain("leads/");
    expect(before?.reason).toMatch(/refuses|cannot/i);
  });

  it("offers an agent-owned commit and push with approval", () => {
    const lines = saveCheckpointInstructions(SAVE_CHECKPOINTS[0]!).join("\n");
    expect(lines).toContain("I can commit and push");
    expect(lines).toContain("show the safe file summary");
    expect(lines).toContain(SAVE_CHECKPOINTS[0]!.message);
    expect(lines).toContain("Nothing is committed or pushed until you approve");
    expect(lines).not.toContain("GitHub Desktop");
    // Nothing here is a command the client types into a terminal.
    expect(lines).not.toMatch(/git commit|git push|npm run/);
  });
});

describe("the client credential prompt", () => {
  it("no longer asks for anything Convex", () => {
    const providers = CREDENTIAL_DEFINITIONS.map((entry) => entry.provider);
    expect(providers).not.toContain("convex");
    expect(providers).toEqual(["instantly", "apify", "inbox_insiders"]);
  });

  it("asks for no value the guided database step creates", () => {
    const listed = CREDENTIAL_DEFINITIONS.map((entry) => entry.environmentVariable);
    for (const owned of ["CONVEX_DEPLOY_KEY", "CONVEX_URL", "PIPELINE_SERVICE_TOKEN"]) {
      expect(listed, owned).not.toContain(owned);
    }
  });

  it("mentions Convex nowhere in what the client is shown", () => {
    const shown = CREDENTIAL_DEFINITIONS
      .flatMap((entry) => [entry.label, entry.explanation, ...entry.instructions])
      .join(" ");
    expect(shown).not.toMatch(/convex/i);
  });
});

describe("which environment a campaign runs in", () => {
  /**
   * Three settings have to agree for a real client: the campaign's environment, Railway's
   * `PIPELINE_ENVIRONMENT`, and the Convex deployment they are connected to. These tests pin
   * the defaults and guidance that get a new client there, and pin the internal QA campaign
   * to development so the two can never be confused.
   */
  const read = async (path: string) =>
    await import("node:fs/promises").then((fs) => fs.readFile(path, "utf8"));

  it("defaults a new client to production", async () => {
    const example = await read(".env.example");
    expect(example).toMatch(/^PIPELINE_ENVIRONMENT=production$/m);
    expect(example).not.toMatch(/^PIPELINE_ENVIRONMENT=development$/m);
  });

  it("tells the assistant to record production for a real user campaign", async () => {
    const guide = await read("AGENTS.md");
    expect(guide).toMatch(/real user campaign records `environment: "production"`/);
    // And never to edit an existing campaign's environment, which is woven into identity.
    expect(guide).toMatch(/Never change the environment of a campaign that already exists/);
  });

  it("tells Railway the same thing", async () => {
    const railway = await read("RAILWAY.md");
    expect(railway).toMatch(/`PIPELINE_ENVIRONMENT`: `production` for a real client campaign/);
    expect(railway).toMatch(/Internal QA uses `development`/);
  });

  it("keeps the synthetic test fixture on development", async () => {
    const fixture = JSON.parse(
      await read("tests/fixtures/campaigns/example-campaign/campaign.config.json"));
    expect(fixture.environment).toBe("development");
  });
});
