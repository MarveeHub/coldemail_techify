import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importQuestionnaireDocument } from "../../scripts/setup/questionnaire/document-import.ts";
import {
  answerClientQuestionnairePrompt,
  completeClientQuestionnaire,
  createClientQuestionnaireSession,
  mergeClientQuestionnaireDocument,
  nextClientQuestionnairePrompt,
  resolveClientQuestionnaireConflict,
  seedClientQuestionnaireFromDocument,
  skipClientQuestionnairePrompt,
  type ClientQuestionnaireSession,
} from "../../scripts/setup/questionnaire/client-flow.ts";
import { GENERATED_AT, syntheticAnswers } from "./questionnaire-fixture.ts";
import type { ClientFieldConflict, QuestionnaireAnswers } from "../../scripts/setup/questionnaire/types.ts";
import {
  clearQuestionnaireCheckpoint,
  loadQuestionnaireCheckpoint,
  questionnaireCheckpointToken,
  writeQuestionnaireCheckpoint,
} from "../../scripts/setup/questionnaire/checkpoint.ts";
import { missingRequiredClientInformation } from "../../scripts/setup/questionnaire/interpretation.ts";
import { composePromptQuestion } from "../../scripts/setup/questionnaire/prompt-composition.ts";
import {
  CLIENT_QUESTIONNAIRE_PROMPTS,
  stageClientQuestionnairePromptValues,
} from "../../scripts/setup/questionnaire/client-flow.ts";

const DETECTED_AT = new Date("2026-09-13T10:00:00.000Z");
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function root(): Promise<string> {
  const created = await mkdtemp(resolve(tmpdir(), "techify-document-merge-"));
  roots.push(created);
  return created;
}

async function brief(contents: string, name = "brief.md") {
  const path = resolve(await root(), name);
  await writeFile(path, contents);
  return importQuestionnaireDocument({ filePath: path, importedAt: DETECTED_AT });
}

/** A session where the client has personally answered the brand-and-website prompt. */
function sessionWithConfirmedIdentity(): ClientQuestionnaireSession {
  return answerClientQuestionnairePrompt(
    createClientQuestionnaireSession(),
    "public_identity",
    { publicBrandName: "Acme Operations", website: "https://acme-operations.example" },
    "We go by Acme Operations",
    DETECTED_AT,
  );
}

/** Walk the real prompt order answering from the shared fixture, stopping before `until`. */
function answeredThrough(until?: string): ClientQuestionnaireSession {
  const answers = syntheticAnswers();
  let session = createClientQuestionnaireSession();
  for (;;) {
    const prompt = nextClientQuestionnairePrompt(session);
    if (!prompt || prompt.id === until) return session;
    session = answerClientQuestionnairePrompt(
      session,
      prompt.id,
      Object.fromEntries(prompt.questionIds
        .filter((id) => answers[id] !== undefined)
        .map((id) => [id, answers[id]])) as Partial<QuestionnaireAnswers>,
      `Synthetic answer for ${prompt.id}`,
      GENERATED_AT,
    );
  }
}

async function withConflict(
  session: ClientQuestionnaireSession,
  conflict: Omit<ClientFieldConflict, "document_id" | "detected_at">,
): Promise<ClientQuestionnaireSession> {
  const imported = await brief("Brand: Placeholder\n", "conflicting.md");
  return {
    ...session,
    documents: [imported.document],
    pendingConflicts: [{
      ...conflict,
      document_id: imported.document.document_id,
      detected_at: DETECTED_AT.toISOString(),
    }],
  };
}

