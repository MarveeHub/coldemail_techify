import * as realFileSystem from "node:fs/promises";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  environmentFileMode,
  EnvironmentStoreError,
  inspectCredential,
  loadCredential,
  storeCredential,
  type EnvironmentFileSystem,
} from "../../scripts/setup/environment.ts";
import {
  createFreshSetupState,
  recordCredentialStatus,
  writeSetupState,
} from "../../scripts/setup/state.ts";

const roots: string[] = [];
const FIRST_FAKE_SECRET = "fake-first-credential";
const SECOND_FAKE_SECRET = "fake-replacement-credential";

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), "techify-env-test-"));
  roots.push(root);
  return root;
}

describe("secure .env storage", () => {
  it("creates .env safely without exposing its value through status", async () => {
    const root = await temporaryRoot();
    expect(await inspectCredential(root, "EXAMPLE_API_KEY")).toEqual({ presence: "absent", definitionCount: 0 });
    await storeCredential(root, "EXAMPLE_API_KEY", FIRST_FAKE_SECRET);
    expect(await readFile(resolve(root, ".env"), "utf8")).toBe(`EXAMPLE_API_KEY="${FIRST_FAKE_SECRET}"\n`);
    expect(await inspectCredential(root, "EXAMPLE_API_KEY")).toEqual({ presence: "present", definitionCount: 1 });
  });

  it("preserves comments and unrelated variables when replacing one value", async () => {
    const root = await temporaryRoot();
    const original = "# Client settings\nUNCHANGED=value with spaces\n\nEXAMPLE_API_KEY=old-placeholder\n# Keep this note\n";
    await writeFile(resolve(root, ".env"), original);
    await storeCredential(root, "EXAMPLE_API_KEY", SECOND_FAKE_SECRET);
    const updated = await readFile(resolve(root, ".env"), "utf8");
    expect(updated).toBe(
      `# Client settings\nUNCHANGED=value with spaces\n\nEXAMPLE_API_KEY="${SECOND_FAKE_SECRET}"\n# Keep this note\n`,
    );
  });

  it("loads a saved credential only in memory for an approved validator", async () => {
    const root = await temporaryRoot();
    await storeCredential(root, "EXAMPLE_API_KEY", FIRST_FAKE_SECRET);
    expect(await loadCredential(root, "EXAMPLE_API_KEY")).toEqual({ presence: "present", value: FIRST_FAKE_SECRET });
  });

  it("consolidates duplicate target definitions during explicit replacement", async () => {
    const root = await temporaryRoot();
    await writeFile(
      resolve(root, ".env"),
      "EXAMPLE_API_KEY=first-placeholder\nOTHER=preserved\nexport EXAMPLE_API_KEY=second-placeholder\n",
    );
    expect(await inspectCredential(root, "EXAMPLE_API_KEY")).toEqual({ presence: "duplicate", definitionCount: 2 });
    await storeCredential(root, "EXAMPLE_API_KEY", SECOND_FAKE_SECRET);
    const updated = await readFile(resolve(root, ".env"), "utf8");
    expect(updated.match(/^EXAMPLE_API_KEY=/gm)).toHaveLength(1);
    expect(updated).toContain("OTHER=preserved");
    expect(updated).not.toContain("first-placeholder");
    expect(updated).not.toContain("second-placeholder");
  });

  it("rejects malformed .env without changing it", async () => {
    const root = await temporaryRoot();
    const path = resolve(root, ".env");
    const malformed = "GOOD=value\nthis is not an assignment\n";
    await writeFile(path, malformed);
    await expect(storeCredential(root, "EXAMPLE_API_KEY", FIRST_FAKE_SECRET))
      .rejects.toThrow("unsupported entry on line 2");
    expect(await readFile(path, "utf8")).toBe(malformed);

    const unmatchedQuote = 'GOOD="unterminated\n';
    await writeFile(path, unmatchedQuote);
    await expect(storeCredential(root, "EXAMPLE_API_KEY", FIRST_FAKE_SECRET))
      .rejects.toThrow("unterminated quoted value");
    expect(await readFile(path, "utf8")).toBe(unmatchedQuote);
  });

  it("preserves the previous file when the atomic rename fails", async () => {
    const root = await temporaryRoot();
    const path = resolve(root, ".env");
    const original = "EXAMPLE_API_KEY=old-placeholder\nOTHER=preserved\n";
    await writeFile(path, original);
    const failingFileSystem: EnvironmentFileSystem = {
      chmod: realFileSystem.chmod,
      readFile: realFileSystem.readFile,
      rename: async () => { throw new Error(`synthetic rename failure ${SECOND_FAKE_SECRET}`); },
      rm: realFileSystem.rm,
      stat: realFileSystem.stat,
      writeFile: realFileSystem.writeFile,
    };
    let error: unknown;
    try {
      await storeCredential(root, "EXAMPLE_API_KEY", SECOND_FAKE_SECRET, failingFileSystem);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EnvironmentStoreError);
    expect(String(error)).not.toContain(SECOND_FAKE_SECRET);
    expect(String(error)).toContain("Check folder permissions");
    expect(await readFile(path, "utf8")).toBe(original);
    expect((await readdir(root)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("enforces mode 600 on POSIX", async () => {
    const root = await temporaryRoot();
    await storeCredential(root, "EXAMPLE_API_KEY", FIRST_FAKE_SECRET);
    expect(await environmentFileMode(root)).toBe(0o600);
    expect((await stat(resolve(root, ".env"))).mode & 0o777).toBe(0o600);
  });
});

describe("non-secret credential status", () => {
  it("records status only and never stores a credential value", async () => {
    const root = await temporaryRoot();
    const state = recordCredentialStatus(
      createFreshSetupState(new Date("2026-09-07T10:00:00.000Z")),
      "instantly",
      "available_unvalidated",
      new Date("2026-09-07T10:01:00.000Z"),
    );
    await writeSetupState(root, state);
    const serialized = await readFile(resolve(root, ".techify/setup-state.json"), "utf8");
    expect(serialized).toContain('"instantly": "available_unvalidated"');
    expect(serialized).not.toContain(FIRST_FAKE_SECRET);
    expect(serialized).not.toContain(SECOND_FAKE_SECRET);
  });
});
