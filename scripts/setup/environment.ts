import { randomUUID } from "node:crypto";
import { chmod, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export const DEFAULT_ENV_PATH = ".env";

export type CredentialPresence = "absent" | "present" | "duplicate";

export type CredentialInspection = {
  presence: CredentialPresence;
  definitionCount: number;
};


export type LoadedCredential = { presence: "absent"; value: null } | { presence: "present"; value: string };

type EnvironmentLine = {
  raw: string;
  key: string | null;
};

export type EnvironmentFileSystem = {
  chmod(path: string, mode: number): Promise<void>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options: { force: boolean }): Promise<void>;
  stat(path: string): Promise<{ mode: number }>;
  writeFile(path: string, data: string, options: { encoding: "utf8"; flag: string; mode: number }): Promise<void>;
};

const defaultFileSystem: EnvironmentFileSystem = { chmod, readFile, rename, rm, stat, writeFile };
const ENVIRONMENT_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

export class EnvironmentStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvironmentStoreError";
  }
}

function assertEnvironmentKey(key: string): void {
  if (!ENVIRONMENT_KEY.test(key)) throw new EnvironmentStoreError("The environment variable name is invalid.");
}

function parseEnvironment(content: string): EnvironmentLine[] {
  if (content === "") return [];
  return content.split("\n").map((raw, index) => {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return { raw, key: null };
    const match = ASSIGNMENT.exec(raw);
    if (!match) {
      throw new EnvironmentStoreError(
        `.env has an unsupported entry on line ${index + 1}. It was not changed. Fix that line and try again.`,
      );
    }
    const value = match[2].trim();
    if ((value.startsWith('"') && !/^"(?:[^"\\]|\\.)*"\s*(?:#.*)?$/.test(value))
      || (value.startsWith("'") && !/^'[^']*'\s*(?:#.*)?$/.test(value))) {
      throw new EnvironmentStoreError(
        `.env has an unterminated quoted value on line ${index + 1}. It was not changed.`,
      );
    }
    return { raw, key: match[1] };
  });
}