describe("merging a document into an in-progress questionnaire", () => {
  it("keeps a confirmed answer and records a conflict when the document disagrees", async () => {
    const session = sessionWithConfirmedIdentity();
    const imported = await brief("Brand: Acme AI\nOffer: Managed onboarding\n");
    const merged = mergeClientQuestionnaireDocument(session, imported, DETECTED_AT);

    expect(merged.session.answers.publicBrandName).toBe("Acme Operations");
    expect(merged.conflicts).toEqual([{
      field_id: "publicBrandName",
      saved_value: "Acme Operations",
      document_value: "Acme AI",
      document_id: imported.document.document_id,
      raw: "Acme AI",
      detected_at: DETECTED_AT.toISOString(),
    }]);
    expect(merged.session.pendingConflicts).toEqual(merged.conflicts);
    // The client's own answer keeps its provenance.
    expect(merged.session.fieldResolutions).toContainEqual({
      field_id: "publicBrandName", status: "confirmed", source: "direct",
    });
    // A field the client has not reached is still filled from the brief.
    expect(merged.session.answers.offerDescription).toBe("Managed onboarding");
    expect(merged.populatedFields).toContain("offerDescription");
  });

  it("raises no conflict when the document agrees with the confirmed answer", async () => {
    const session = sessionWithConfirmedIdentity();
    const imported = await brief("Brand: Acme Operations\n");
    const merged = mergeClientQuestionnaireDocument(session, imported, DETECTED_AT);

    expect(merged.conflicts).toEqual([]);
    expect(merged.session.pendingConflicts).toBeUndefined();
    expect(merged.session.answers.publicBrandName).toBe("Acme Operations");
  });

  it("populates an unreached field and attributes it to the document", async () => {
    const imported = await brief("Offer: Managed onboarding\nOutcome: Faster time to value\n");
    const merged = mergeClientQuestionnaireDocument(
      createClientQuestionnaireSession(), imported, DETECTED_AT);

    expect(merged.session.answers.offerDescription).toBe("Managed onboarding");
    expect(merged.session.fieldResolutions).toContainEqual({
      field_id: "offerDescription",
      status: "confirmed",
      source: "document",
      source_ref: imported.document.document_id,
    });
    expect(merged.conflicts).toEqual([]);
  });

  it("never writes a value the parser could not resolve confidently", async () => {
    const imported = await brief("Brand: Acme AI\nWebsite: not a url at all\n");
    const merged = mergeClientQuestionnaireDocument(
      createClientQuestionnaireSession(), imported, DETECTED_AT);

    expect(merged.unresolvedFields).toContain("website");
    expect(merged.session.answers.website).toBeUndefined();
    expect(merged.populatedFields).not.toContain("website");
    expect(missingRequiredClientInformation(merged.session.answers, merged.session.fieldResolutions))
      .toContain("public website");
  });

  it("retains a document that yields no usable facts as context only", async () => {
    const before = createClientQuestionnaireSession();
    const imported = await brief("Some free prose with nothing we recognise as a setup fact.\n");
    const merged = mergeClientQuestionnaireDocument(before, imported, DETECTED_AT);

    expect(imported.candidates).toEqual([]);
    expect(imported.warnings).not.toEqual([]);
    expect(merged.session.documents).toHaveLength(1);
    expect(merged.session.answers).toEqual(before.answers);
    expect(merged.session.pendingConflicts).toBeUndefined();
  });

  it("matches the fresh-start seed exactly when nothing is settled yet", async () => {
    const imported = await brief("Brand: Acme AI\nOffer: Managed onboarding\nCTA: Reply for the checklist\n");
    const fresh = createClientQuestionnaireSession();

    const merged = mergeClientQuestionnaireDocument(fresh, imported, DETECTED_AT).session;
    const seeded = seedClientQuestionnaireFromDocument(fresh, imported);

    expect(merged).toEqual(seeded);
    expect(questionnaireCheckpointToken(merged)).toBe(questionnaireCheckpointToken(seeded));
  });

  it("leaves a skipped optional prompt skipped rather than backfilling it", async () => {
    const session: ClientQuestionnaireSession = {
      ...createClientQuestionnaireSession(),
      skippedPromptIds: ["infrastructure_budget"],
    };
    const imported = await brief("Brand: Acme AI\n");
    const merged = mergeClientQuestionnaireDocument(session, imported, DETECTED_AT);

    expect(merged.session.skippedPromptIds).toEqual(["infrastructure_budget"]);
    expect(merged.session.answers.infrastructureBudgetAmount).toBeUndefined();
  });

  it("does not restate a conflict the client is already being asked about", async () => {
    const session = sessionWithConfirmedIdentity();
    const first = mergeClientQuestionnaireDocument(
      session, await brief("Brand: Acme AI\n", "first.md"), DETECTED_AT);
    const second = mergeClientQuestionnaireDocument(
      first.session, await brief("Brand: Acme Global\n", "second.md"), DETECTED_AT);

    expect(second.session.pendingConflicts).toHaveLength(1);
    expect(second.session.pendingConflicts?.[0].document_value).toBe("Acme AI");
    expect(second.session.documents).toHaveLength(2);
  });
});

