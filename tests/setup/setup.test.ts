import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isSupportedNodeVersion, runPreflight, SetupPreflightError } from "../../scripts/setup/preflight.ts";
import { runSetupFoundation } from "../../scripts/setup/runner.ts";
import {
  createFreshSetupState,
  inspectSetupState,
  SetupStateError,
  writeSetupState,
  type SetupState,
} from "../../scripts/setup/state.ts";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeStarterRoot(): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), "techify-setup-test-"));
  temporaryRoots.push(root);
  await mkdir(resolve(root, "scripts/setup"), { recursive: true });
  await writeFile(resolve(root, ".env.example"), "EXAMPLE_VALUE=<YOUR_VALUE>\n");
  await writeFile(resolve(root, ".nvmrc"), "24\n");
  await writeFile(resolve(root, "scripts/setup/agent-cli.ts"), "// synthetic setup entry\n");
  await writeFile(resolve(root, "package.json"), JSON.stringify({ scripts: { "setup:agent": "node scripts/setup/agent-cli.ts" } }));
  return root;
}

const yes = async () => true;

describe("setup preflight", () => {
  it("accepts Node 24 and rejects unsupported Node versions with a clear message", async () => {
    expect(isSupportedNodeVersion("v24.18.0")).toBe(true);
    expect(isSupportedNodeVersion("22.22.0")).toBe(false);
    const root = await makeStarterRoot();
    await expect(runPreflight({ root, nodeVersion: "v22.22.0", npmVersion: "11.0.0" }))
      .rejects.toMatchObject<Partial<SetupPreflightError>>({
        name: "SetupPreflightError",
        message: expect.stringContaining("Node 24 LTS is required"),
      });
  });

  it("checks npm, the repository root, required files, and writability", async () => {
    const root = await makeStarterRoot();
    const result = await runPreflight({ root, nodeVersion: "v24.18.0", npmVersion: "11.16.0" });
    expect(result.checks.map(({ name, passed }) => ({ name, passed }))).toEqual([
      { name: "node", passed: true },
      { name: "npm", passed: true },
      { name: "repository", passed: true },
      { name: "filesystem", passed: true },
    ]);
    await rm(resolve(root, ".env.example"));
    await expect(runPreflight({ root, nodeVersion: "v24.18.0", npmVersion: "11.16.0" }))
      .rejects.toThrow("Missing required file(s): .env.example");
  });
});