function decodeValue(raw: string): string {
  const match = ASSIGNMENT.exec(raw);
  if (!match) throw new EnvironmentStoreError("The saved credential could not be read safely.");
  const entered = match[2].trim();
  if (entered.startsWith('"')) {
    const quoted = entered.match(/^("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/)?.[1];
    if (!quoted) throw new EnvironmentStoreError("The saved credential has invalid quoting.");
    try { return JSON.parse(quoted) as string; } catch { throw new EnvironmentStoreError("The saved credential has invalid quoting."); }
  }
  if (entered.startsWith("'")) return entered.match(/^'([^']*)'\s*(?:#.*)?$/)?.[1] ?? "";
  return entered.replace(/\s+#.*$/, "").trim();
}

// An entry left as copied from .env.example (`<YOUR_..._KEY>`) or left blank holds no key.
function holdsValue(line: EnvironmentLine): boolean {
  const value = decodeValue(line.raw);
  return value !== "" && !/^<[^<>]*>$/.test(value);
}

function definitionCounts(lines: EnvironmentLine[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    if (line.key) counts.set(line.key, (counts.get(line.key) ?? 0) + 1);
  }
  return counts;
}

async function readExisting(path: string, fileSystem: EnvironmentFileSystem): Promise<string> {
  try {
    return await fileSystem.readFile(path, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return "";
    throw new EnvironmentStoreError("The .env file could not be read. Check its permissions and try again.");
  }
}

function encodeValue(value: string): string {
  if (!value || /[\r\n\0]/.test(value)) {
    throw new EnvironmentStoreError("The credential is empty or contains unsupported characters. Nothing was saved.");
  }
  return JSON.stringify(value);
}

function assertNoUnrelatedDuplicates(counts: Map<string, number>, target: string): void {
  const duplicate = [...counts.entries()].find(([key, count]) => key !== target && count > 1);
  if (duplicate) {
    throw new EnvironmentStoreError(
      `.env contains duplicate active definitions for ${duplicate[0]}. It was not changed. Resolve them and try again.`,
    );
  }
}

export async function inspectCredential(
  root: string,
  key: string,
  fileSystem: EnvironmentFileSystem = defaultFileSystem,
): Promise<CredentialInspection> {
  assertEnvironmentKey(key);
  const content = await readExisting(resolve(root, DEFAULT_ENV_PATH), fileSystem);
  const lines = parseEnvironment(content);
  const counts = definitionCounts(lines);
  assertNoUnrelatedDuplicates(counts, key);
  const definitionCount = counts.get(key) ?? 0;
  const unset = definitionCount === 1 && !holdsValue(lines.find((line) => line.key === key)!);
  return {
    presence: definitionCount === 0 || unset ? "absent" : definitionCount === 1 ? "present" : "duplicate",
    definitionCount,
  };
}

export async function loadCredential(
  root: string,
  key: string,
  fileSystem: EnvironmentFileSystem = defaultFileSystem,
): Promise<LoadedCredential> {
  assertEnvironmentKey(key);
  const content = await readExisting(resolve(root, DEFAULT_ENV_PATH), fileSystem);
  const lines = parseEnvironment(content);
  const counts = definitionCounts(lines);
  assertNoUnrelatedDuplicates(counts, key);
  const matches = lines.filter((line) => line.key === key);
  if (matches.length === 0) return { presence: "absent", value: null };
  if (matches.length > 1) {
    throw new EnvironmentStoreError(`.env contains duplicate active definitions for ${key}. Replace it to continue safely.`);
  }
  if (!holdsValue(matches[0])) return { presence: "absent", value: null };
  return { presence: "present", value: decodeValue(matches[0].raw) };
}

export async function storeCredential(
  root: string,
  key: string,
  value: string,
  fileSystem: EnvironmentFileSystem = defaultFileSystem,
): Promise<void> {
  assertEnvironmentKey(key);
  const encodedValue = encodeValue(value);
  const path = resolve(root, DEFAULT_ENV_PATH);
  const content = await readExisting(path, fileSystem);
  const lines = parseEnvironment(content);
  const counts = definitionCounts(lines);
  assertNoUnrelatedDuplicates(counts, key);

  const replacement = `${key}=${encodedValue}`;
  let replaced = false;
  const output: string[] = [];
  for (const line of lines) {
    if (line.key !== key) {
      output.push(line.raw);
    } else if (!replaced) {
      output.push(replacement);
      replaced = true;
    }
  }
  let updated: string;
  if (replaced) {
    updated = output.join("\n");
    if (!updated.endsWith("\n")) updated += "\n";
  } else {
    updated = `${content}${content && !content.endsWith("\n") ? "\n" : ""}${replacement}\n`;
  }
  const updatedCounts = definitionCounts(parseEnvironment(updated));
  if (updatedCounts.get(key) !== 1 || [...updatedCounts.values()].some((count) => count > 1)) {
    throw new EnvironmentStoreError("The .env update could not be validated. The existing file was left unchanged.");
  }

  const temporaryPath = `${path}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await fileSystem.writeFile(temporaryPath, updated, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await fileSystem.chmod(temporaryPath, 0o600);
    await fileSystem.rename(temporaryPath, path);
  } catch {
    try {
      await fileSystem.rm(temporaryPath, { force: true });
    } catch {
      // The main .env file remains untouched even if temporary-file cleanup is unavailable.
    }
    throw new EnvironmentStoreError(
      "The credential could not be saved safely. The previous .env file was left intact. Check folder permissions and try again.",
    );
  }
}

export async function environmentFileMode(
  root: string,
  fileSystem: EnvironmentFileSystem = defaultFileSystem,
): Promise<number> {
  return (await fileSystem.stat(resolve(root, DEFAULT_ENV_PATH))).mode & 0o777;
}