describe("checkpoint compatibility for pending conflicts", () => {
  it("leaves the token of a conflict-free session byte-identical to before the field existed", async () => {
    const session = sessionWithConfirmedIdentity();
    expect(session).not.toHaveProperty("pendingConflicts");
    // A merge that raises nothing must not introduce the key, or every in-flight client token breaks.
    const merged = mergeClientQuestionnaireDocument(
      session, await brief("Brand: Acme Operations\n"), DETECTED_AT).session;
    expect(Object.keys(merged)).toEqual(Object.keys(session));
    expect(JSON.stringify(merged.pendingConflicts)).toBeUndefined();
  });

  it("round-trips a draft that carries conflicts, and reloads a draft written without the field", async () => {
    const repositoryRoot = await root();
    const withConflict = mergeClientQuestionnaireDocument(
      sessionWithConfirmedIdentity(), await brief("Brand: Acme AI\n"), DETECTED_AT).session;

    await writeQuestionnaireCheckpoint(repositoryRoot, withConflict, DETECTED_AT);
    expect(await loadQuestionnaireCheckpoint(repositoryRoot)).toEqual(withConflict);

    await clearQuestionnaireCheckpoint(repositoryRoot);
    const legacy = sessionWithConfirmedIdentity();
    await writeQuestionnaireCheckpoint(repositoryRoot, legacy, DETECTED_AT);
    const reloaded = await loadQuestionnaireCheckpoint(repositoryRoot);
    expect(reloaded).toEqual(legacy);
    expect(reloaded).not.toHaveProperty("pendingConflicts");
    expect(questionnaireCheckpointToken(reloaded!)).toBe(questionnaireCheckpointToken(legacy));
  });

  it("refuses a draft whose conflict record is malformed without changing it", async () => {
    const repositoryRoot = await root();
    const session = mergeClientQuestionnaireDocument(
      sessionWithConfirmedIdentity(), await brief("Brand: Acme AI\n"), DETECTED_AT).session;
    await writeQuestionnaireCheckpoint(repositoryRoot, session, DETECTED_AT);

    const broken = { ...session, pendingConflicts: [{ field_id: "publicBrandName" }] };
    await expect(writeQuestionnaireCheckpoint(repositoryRoot, broken as never, DETECTED_AT))
      .rejects.toThrow("conflict record is malformed");
    expect(await loadQuestionnaireCheckpoint(repositoryRoot)).toEqual(session);
  });

  it("rejects a conflict for a field that has no saved answer", async () => {
    const session = mergeClientQuestionnaireDocument(
      sessionWithConfirmedIdentity(), await brief("Brand: Acme AI\n"), DETECTED_AT).session;
    const orphaned = {
      ...session,
      pendingConflicts: [{ ...session.pendingConflicts![0], field_id: "primaryOutcome" }],
    };
    expect(() => questionnaireCheckpointToken(orphaned as never))
      .toThrow("conflict record is malformed");
  });
});