describe("resumable setup state", () => {
  it("creates a fresh non-secret state atomically", async () => {
    const root = await makeStarterRoot();
    const result = await runSetupFoundation({
      root, nodeVersion: "v24.18.0", npmVersion: "11.16.0", confirmResume: yes,
      now: new Date("2026-09-07T10:00:00.000Z"),
    });
    expect(result.outcome).toBe("fresh_started");
    expect(await inspectSetupState(root)).toMatchObject({
      kind: "incomplete",
      state: {
        schemaVersion: 3,
        setupStatus: "in_progress",
        activeCampaignSlug: null,
        completedSections: ["preflight"],
        credentialStatuses: {
          instantly: "missing",
          apify: "missing",
          inbox_insiders: "missing",
        },
      },
    });
    expect(await readFile(resolve(root, ".techify/setup-state.json"), "utf8")).not.toMatch(
      /"(?:api.?key|authorization|password|private.?key|secret|token)"\s*:/i,
    );
  });

  it("detects and resumes incomplete state without losing progress", async () => {
    const root = await makeStarterRoot();
    const initial: SetupState = {
      ...createFreshSetupState(new Date("2026-09-07T10:00:00.000Z")),
      activeCampaignSlug: "example-campaign",
      completedSections: ["preflight", "business"],
    };
    await writeSetupState(root, initial);
    const result = await runSetupFoundation({
      root, nodeVersion: "v24.18.0", npmVersion: "11.16.0", confirmResume: yes,
      now: new Date("2026-09-07T11:00:00.000Z"),
    });
    expect(result.outcome).toBe("resumed");
    expect(result.state).toMatchObject({
      activeCampaignSlug: "example-campaign",
      completedSections: ["preflight", "business"],
      createdAt: "2026-09-07T10:00:00.000Z",
      updatedAt: "2026-09-07T11:00:00.000Z",
    });
  });

  it("leaves state byte-for-byte unchanged when resume is declined", async () => {
    const root = await makeStarterRoot();
    await writeSetupState(root, createFreshSetupState(new Date("2026-09-07T10:00:00.000Z")));
    const path = resolve(root, ".techify/setup-state.json");
    const before = await readFile(path, "utf8");
    const result = await runSetupFoundation({
      root, nodeVersion: "v24.18.0", npmVersion: "11.16.0", confirmResume: async () => false,
    });
    expect(result.outcome).toBe("resume_declined");
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("rejects malformed or incompatible state without overwriting it", async () => {
    const root = await makeStarterRoot();
    const directory = resolve(root, ".techify");
    const path = resolve(directory, "setup-state.json");
    await mkdir(directory);
    await writeFile(path, "{not valid json\n");
    const before = await readFile(path, "utf8");
    await expect(runSetupFoundation({
      root, nodeVersion: "v24.18.0", npmVersion: "11.16.0", confirmResume: yes,
    })).rejects.toThrow("It was not changed");
    expect(await readFile(path, "utf8")).toBe(before);

    await writeFile(path, JSON.stringify({ ...createFreshSetupState(), schemaVersion: 99 }));
    await expect(inspectSetupState(root)).rejects.toThrow("schema version is incompatible");
  });

  it("loads schema version 1 state through the non-secret compatibility migration", async () => {
    const root = await makeStarterRoot();
    const legacy = { ...createFreshSetupState(), schemaVersion: 1 };
    await mkdir(resolve(root, ".techify"));
    await writeFile(resolve(root, ".techify/setup-state.json"), JSON.stringify(legacy));
    const inspection = await inspectSetupState(root);
    expect(inspection.kind).toBe("incomplete");
    if (inspection.kind === "incomplete") expect(inspection.state.schemaVersion).toBe(3);
  });

  it("fills all credential statuses during v1 migration and invalidates stale Inbox Insiders validation", async () => {
    const root = await makeStarterRoot();
    const legacy = {
      ...createFreshSetupState(new Date("2026-09-07T10:00:00.000Z")),
      schemaVersion: 1,
      credentialStatuses: { inbox_insiders: "validated" },
      validations: {
        preflight: { status: "passed", checkedAt: "2026-09-07T10:00:00.000Z" },
        inbox_insiders_auth: {
          status: "passed", checkedAt: "2026-09-07T10:00:00.000Z", outcome: "validated",
        },
      },
    };
    await mkdir(resolve(root, ".techify"));
    await writeFile(resolve(root, ".env"), 'INBOX_INSIDERS_API_KEY="fake-inbox-key-for-tests"\n');
    await writeFile(resolve(root, ".techify/setup-state.json"), JSON.stringify(legacy));
    const inspection = await inspectSetupState(root);
    expect(inspection.kind).toBe("incomplete");
    if (inspection.kind === "incomplete") {
      expect(inspection.state.credentialStatuses).toEqual({
        instantly: "missing",
        apify: "missing",
        inbox_insiders: "available_unvalidated",
      });
      expect(inspection.state.validations).not.toHaveProperty("inbox_insiders_auth");
    }
  });

  it("migrates an old Inbox Insiders deferral to missing", async () => {
    const root = await makeStarterRoot();
    const path = resolve(root, ".techify/setup-state.json");
    await mkdir(resolve(root, ".techify"));
    await writeFile(path, JSON.stringify({
      ...createFreshSetupState(),
      schemaVersion: 1,
      credentialStatuses: { inbox_insiders: "deferred" },
    }));
    const deferred = await inspectSetupState(root);
    expect(deferred.kind === "incomplete" && deferred.state.credentialStatuses.inbox_insiders).toBe("missing");
    await writeFile(resolve(root, ".env"), 'INBOX_INSIDERS_API_KEY="fake-inbox-key-for-tests"\n');
    const saved = await inspectSetupState(root);
    expect(saved.kind === "incomplete" && saved.state.credentialStatuses.inbox_insiders)
      .toBe("available_unvalidated");
  });

  it("rejects current state with an absent, partial, or extra credential-status map", async () => {
    const root = await makeStarterRoot();
    const directory = resolve(root, ".techify");
    const path = resolve(directory, "setup-state.json");
    await mkdir(directory);
    const valid = createFreshSetupState();
    for (const credentialStatuses of [
      undefined,
      { instantly: "missing" },
      { ...valid.credentialStatuses, unexpected_service: "missing" },
    ]) {
      const candidate = { ...valid, credentialStatuses };
      await writeFile(path, JSON.stringify(candidate));
      const before = await readFile(path, "utf8");
      await expect(inspectSetupState(root)).rejects.toThrow("credentialStatuses");
      expect(await readFile(path, "utf8")).toBe(before);
    }
  });

  it("recognizes completed state and never prompts or rewrites it", async () => {
    const root = await makeStarterRoot();
    const completed: SetupState = { ...createFreshSetupState(), setupStatus: "complete" };
    await writeSetupState(root, completed);
    const path = resolve(root, ".techify/setup-state.json");
    const before = await readFile(path, "utf8");
    let prompted = false;
    const result = await runSetupFoundation({
      root, nodeVersion: "v24.18.0", npmVersion: "11.16.0",
      confirmResume: async () => { prompted = true; return true; },
    });
    expect(result.outcome).toBe("already_complete");
    expect(prompted).toBe(false);
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("refuses secret-bearing or unsupported state fields", async () => {
    const root = await makeStarterRoot();
    const unsafe = { ...createFreshSetupState(), apiKey: "synthetic-secret-value" } as unknown as SetupState;
    await expect(writeSetupState(root, unsafe)).rejects.toBeInstanceOf(SetupStateError);
    await expect(readFile(resolve(root, ".techify/setup-state.json"), "utf8")).rejects.toThrow();
  });
});
