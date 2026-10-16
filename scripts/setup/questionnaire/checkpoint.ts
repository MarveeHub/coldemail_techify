import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { assertValidClientQuestionnaireSession, type ClientQuestionnaireSession } from "./client-flow.ts";
import { QuestionnaireValidationError } from "./schema.ts";

export const QUESTIONNAIRE_CHECKPOINT_PATH = ".techify/questionnaire-draft.json";

type QuestionnaireCheckpoint = {
  schemaVersion: 1;
  updatedAt: string;
  session: ClientQuestionnaireSession;
};

export function questionnaireCheckpointToken(session: ClientQuestionnaireSession): string {
  assertValidClientQuestionnaireSession(session);
  return createHash("sha256").update(JSON.stringify(session)).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function loadQuestionnaireCheckpoint(repositoryRoot: string): Promise<ClientQuestionnaireSession | null> {
  const path = resolve(repositoryRoot, QUESTIONNAIRE_CHECKPOINT_PATH);
  let raw: string;
  try { raw = await readFile(path, "utf8"); }
  catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return null;
    throw new QuestionnaireValidationError("Questionnaire progress could not be read. Check file permissions and try again.");
  }
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new QuestionnaireValidationError("The saved questionnaire progress is not valid JSON. It was not changed."); }
  if (!isRecord(value) || Object.keys(value).length !== 3
    || !Object.keys(value).every((key) => ["schemaVersion", "updatedAt", "session"].includes(key))
    || value.schemaVersion !== 1 || typeof value.updatedAt !== "string"
    || !Number.isFinite(Date.parse(value.updatedAt))) {
    throw new QuestionnaireValidationError("The saved questionnaire progress uses an unsupported format. It was not changed.");
  }
  try {
    assertValidClientQuestionnaireSession(value.session);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown validation error";
    throw new QuestionnaireValidationError(`The saved questionnaire progress is invalid: ${reason} It was not changed.`);
  }
  return value.session;
}

export async function writeQuestionnaireCheckpoint(
  repositoryRoot: string,
  session: ClientQuestionnaireSession,
  now = new Date(),
): Promise<void> {
  assertValidClientQuestionnaireSession(session);
  const path = resolve(repositoryRoot, QUESTIONNAIRE_CHECKPOINT_PATH);
  const temporary = `${path}.${process.pid}.tmp`;
  const value: QuestionnaireCheckpoint = { schemaVersion: 1, updatedAt: now.toISOString(), session };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, path);
  } catch {
    await rm(temporary, { force: true });
    throw new QuestionnaireValidationError("Questionnaire progress could not be saved safely. The previous checkpoint was preserved.");
  }
}

export async function clearQuestionnaireCheckpoint(repositoryRoot: string): Promise<void> {
  await rm(resolve(repositoryRoot, QUESTIONNAIRE_CHECKPOINT_PATH), { force: true });
}