describe("resolving a conflict the client was asked about", () => {
  async function conflicted_(): Promise<ClientQuestionnaireSession> {
    return mergeClientQuestionnaireDocument(
      sessionWithConfirmedIdentity(), await brief("Brand: Acme AI\n"), DETECTED_AT).session;
  }

  it("keeps the client's own answer and clears the conflict", async () => {
    const resolved = resolveClientQuestionnaireConflict(
      await conflicted_(),
      { fieldId: "publicBrandName", choice: "keep_saved", rawAnswer: "Stick with Acme Operations" },
      DETECTED_AT,
    );

    expect(resolved.answers.publicBrandName).toBe("Acme Operations");
    expect(resolved).not.toHaveProperty("pendingConflicts");
    expect(resolved.fieldResolutions).toContainEqual({
      field_id: "publicBrandName", status: "confirmed", source: "direct",
    });
    expect(resolved.rawAnswers.at(-1)).toEqual({
      screen_id: "conflict:publicBrandName",
      answer: "Stick with Acme Operations",
      captured_at: DETECTED_AT.toISOString(),
      source: "direct",
    });
  });

  it("adopts the document value and records where it came from", async () => {
    const session = await conflicted_();
    const documentId = session.documents[0].document_id;
    const resolved = resolveClientQuestionnaireConflict(
      session,
      { fieldId: "publicBrandName", choice: "use_document", rawAnswer: "The brief is right" },
      DETECTED_AT,
    );

    expect(resolved.answers.publicBrandName).toBe("Acme AI");
    expect(resolved).not.toHaveProperty("pendingConflicts");
    expect(resolved.fieldResolutions).toContainEqual({
      field_id: "publicBrandName", status: "confirmed", source: "document", source_ref: documentId,
    });
  });

  it("accepts a third, corrected value from the client", async () => {
    const resolved = resolveClientQuestionnaireConflict(
      await conflicted_(),
      {
        fieldId: "publicBrandName",
        choice: "replace",
        values: { publicBrandName: "Acme Group" },
        rawAnswer: "Neither, it is Acme Group",
      },
      DETECTED_AT,
    );

    expect(resolved.answers.publicBrandName).toBe("Acme Group");
    expect(resolved).not.toHaveProperty("pendingConflicts");
    expect(resolved.fieldResolutions).toContainEqual({
      field_id: "publicBrandName", status: "confirmed", source: "direct",
    });
  });

  it("saves nothing when a corrected value is empty, unsupported, or for another field", async () => {
    const session = await conflicted_();
    const attempt = (values: Record<string, unknown>) => () => resolveClientQuestionnaireConflict(
      session,
      { fieldId: "publicBrandName", choice: "replace", values: values as never, rawAnswer: "x" },
      DETECTED_AT,
    );

    expect(attempt({ publicBrandName: "   " })).toThrow();
    expect(attempt({})).toThrow("only the field being resolved");
    expect(attempt({ publicBrandName: "Acme Group", primaryOutcome: "Faster" }))
      .toThrow("only the field being resolved");
    expect(session.answers.publicBrandName).toBe("Acme Operations");
  });

  it("refuses a resolution for a field that is not in conflict, and an empty client wording", async () => {
    const session = await conflicted_();
    expect(() => resolveClientQuestionnaireConflict(
      session, { fieldId: "primaryOutcome", choice: "keep_saved", rawAnswer: "ok" }, DETECTED_AT,
    )).toThrow("no unresolved conflict");
    expect(() => resolveClientQuestionnaireConflict(
      session, { fieldId: "publicBrandName", choice: "keep_saved", rawAnswer: "  " }, DETECTED_AT,
    )).toThrow("Record what the client chose");
  });

  it("rejects a document value that would break a rule spanning its prompt", async () => {
    // The client confirmed 20-300 employees; a brief claiming a 500 minimum must not be adoptable.
    const answered = answeredThrough("revenue_relevance");
    expect(answered.answers.employeeMinimum).toBe(20);
    expect(answered.answers.employeeMaximum).toBe(300);
    const session = await withConflict(answered, {
      field_id: "employeeMinimum",
      saved_value: 20,
      document_value: 500,
      raw: "500-900",
    });

    expect(() => resolveClientQuestionnaireConflict(
      session,
      { fieldId: "employeeMinimum", choice: "use_document", rawAnswer: "Use the brief" },
      DETECTED_AT,
    )).toThrow("Employee minimum cannot exceed employee maximum.");
    expect(session.answers.employeeMinimum).toBe(20);
  });

  it("carries an outstanding conflict through answering and skipping other prompts", async () => {
    // Regression: both helpers rebuilt the session as an explicit literal and dropped the field,
    // which silently discarded the conflict before the client was ever asked about it.
    const conflicted = await conflicted_();
    expect(conflicted.pendingConflicts).toHaveLength(1);

    const answered = answerClientQuestionnairePrompt(
      conflicted,
      "sender_identity",
      { senderFullName: "Alex Morgan", senderRole: "Founder" },
      "Alex Morgan, Founder",
      DETECTED_AT,
    );
    expect(answered.pendingConflicts).toEqual(conflicted.pendingConflicts);

    const skippable: ClientQuestionnaireSession = {
      ...answeredThrough("infrastructure_budget"),
      documents: conflicted.documents,
      pendingConflicts: conflicted.pendingConflicts,
    };
    expect(skipClientQuestionnairePrompt(skippable).pendingConflicts)
      .toEqual(conflicted.pendingConflicts);
  });

  it("blocks completion of an otherwise finished setup while a conflict is outstanding", async () => {
    const finished = answeredThrough();
    expect(nextClientQuestionnairePrompt(finished)).toBeNull();
    // Without a conflict this session generates an intake cleanly.
    expect(() => completeClientQuestionnaire(finished, DETECTED_AT)).not.toThrow();

    const blocked = await withConflict(finished, {
      field_id: "publicBrandName",
      saved_value: "Example Operations",
      document_value: "Example AI",
      raw: "Example AI",
    });
    expect(() => completeClientQuestionnaire(blocked, DETECTED_AT))
      .toThrow("unresolved conflict: publicBrandName");
  });
});

