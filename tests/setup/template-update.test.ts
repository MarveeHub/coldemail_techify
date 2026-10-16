import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { updateTemplate } from "../../scripts/update-template.mjs";

/**
 * The template update a client asks their agent for.
 *
 * Each test publishes real template versions into a throwaway repository and creates a client
 * repository the way GitHub's "Use this template" does: the same files, none of the history.
 * The update then has to work from the tag named in the client's `template.json`.
 */

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
  const path = mkdtempSync(resolve(tmpdir(), "techify-template-update-"));
  folders.push(path);
  return path;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

function initRepository(cwd: string): void {
  git(cwd, "init", "--quiet", "--initial-branch=main");
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "commit.gpgsign", "false");
}

function write(root: string, files: Record<string, string | null>): void {
  for (const [path, content] of Object.entries(files)) {
    const target = resolve(root, path);
    if (content === null) {
      rmSync(target, { force: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function read(root: string, path: string): string {
  return readFileSync(resolve(root, path), "utf8");
}

function commitAll(cwd: string, message: string): void {
  git(cwd, "add", "--all");
  git(cwd, "commit", "--quiet", "-m", message);
}

const templateJson = (version: string, repository: string) =>
  `${JSON.stringify({ name: "Template", version, repository }, null, 2)}\n`;

const V1 = {
  ".gitattributes": "* text=auto eol=lf\n",
  "AGENTS.md": "agent rules v1\n",
  "docs/guide.md": "guide v1\n",
  "pipeline/run.ts": "export const run = 1;\n",
  "pipeline/old.ts": "export const old = 1;\n",
};

/** A template repository with v1.0.0 published, and a client created from it. */
function setup(overrides: Record<string, string> = {}): { template: string; client: string } {
  const v1 = { ...V1, ...overrides };
  const template = folder();
  initRepository(template);
  write(template, { ...v1, "template.json": templateJson("1.0.0", template) });
  commitAll(template, "Initial commit");
  git(template, "tag", "v1.0.0");

  const client = folder();
  initRepository(client);
  write(client, { ...v1, "template.json": templateJson("1.0.0", template) });
  commitAll(client, "Initial commit");
  write(client, {
    "scripts/campaigns/acme/campaign.json": "{\"client\":true}\n",
    "techify.config.json": "{\"owner\":\"client\"}\n",
  });
  commitAll(client, "Add my campaign");
  return { template, client };
}

/** Publish v1.1.0: one file changed, one added, one removed. */
function publishUpdate(template: string, extra: Record<string, string | null> = {}): void {
  write(template, {
    "AGENTS.md": "agent rules v2\n",
    "docs/new-step.md": "new step\n",
    "pipeline/old.ts": null,
    "template.json": templateJson("1.1.0", template),
    ...extra,
  });
  commitAll(template, "Release 1.1.0\n\n- Add the new setup step\n- Remove the old step");
  git(template, "tag", "v1.1.0");
}

describe("template update", () => {
  it("previews without writing, then applies the latest template", async () => {
    const { template, client } = setup();
    publishUpdate(template);

    const preview = await updateTemplate({ root: client });
    expect(preview).toMatchObject({
      from: "1.0.0", to: "1.1.0", upToDate: false, applied: false,
      add: ["docs/new-step.md"], update: ["AGENTS.md", "template.json"], remove: ["pipeline/old.ts"],
      conflicts: [], notes: ["Release 1.1.0", "  - Add the new setup step", "  - Remove the old step"],
    });
    expect(read(client, "AGENTS.md")).toBe("agent rules v1\n");

    const applied = await updateTemplate({ root: client, apply: true });
    expect(applied.applied).toBe(true);
    expect(read(client, "AGENTS.md")).toBe("agent rules v2\n");
    expect(read(client, "docs/new-step.md")).toBe("new step\n");
    expect(existsSync(resolve(client, "pipeline/old.ts"))).toBe(false);
    expect(JSON.parse(read(client, "template.json")).version).toBe("1.1.0");
  });

  it("never touches the client's campaign or settings", async () => {
    const { template, client } = setup();
    publishUpdate(template);
    await updateTemplate({ root: client, apply: true });
    expect(read(client, "scripts/campaigns/acme/campaign.json")).toBe("{\"client\":true}\n");
    expect(read(client, "techify.config.json")).toBe("{\"owner\":\"client\"}\n");
  });

  it("keeps a client's own change to a file the template did not change", async () => {
    const { template, client } = setup();
    write(client, { "docs/guide.md": "my guide\n" });
    commitAll(client, "Customize guide");
    publishUpdate(template);

    const result = await updateTemplate({ root: client, apply: true });
    expect(result.keptClientChanges).toEqual(["docs/guide.md"]);
    expect(read(client, "docs/guide.md")).toBe("my guide\n");
    expect(read(client, "AGENTS.md")).toBe("agent rules v2\n");
  });

  it("merges a client's change and the template's change to different lines of one file", async () => {
    const { template, client } = setup({ "docs/guide.md": "intro\nstep one\nstep two\n" });
    write(client, { "docs/guide.md": "my intro\nstep one\nstep two\n" });
    commitAll(client, "Customize intro");
    publishUpdate(template, { "docs/guide.md": "intro\nstep one\nstep two improved\n" });

    const result = await updateTemplate({ root: client, apply: true });
    expect(result.merged).toEqual(["docs/guide.md"]);
    expect(result.conflicts).toEqual([]);
    expect(read(client, "docs/guide.md")).toBe("my intro\nstep one\nstep two improved\n");
  });

  it("marks lines both sides changed as a conflict and still applies everything else", async () => {
    const { template, client } = setup();
    write(client, { "AGENTS.md": "my agent rules\n" });
    commitAll(client, "Customize agent rules");
    publishUpdate(template);

    const result = await updateTemplate({ root: client, apply: true });
    expect(result.conflicts).toEqual(["AGENTS.md"]);
    expect(read(client, "AGENTS.md")).toBe(
      "<<<<<<< your version\nmy agent rules\n=======\nagent rules v2\n>>>>>>> template 1.1.0\n",
    );
    expect(read(client, "docs/new-step.md")).toBe("new step\n");
    expect(existsSync(resolve(client, "pipeline/old.ts"))).toBe(false);
  });

  it("does not raise a resolved conflict again on the next update", async () => {
    const { template, client } = setup();
    write(client, { "AGENTS.md": "my agent rules\n" });
    commitAll(client, "Customize agent rules");
    publishUpdate(template);
    await updateTemplate({ root: client, apply: true });
    write(client, { "AGENTS.md": "my agent rules plus v2\n" });
    commitAll(client, "Update template to 1.1.0");

    write(template, { "docs/guide.md": "guide v3\n", "template.json": templateJson("1.2.0", template) });
    commitAll(template, "Release 1.2.0\n\n- Improve the guide");
    const result = await updateTemplate({ root: client, apply: true });
    expect(result).toMatchObject({
      from: "1.1.0", to: "1.2.0", update: ["docs/guide.md", "template.json"], conflicts: [],
      notes: ["Release 1.2.0", "  - Improve the guide"],
    });
    expect(result.keptClientChanges).toContain("AGENTS.md");
    expect(read(client, "AGENTS.md")).toBe("my agent rules plus v2\n");
  });

  it("keeps a client's changed file that the template removed, and lists it for review", async () => {
    const { template, client } = setup();
    write(client, { "pipeline/old.ts": "export const old = 2;\n" });
    commitAll(client, "Customize old");
    publishUpdate(template);

    const result = await updateTemplate({ root: client, apply: true });
    expect(result.review).toEqual(["pipeline/old.ts"]);
    expect(read(client, "pipeline/old.ts")).toBe("export const old = 2;\n");
  });

  it("treats a file the client already matches as done, not as a conflict", async () => {
    const { template, client } = setup();
    write(client, { "AGENTS.md": "agent rules v2\n" });
    commitAll(client, "Same fix as the template");
    publishUpdate(template);

    const result = await updateTemplate({ root: client });
    expect(result.conflicts).toEqual([]);
    expect(result.update).toEqual(["template.json"]);
  });

  it("does not see line-ending differences as client changes", async () => {
    const { template, client } = setup();
    publishUpdate(template);
    // A Windows editor save. `.gitattributes` normalizes it, so Git sees no change to commit.
    write(client, { "docs/guide.md": "guide v1\r\n" });

    const result = await updateTemplate({ root: client });
    expect(result.keptClientChanges).toEqual([]);
    expect(result.conflicts).toEqual([]);
  });

  it("refuses to run over uncommitted work", async () => {
    const { template, client } = setup();
    publishUpdate(template);
    write(client, { "notes.txt": "unsaved\n" });

    await expect(updateTemplate({ root: client, apply: true })).rejects.toMatchObject({ code: "worktree_not_clean" });
  });

  it("reports an up-to-date repository", async () => {
    const { client } = setup();
    const result = await updateTemplate({ root: client, apply: true });
    expect(result).toMatchObject({ from: "1.0.0", to: "1.0.0", upToDate: true, applied: false });
  });
});
