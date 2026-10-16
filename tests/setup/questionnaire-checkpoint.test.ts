import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearQuestionnaireCheckpoint,
  createClientQuestionnaireSession,
  loadQuestionnaireCheckpoint,
  QUESTIONNAIRE_CHECKPOINT_PATH,
  writeQuestionnaireCheckpoint,
} from "../../scripts/setup/questionnaire/index.ts";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function root(): Promise<string> {
  const value = await mkdtemp(resolve(tmpdir(), "techify-questionnaire-checkpoint-"));
  roots.push(value);
  return value;
}

describe("questionnaire progress checkpoint", () => {
  it("writes and reloads only non-secret questionnaire progress", async () => {
    const repositoryRoot = await root();
    const session = createClientQuestionnaireSession();
    session.answers.publicBrandName = "Example Operations";
    await writeQuestionnaireCheckpoint(repositoryRoot, session, new Date("2026-09-07T10:00:00.000Z"));
    expect(await loadQuestionnaireCheckpoint(repositoryRoot)).toEqual(session);
    const raw = await readFile(resolve(repositoryRoot, QUESTIONNAIRE_CHECKPOINT_PATH), "utf8");
    expect(raw).not.toMatch(/api.?key|password|private.?key|secret|token/i);
    await clearQuestionnaireCheckpoint(repositoryRoot);
    expect(await loadQuestionnaireCheckpoint(repositoryRoot)).toBeNull();
  });

  it("fails closed on malformed or secret-bearing progress", async () => {
    const repositoryRoot = await root();
    const path = resolve(repositoryRoot, QUESTIONNAIRE_CHECKPOINT_PATH);
    await mkdir(resolve(repositoryRoot, ".techify"));
    await writeFile(path, "{not json");
    await expect(loadQuestionnaireCheckpoint(repositoryRoot)).rejects.toThrow("not valid JSON");
    await writeFile(path, JSON.stringify({
      schemaVersion: 1,
      updatedAt: "2026-09-07T10:00:00.000Z",
      session: { ...createClientQuestionnaireSession(), apiKey: "fake-secret" },
    }));
    await expect(loadQuestionnaireCheckpoint(repositoryRoot)).rejects.toThrow("credential fields");
  });

  it("deeply rejects malformed prompt, answer, raw-answer, document, resolution, and resume data", async () => {
    const repositoryRoot = await root();
    const path = resolve(repositoryRoot, QUESTIONNAIRE_CHECKPOINT_PATH);
    await mkdir(resolve(repositoryRoot, ".techify"));
    const base = createClientQuestionnaireSession();
    const malformedSessions = [
      { ...base, completedPromptIds: ["unknown_prompt"] },
      { ...base, completedPromptIds: ["public_identity"] },
      { ...base, answers: { ...base.answers, expectedMonthlyVolume: "many" } },
      {
        ...base,
        answers: { ...base.answers, sequenceSteps: [{ purpose: "Say hello", delayDays: 0, unexpected: true }] },
      },
      { ...base, rawAnswers: ["not-an-answer-record"] },
      {
        ...base,
        documents: [{
          document_id: "doc-1", file_name: "brief.txt", format: "txt", sha256: "bad",
          imported_at: "2026-09-07T10:00:00.000Z", extracted_text: "Business brief",
        }],
      },
      {
        ...base,
        fieldResolutions: [{ field_id: "notAQuestion", status: "confirmed", source: "direct" }],
      },
      { ...base, currentPromptId: "public_identity" },
    ];
    for (const session of malformedSessions) {
      const encoded = `${JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-09-07T10:00:00.000Z",
        session,
      })}\n`;
      await writeFile(path, encoded);
      await expect(loadQuestionnaireCheckpoint(repositoryRoot)).rejects.toThrow("saved questionnaire progress is invalid");
      expect(await readFile(path, "utf8")).toBe(encoded);
    }
  });

  it("accepts fully shaped document-derived resume records", async () => {
    const repositoryRoot = await root();
    const session = createClientQuestionnaireSession();
    const document = {
      document_id: "synthetic-document-1",
      file_name: "synthetic-brief.txt",
      format: "txt" as const,
      sha256: "a".repeat(64),
      imported_at: "2026-09-07T10:00:00.000Z",
      extracted_text: "Brand: Example Operations",
    };
    session.answers.publicBrandName = "Example Operations";
    session.documents.push(document);
    session.rawAnswers.push({
      screen_id: "public_identity",
      answer: "Imported from synthetic-brief.txt",
      captured_at: "2026-09-07T10:01:00.000Z",
      source: "document",
      document_id: document.document_id,
    });
    session.fieldResolutions.push({
      field_id: "publicBrandName",
      status: "confirmed",
      source: "document",
      source_ref: document.document_id,
    });
    await writeQuestionnaireCheckpoint(repositoryRoot, session);
    expect(await loadQuestionnaireCheckpoint(repositoryRoot)).toEqual(session);
  });

  it("rejects unsupported outer fields and invalid checkpoint timestamps without rewriting", async () => {
    const repositoryRoot = await root();
    const path = resolve(repositoryRoot, QUESTIONNAIRE_CHECKPOINT_PATH);
    await mkdir(resolve(repositoryRoot, ".techify"));
    for (const checkpoint of [
      { schemaVersion: 1, updatedAt: "not-a-date", session: createClientQuestionnaireSession() },
      { schemaVersion: 1, updatedAt: "2026-09-07T10:00:00.000Z", session: createClientQuestionnaireSession(), extra: true },
    ]) {
      const encoded = JSON.stringify(checkpoint);
      await writeFile(path, encoded);
      await expect(loadQuestionnaireCheckpoint(repositoryRoot)).rejects.toThrow("unsupported format");
      expect(await readFile(path, "utf8")).toBe(encoded);
    }
  });
});