describe("document facts are saved without confirmation prompts", () => {
  const fixture = resolve("tests/setup/fixtures/documents/techify-offer-export.md");

  async function seeded() {
    const imported = await importQuestionnaireDocument({ filePath: fixture, importedAt: DETECTED_AT });
    return { imported, session: seedClientQuestionnaireFromDocument(createClientQuestionnaireSession(), imported) };
  }

  function promptById(id: string) {
    return CLIENT_QUESTIONNAIRE_PROMPTS.find((entry) => entry.id === id)!;
  }

  it("stores usable document facts as answers", async () => {
    const { session } = await seeded();
    expect(session.answers.publicBrandName).toBe("Northwind Automation");
    expect(session.answers.senderFullName).toBe("Dana Whitfield");
    expect(session.answers.primaryOutcome).toContain("or the build is free");
    expect(session.answers.targetCompanyTypes).toEqual(["b2b saas revops with messy handoffs"]);
    expect(session.answers.targetRegions).toBeUndefined();
  });

  it("keeps imported answers through a checkpoint round trip", async () => {
    const directory = await root();
    const { session } = await seeded();
    await writeQuestionnaireCheckpoint(directory, session, DETECTED_AT);
    const reloaded = await loadQuestionnaireCheckpoint(directory);
    expect(reloaded?.answers.senderFullName).toBe("Dana Whitfield");

    const answered = answerClientQuestionnairePrompt(
      reloaded!, "public_identity", { website: "https://northwind.test" }, "northwind.test", DETECTED_AT);
    const senderAnswered = answerClientQuestionnairePrompt(
      answered, "sender_identity",
      { senderFullName: "Dana Whitfield", senderRole: "Founder" }, "Dana Whitfield, Founder", DETECTED_AT);
    expect(senderAnswered.answers.senderFullName).toBe("Dana Whitfield");
    await clearQuestionnaireCheckpoint(directory);
  });

  it("keeps a conflict in pendingConflicts rather than turning it into a suggestion", async () => {
    const confirmed = answerClientQuestionnairePrompt(
      createClientQuestionnaireSession(), "public_identity",
      { publicBrandName: "Client Chosen Co", website: "https://client-chosen.test" },
      "Client Chosen Co", DETECTED_AT);
    const imported = await importQuestionnaireDocument({ filePath: fixture, importedAt: DETECTED_AT });
    const merged = mergeClientQuestionnaireDocument(confirmed, imported, DETECTED_AT);
    expect(merged.conflicts.map((entry) => entry.field_id)).toEqual(["publicBrandName"]);
    expect(merged.session.answers.publicBrandName).toBe("Client Chosen Co");
    expect(merged.session.answers.senderFullName).toBe("Dana Whitfield");
  });

  it("asks only for fields the document did not supply", async () => {
    const { session } = await seeded();

    const identity = composePromptQuestion(promptById("public_identity"), session);
    expect(identity.askedFields).toEqual(["website"]);
    expect(identity.question).toBe("What is the public website?");
    expect(identity.question).not.toContain("brand name");
    expect(identity.documentContext.join(" ")).toContain('brand name — "Northwind Automation"');

    const sender = composePromptQuestion(promptById("sender_identity"), session);
    expect(sender.askedFields).toEqual(["senderRole"]);
    expect(sender.question).toBe("What is the sender's role or title?");

    const offer = composePromptQuestion(promptById("offer"), session);
    expect(offer.askedFields).toEqual([]);
    expect(offer.documentContext.join(" ")).toContain("what you sell");

    const market = composePromptQuestion(promptById("target_market"), session);
    // Conditional employee fields do not apply until a range is chosen.
    expect(market.askedFields).toEqual(["targetRegions", "employeePreference"]);
  });

  it("asks a document-free prompt exactly as it always did", async () => {
    const { session } = await seeded();
    for (const id of ["claims", "campaign_identity", "schedule"]) {
      const prompt = promptById(id);
      const composed = composePromptQuestion(prompt, session);
      expect(composed.question).toBe(prompt.prompt);
      expect(composed.exampleOrHelp).toBe(prompt.help);
      expect(composed.documentContext).toEqual([]);
    }
    const plain = seedClientQuestionnaireFromDocument(
      createClientQuestionnaireSession(), await brief("Some free prose with nothing recognisable.\n"));
    for (const prompt of CLIENT_QUESTIONNAIRE_PROMPTS) {
      expect(composePromptQuestion(prompt, plain).question).toBe(prompt.prompt);
    }
  });

  it("still requires the client to supply the proof and targeting the document could not give", async () => {
    const { session } = await seeded();
    expect(session.answers.approvedClaims).toBeUndefined();
    expect(session.answers.pendingClaims).toBeUndefined();
    expect(session.answers.prohibitedClaims).toBeUndefined();
    expect(session.answers.targetCompanyTypes).toEqual(["b2b saas revops with messy handoffs"]);
    expect(session.answers.targetRegions).toBeUndefined();
    const missing = missingRequiredClientInformation(session.answers, session.fieldResolutions);
    expect(missing).toContain("approved proof or an explicit none");
    expect(missing).toContain("public website");
  });
});

describe("partially settled prompts", () => {
  function promptById(id: string) {
    return CLIENT_QUESTIONNAIRE_PROMPTS.find((entry) => entry.id === id)!;
  }

  it("stages a valid subset without completing the prompt", () => {
    const staged = stageClientQuestionnairePromptValues(
      createClientQuestionnaireSession(), "target_market",
      { targetRegions: ["United States"], targetCompanyTypes: ["B2B SaaS"], employeePreference: "range",
        employeeMinimum: 50, employeeMaximum: 500 });
    expect(staged.answers.targetRegions).toEqual(["United States"]);
    expect(staged.answers.employeeMaximum).toBe(500);
    // The prompt stays open, reduced to the single unresolved field.
    expect(staged.completedPromptIds).toEqual([]);
    expect(staged.skippedPromptIds).toEqual([]);
    expect(composePromptQuestion(promptById("target_market"), staged).askedFields).toEqual(["employeeBoundary"]);
  });

  it("refuses to stage an invalid value or a field from another prompt", () => {
    const session = createClientQuestionnaireSession();
    expect(() => stageClientQuestionnairePromptValues(session, "target_market", { targetRegions: [] }))
      .toThrow();
    // A field outside the prompt is ignored rather than written.
    const ignored = stageClientQuestionnairePromptValues(session, "target_market", { publicBrandName: "Nope" });
    expect(ignored.answers.publicBrandName).toBeUndefined();
  });

  it("lets a direct staged value replace an imported targeting fact", async () => {
    const imported = await importQuestionnaireDocument({
      filePath: resolve("tests/setup/fixtures/documents/techify-offer-export.md"), importedAt: DETECTED_AT });
    const seeded = seedClientQuestionnaireFromDocument(createClientQuestionnaireSession(), imported);
    const staged = stageClientQuestionnairePromptValues(seeded, "target_market", {
      targetRegions: ["United States"], targetCompanyTypes: ["B2B SaaS"], employeePreference: "range",
      employeeMinimum: 50, employeeMaximum: 500 });
    expect(staged.answers.targetCompanyTypes).toEqual(["B2B SaaS"]);
    // The staged session still validates and round trips through a checkpoint.
    const directory = await root();
    await writeQuestionnaireCheckpoint(directory, staged, DETECTED_AT);
    expect((await loadQuestionnaireCheckpoint(directory))?.answers.employeeMaximum).toBe(500);
    await clearQuestionnaireCheckpoint(directory);
  });

  it("still asks an untouched prompt with its own bundled wording", () => {
    const session = createClientQuestionnaireSession();
    for (const prompt of CLIENT_QUESTIONNAIRE_PROMPTS) {
      const composed = composePromptQuestion(prompt, session);
      expect(composed.question).toBe(prompt.prompt);
      expect(composed.exampleOrHelp).toBe(prompt.help);
    }
  });

  it("uses the prompt's own help when several fields are asked, and the field's help when one is", () => {
    const session = createClientQuestionnaireSession();
    const sender = promptById("sender_identity");
    // Two fields outstanding: the bundled help covers both, so no mismatched example appears.
    expect(composePromptQuestion(sender, session).exampleOrHelp).toBe(sender.help);
    const staged = stageClientQuestionnairePromptValues(session, "sender_identity", { senderFullName: "Alex Morgan" });
    const narrowed = composePromptQuestion(sender, staged);
    expect(narrowed.askedFields).toEqual(["senderRole"]);
    expect(narrowed.question).toBe("What is the sender's role or title?");
    expect(narrowed.exampleOrHelp).toBe("Example: Founder or Account Director");
  });
});
