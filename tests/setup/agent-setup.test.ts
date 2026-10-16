import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_SETUP_COMPLETE_MESSAGE,
  AGENT_SETUP_APPROVAL_PHRASE,
  AGENT_TOOLS_READY_MESSAGE,
  answerAgentSetup,
  approveAgentSetup,
  reviewAgentSetup,
  startOrResumeAgentSetup,
} from "../../scripts/setup/agent.ts";
import {
  answerClientQuestionnairePrompt,
  CLIENT_QUESTIONNAIRE_PROMPTS,
  createClientQuestionnaireSession,
  loadQuestionnaireCheckpoint,
  nextClientQuestionnairePrompt,
  questionnaireCheckpointToken,
  writeQuestionnaireCheckpoint,
  type ClientQuestionnaireSession,
  type QuestionnaireAnswers,
} from "../../scripts/setup/questionnaire/index.ts";
import { createFreshSetupState, inspectSetupState, recordSectionComplete, writeSetupState } from "../../scripts/setup/state.ts";
import { CONVEX_SETUP_SECTION } from "../../scripts/setup/convex/provision.ts";
import { missingRequiredClientInformation } from "../../scripts/setup/questionnaire/interpretation.ts";
import { nestedAnswerShape } from "../../scripts/setup/questionnaire/client-flow.ts";
import { QUESTIONNAIRE_QUESTIONS } from "../../scripts/setup/questionnaire/questions.ts";
import { recommendationsForPrompt } from "../../scripts/setup/questionnaire/recommendations.ts";
import { GENERATED_AT, syntheticAnswers } from "./questionnaire-fixture.ts";
import { normalizeQuestionnaireAnswers } from "../../scripts/setup/questionnaire/schema.ts";
import { createQuestionnaireReview } from "../../scripts/setup/questionnaire/review.ts";

const NPM_CLI = process.env.npm_execpath;
if (!NPM_CLI) throw new Error("npm CLI path is unavailable during the setup CLI tests");
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), "techify-agent-setup-"));
  roots.push(root);
  await mkdir(resolve(root, "scripts/setup"), { recursive: true });
  await writeFile(resolve(root, ".env.example"), "INSTANTLY_API_KEY=<YOUR_VALUE>\n");
  await writeFile(resolve(root, ".nvmrc"), "24\n");
  await writeFile(resolve(root, "scripts/setup/agent-cli.ts"), "// synthetic setup entry\n");
  await writeFile(resolve(root, "package.json"), JSON.stringify({ scripts: {
    "setup:agent": `node ${JSON.stringify(resolve("scripts/setup/agent-cli.ts"))}`,
  } }));
  return root;
}

async function prepareQuestionnaireRoot(): Promise<string> {
  const root = await makeRoot();
  const base = recordSectionComplete(createFreshSetupState(GENERATED_AT), CONVEX_SETUP_SECTION, GENERATED_AT);
  await writeSetupState(root, {
    ...base,
    credentialStatuses: {
      instantly: "validated",
      apify: "validated",
      inbox_insiders: "available_unvalidated",
    },
    completedSections: [
      ...base.completedSections,
      "credential_instantly",
      "credential_apify",
      "credential_inbox_insiders",
    ],
  });
  await writeQuestionnaireCheckpoint(root, createClientQuestionnaireSession(), GENERATED_AT);
  return root;
}

async function prepareToolsReadyRoot(): Promise<string> {
  const root = await makeRoot();
  const base = recordSectionComplete(createFreshSetupState(GENERATED_AT), CONVEX_SETUP_SECTION, GENERATED_AT);
  await writeSetupState(root, {
    ...base,
    credentialStatuses: { instantly: "validated", apify: "validated", inbox_insiders: "available_unvalidated" },
    completedSections: [
      ...base.completedSections,
      "credential_instantly", "credential_apify", "credential_inbox_insiders",
    ],
  });
  return root;
}

function valuesForPrompt(answers: QuestionnaireAnswers, session: ClientQuestionnaireSession) {
  const prompt = nextClientQuestionnairePrompt(session)!;
  return Object.fromEntries(prompt.questionIds
    .filter((id) => answers[id] !== undefined)
    .map((id) => [id, answers[id]]));
}

async function completeDraft(root: string): Promise<ClientQuestionnaireSession> {
  const answers = syntheticAnswers();
  let session = createClientQuestionnaireSession();
  while (nextClientQuestionnairePrompt(session)) {
    const prompt = nextClientQuestionnairePrompt(session)!;
    session = answerClientQuestionnairePrompt(
      session,
      prompt.id,
      valuesForPrompt(answers, session),
      `Synthetic answer for ${prompt.id}`,
      GENERATED_AT,
    );
  }
  await writeQuestionnaireCheckpoint(root, session, GENERATED_AT);
  return session;
}

async function draftUntil(root: string, promptId: string): Promise<ClientQuestionnaireSession> {
  const answers = syntheticAnswers();
  let session = createClientQuestionnaireSession();
  while (nextClientQuestionnairePrompt(session)?.id !== promptId) {
    const prompt = nextClientQuestionnairePrompt(session);
    if (!prompt) throw new Error(`prompt ${promptId} was not found`);
    session = answerClientQuestionnairePrompt(
      session,
      prompt.id,
      valuesForPrompt(answers, session),
      `Synthetic answer for ${prompt.id}`,
      GENERATED_AT,
    );
  }
  await writeQuestionnaireCheckpoint(root, session, GENERATED_AT);
  return session;
}

describe("minimal conversational setup agent bridge", () => {
  it("accepts real piped JSON through the npm CLI under Node 24", async () => {
    expect(process.version).toMatch(/^v24\./);
    const root = await prepareQuestionnaireRoot();
    const started = await startOrResumeAgentSetup({
      repositoryRoot: root,
      nodeVersion: process.version,
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    if (started.status !== "question") throw new Error("expected question");
    const request = {
      promptId: started.question.promptId,
      rawAnswer: "Example Operations\nexample.invalid",
      values: { publicBrandName: "Example Operations", website: "example.invalid" },
      checkpointToken: started.question.checkpointToken,
    };
    const result = spawnSync(process.execPath, [NPM_CLI, "run", "setup:agent", "--", "answer"], {
      cwd: root,
      encoding: "utf8",
      input: JSON.stringify(request),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain('The "path" argument must be of type string');
    expect(result.stdout).toContain('"promptId": "sender_identity"');
    const draft = JSON.parse(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8"));
    expect(draft.session.answers).toMatchObject({
      publicBrandName: "Example Operations",
      website: "https://example.invalid",
    });
  });

  it("starts campaign questions only through the campaign conversation operation", async () => {
    const root = await prepareToolsReadyRoot();
    const waiting = spawnSync(process.execPath, [NPM_CLI, "run", "setup:agent", "--", "start"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(waiting.status, waiting.stderr).toBe(0);
    expect(waiting.stdout).toContain('"status": "tools_ready"');
    expect(waiting.stdout).not.toContain('"status": "question"');

    const started = spawnSync(process.execPath, [NPM_CLI, "run", "setup:agent", "--", "campaign"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(started.status, started.stderr).toBe(0);
    expect(started.stdout).toContain('"status": "question"');
    expect(started.stdout).toContain('"promptId": "public_identity"');
  });

  it("starts safely, keeps credentials first, and exposes one clean question descriptor", async () => {
    const freshRoot = await makeRoot();
    const credentials = await startOrResumeAgentSetup({
      repositoryRoot: freshRoot,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    expect(credentials).toMatchObject({
      status: "credentials_required",
      prepareCommand: "npm run credentials:prepare",
      validationCommand: "npm run setup:agent -- credentials",
    });
    expect(credentials).not.toHaveProperty("welcome");
    expect(credentials).not.toHaveProperty("resumeMessage");
    expect(JSON.stringify(credentials)).not.toContain("Build my campaign from this setup");

    const credentialState = await inspectSetupState(freshRoot);
    if (credentialState.kind !== "incomplete") throw new Error("expected incomplete setup");
    await writeSetupState(freshRoot, {
      ...credentialState.state,
      credentialStatuses: {
        instantly: "validated",
        apify: "validated",
        inbox_insiders: "available_unvalidated",
      },
      completedSections: [
        ...credentialState.state.completedSections,
        "credential_instantly",
        "credential_apify",
        "credential_inbox_insiders",
      ],
    });
    const database = await startOrResumeAgentSetup({
      repositoryRoot: freshRoot,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    expect(database).toMatchObject({
      status: "database_required",
      setupCommand: "npm run setup:agent -- database",
    });
    expect(JSON.stringify(database)).not.toContain("Build my campaign from this setup");

    const deferredDocument = resolve(freshRoot, "client-brief.md");
    await writeFile(deferredDocument, "# Client brief\n\nThis must not be imported before Convex is ready.\n");
    const databaseWithDocument = await startOrResumeAgentSetup({
      repositoryRoot: freshRoot,
      documentPath: deferredDocument,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    expect(databaseWithDocument).toMatchObject({
      status: "database_required",
      documentDeferred: true,
    });
    await expect(readFile(resolve(freshRoot, ".techify/questionnaire-draft.json"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
    await expect(reviewAgentSetup({ repositoryRoot: freshRoot, generatedAt: GENERATED_AT }))
      .rejects.toThrow("Setup is not ready for final review.");
    await expect(approveAgentSetup({
      repositoryRoot: freshRoot,
      reviewToken: "not-used",
      reviewGeneratedAt: GENERATED_AT.toISOString(),
      approvalPhrase: AGENT_SETUP_APPROVAL_PHRASE,
    })).rejects.toThrow("Setup is not ready for final approval.");

    const toolsRoot = await prepareToolsReadyRoot();
    const toolsReady = await startOrResumeAgentSetup({
      repositoryRoot: toolsRoot,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    expect(toolsReady).toMatchObject({ status: "tools_ready", message: AGENT_TOOLS_READY_MESSAGE });
    await expect(readFile(resolve(toolsRoot, ".techify/questionnaire-draft.json"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });

    const campaignStarted = await startOrResumeAgentSetup({
      repositoryRoot: toolsRoot,
      beginCampaign: true,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    expect(campaignStarted).toMatchObject({ status: "question", question: { promptId: "public_identity" } });

    const root = await prepareQuestionnaireRoot();
    const started = await startOrResumeAgentSetup({
      repositoryRoot: root,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    expect(started).toMatchObject({
      status: "question",
      question: {
        section: "YOUR BUSINESS",
        promptId: "public_identity",
        question: "What brand name should people see, and what is your website?",
        helpNote: "If you're unsure, tell me and I'll explain it another way.",
      },
    });
    expect(started).not.toHaveProperty("welcome");
    expect(started).not.toHaveProperty("resumeMessage");
    expect(JSON.stringify(started)).not.toContain("Build my campaign from this setup");
    if (started.status !== "question") throw new Error("expected question");
    expect(started.question).not.toHaveProperty("heading");
  });

  it("keeps topic labels internal and never returns chat banners", () => {
    expect(new Set(CLIENT_QUESTIONNAIRE_PROMPTS.map((prompt) => prompt.section)).size).toBe(10);
    for (const prompt of CLIENT_QUESTIONNAIRE_PROMPTS) {
      expect(prompt.help).not.toContain(prompt.prompt);
      expect(prompt.help).not.toBe(prompt.prompt);
    }
  });

  it("does not save help or pause text as a business answer", async () => {
    const root = await prepareQuestionnaireRoot();
    const started = await startOrResumeAgentSetup({
      repositoryRoot: root,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    if (started.status !== "question") throw new Error("expected question");
    const before = await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8");
    const help = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "public_identity",
        rawAnswer: "what do you mean?",
        values: { publicBrandName: "what do you mean?", website: "example.invalid" },
        checkpointToken: started.question.checkpointToken,
      },
      now: GENERATED_AT,
    });
    expect(help).toMatchObject({ status: "not_saved", intent: "help" });
    expect(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).toBe(before);

    const control = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "public_identity",
        rawAnswer: "pause for now",
        values: { publicBrandName: "pause for now", website: "example.invalid" },
        checkpointToken: started.question.checkpointToken,
      },
    });
    expect(control).toMatchObject({ status: "not_saved", intent: "pause" });
    expect(control).toMatchObject({
      message: expect.stringContaining("progress is already saved automatically"),
    });
    expect((await inspectSetupState(root)).kind).toBe("incomplete");
  });

  it("checkpoints a clear answer and resumes at the next unfinished prompt", async () => {
    const root = await prepareQuestionnaireRoot();
    const started = await startOrResumeAgentSetup({
      repositoryRoot: root,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    if (started.status !== "question") throw new Error("expected question");
    const answered = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "public_identity",
        rawAnswer: "Example Operations\nexample.invalid",
        values: { publicBrandName: "Example Operations", website: "example.invalid" },
        checkpointToken: started.question.checkpointToken,
      },
      now: GENERATED_AT,
    });
    expect(answered).toMatchObject({ status: "question", question: { promptId: "sender_identity" } });
    const resumed = await startOrResumeAgentSetup({
      repositoryRoot: root,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    expect(resumed).toMatchObject({ status: "question", question: { promptId: "sender_identity" } });
    const draft = JSON.parse(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8"));
    expect(draft.session.answers.website).toBe("https://example.invalid");
    expect(draft.session.rawAnswers).toContainEqual(expect.objectContaining({
      screen_id: "public_identity",
      answer: "Example Operations\nexample.invalid",
    }));
  });

  it("rejects a stale checkpoint token without changing progress", async () => {
    const root = await prepareQuestionnaireRoot();
    await startOrResumeAgentSetup({ repositoryRoot: root, nodeVersion: "v24.0.0", npmVersion: "11.0.0" });
    const before = await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8");
    const stale = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "public_identity",
        rawAnswer: "Example Operations and example.invalid",
        values: { publicBrandName: "Example Operations", website: "example.invalid" },
        checkpointToken: "0".repeat(64),
      },
    });
    // A recoverable refusal that names the real current question, rather than an opaque failure.
    expect(stale).toMatchObject({ status: "not_saved", reason: "stale_question", saved: false });
    expect((stale as { question: { promptId: string } }).question.promptId).toBe("public_identity");
    expect(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).toBe(before);
  });

  it("imports a document locally and retains its raw context", async () => {
    const root = await prepareQuestionnaireRoot();
    const document = resolve(root, "client-notes.txt");
    await writeFile(document, "Brand: Example Operations\nWebsite: example.invalid\n");
    const result = await startOrResumeAgentSetup({
      repositoryRoot: root,
      documentPath: document,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    expect(result.status).toBe("question");
    const draft = JSON.parse(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8"));
    expect(draft.session.documents).toHaveLength(1);
    expect(draft.session.documents[0].extracted_text).toContain("Example Operations");
  });

  it("accepts a business brief after setup has already started, without losing saved progress", async () => {
    const root = await prepareQuestionnaireRoot();
    // 1-2. Setup starts and creates checkpoint progress, exactly as the documented journey does.
    const started = await startOrResumeAgentSetup({
      repositoryRoot: root, nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    });
    expect(started).toMatchObject({ status: "question", question: { promptId: "public_identity" } });
    const draftPath = resolve(root, ".techify/questionnaire-draft.json");
    expect(JSON.parse(await readFile(draftPath, "utf8")).schemaVersion).toBe(1);

    // 3. The client answers the first two questions in their own words.
    let session = await loadQuestionnaireCheckpoint(root);
    await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "public_identity",
        rawAnswer: "We go by Acme Operations, acme-operations.example",
        values: { publicBrandName: "Acme Operations", website: "acme-operations.example" },
        checkpointToken: questionnaireCheckpointToken(session!),
      },
      now: GENERATED_AT,
    });
    session = await loadQuestionnaireCheckpoint(root);
    const beforeImport = questionnaireCheckpointToken(session!);
    await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "sender_identity",
        rawAnswer: "Alex Morgan, Founder",
        values: { senderFullName: "Alex Morgan", senderRole: "Founder" },
        checkpointToken: beforeImport,
      },
      now: GENERATED_AT,
    });

    // 4-6. The client drops in the Techify brief. This is the call that used to throw.
    const document = resolve(root, "techify-brief.md");
    await writeFile(document, [
      "# Techify business brief",
      "Brand: Acme AI",
      "Offer: A managed onboarding service for new operations teams.",
      "Outcome: A documented onboarding plan within thirty days.",
      "CTA: Reply and I will send the onboarding checklist.",
      "",
    ].join("\n"));
    const imported = await startOrResumeAgentSetup({
      repositoryRoot: root, documentPath: document,
      nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    });

    // The disagreement is put back to the client rather than silently applied.
    expect(imported).toMatchObject({
      status: "conflict",
      conflict: {
        fieldId: "publicBrandName",
        promptId: "conflict:publicBrandName",
        savedValue: "Acme Operations",
        documentValue: "Acme AI",
        documentFileName: "techify-brief.md",
        remainingConflicts: 1,
      },
      documentImport: { fileName: "techify-brief.md", conflictFields: ["publicBrandName"] },
    });
    expect((imported as { conflict: { question: string } }).conflict.question)
      .toContain("Which one is correct?");

    // Saved progress is intact and nothing was overwritten.
    const afterImport = JSON.parse(await readFile(draftPath, "utf8")).session;
    expect(afterImport.answers.publicBrandName).toBe("Acme Operations");
    expect(afterImport.completedPromptIds).toEqual(
      expect.arrayContaining(["public_identity", "sender_identity"]));
    expect(afterImport.rawAnswers.find((entry: { screen_id: string }) =>
      entry.screen_id === "public_identity").source).toBe("direct");
    expect(afterImport.documents).toHaveLength(1);
    // Facts for questions the client had not reached were taken from the brief.
    expect(afterImport.answers.offerDescription).toContain("managed onboarding service");
    expect(questionnaireCheckpointToken(afterImport)).not.toBe(beforeImport);

    // 7. The client settles the conflict, and setup resumes past the auto-answered prompts.
    const resumed = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        rawAnswer: "Acme Operations is right, the brief is out of date",
        values: {},
        conflictFieldId: "publicBrandName",
        conflictChoice: "keep_saved",
        checkpointToken: questionnaireCheckpointToken(afterImport),
      },
      now: GENERATED_AT,
    });
    expect(resumed).toMatchObject({ status: "question" });
    expect((resumed as { question: { promptId: string } }).question.promptId)
      .not.toBe("public_identity");
    const settled = await loadQuestionnaireCheckpoint(root);
    expect(settled).not.toHaveProperty("pendingConflicts");
    expect(settled!.answers.publicBrandName).toBe("Acme Operations");
  });

  it("keeps a stale answer from being saved across a document import", async () => {
    const root = await prepareQuestionnaireRoot();
    const session = await draftUntil(root, "offer");
    const staleToken = questionnaireCheckpointToken(session);
    const document = resolve(root, "brief.md");
    await writeFile(document, "Brand: Acme AI\n");
    await startOrResumeAgentSetup({
      repositoryRoot: root, documentPath: document,
      nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    });
    const before = await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8");

    const staleAfterImport = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "offer",
        rawAnswer: "A planning service",
        values: { offerDescription: "A planning service", primaryOutcome: "A plan" },
        checkpointToken: staleToken,
      },
    });
    expect(staleAfterImport).toMatchObject({ status: "not_saved", reason: "stale_question", saved: false });
    expect(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).toBe(before);
  });

  it("re-attaching the same brief changes nothing", async () => {
    const root = await prepareQuestionnaireRoot();
    await draftUntil(root, "offer");
    const document = resolve(root, "brief.md");
    await writeFile(document, "Brand: Acme AI\n");
    const options = {
      repositoryRoot: root, documentPath: document,
      nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    };
    await startOrResumeAgentSetup(options);
    const draftPath = resolve(root, ".techify/questionnaire-draft.json");
    const after = await readFile(draftPath, "utf8");

    const again = await startOrResumeAgentSetup(options);
    expect(again).toMatchObject({ documentImport: { alreadyImported: true } });
    expect(await readFile(draftPath, "utf8")).toBe(after);
  });

  it("does not silently swallow a brief supplied before credentials are handled", async () => {
    const root = await makeRoot();
    const document = resolve(root, "brief.md");
    await writeFile(document, "Brand: Acme AI\n");
    const result = await startOrResumeAgentSetup({
      repositoryRoot: root, documentPath: document,
      nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    });
    expect(result).toMatchObject({ status: "credentials_required", documentDeferred: true });
    await expect(readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).rejects.toThrow();
  });

  it("refuses the final review while a conflict is unresolved", async () => {
    const root = await prepareQuestionnaireRoot();
    await completeDraft(root);
    const document = resolve(root, "brief.md");
    await writeFile(document, "Brand: Totally Different Brand\n");
    const imported = await startOrResumeAgentSetup({
      repositoryRoot: root, documentPath: document,
      nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    });
    expect(imported).toMatchObject({ status: "conflict" });

    const review = await reviewAgentSetup({ repositoryRoot: root, generatedAt: GENERATED_AT });
    expect(review).toMatchObject({ status: "incomplete", conflict: { fieldId: "publicBrandName" } });
    expect(review.status).not.toBe("final_review");
  });

  it("uses deterministic revenue normalization instead of trusting an agent's numeric guess", async () => {
    const root = await prepareQuestionnaireRoot();
    const session = await draftUntil(root, "revenue_target");
    const result = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "revenue_target",
        rawAnswer: "100-200k",
        values: {
          revenueMinimumUsd: 100,
          revenueMaximumUsd: 200,
          revenueBoundary: "hard",
        },
        checkpointToken: questionnaireCheckpointToken(session),
      },
      now: GENERATED_AT,
    });
    expect(result).toMatchObject({ status: "question", question: { promptId: "company_exclusions" } });
    const draft = JSON.parse(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8"));
    expect(draft.session.answers).toMatchObject({
      revenueMinimumUsd: 100_000,
      revenueMaximumUsd: 200_000,
      revenueBoundary: "approximate",
    });
    expect(draft.session.rawAnswers).toContainEqual(expect.objectContaining({ answer: "100-200k" }));
  });

  it("exposes constrained values and safely advances the exact human target answer", async () => {
    const root = await prepareQuestionnaireRoot();
    const session = await draftUntil(root, "target_market");
    const started = await startOrResumeAgentSetup({
      repositoryRoot: root,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    if (started.status !== "question") throw new Error("expected target-market question");
    expect(started.question.promptId).toBe("target_market");
    expect(started.question.constraints).toEqual(expect.arrayContaining([
      expect.objectContaining({
        field: "employeePreference",
        allowedValues: ["range", "no_preference"],
      }),
      expect.objectContaining({
        field: "employeeBoundary",
        allowedValues: ["hard", "approximate"],
        meanings: expect.objectContaining({
          approximate: expect.stringContaining("rough guide"),
          hard: expect.stringContaining("excluded"),
        }),
      }),
    ]));

    const raw = [
      "doctors and dentists in the usa. regular sized ones, that have between 2-5",
      "rotating reception staff. i assume total staff, including doctors, would be max 20",
      "minimum 10",
    ].join("\n");
    const result = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "target_market",
        rawAnswer: raw,
        values: {
          targetRegions: ["United States"],
          targetCompanyTypes: ["doctors", "dentists"],
          employeePreference: "range",
          employeeMinimum: 10,
          employeeMaximum: 20,
          employeeBoundary: "approximate",
        },
        checkpointToken: questionnaireCheckpointToken(session),
      },
      now: GENERATED_AT,
    });
    expect(result).toMatchObject({ status: "question", question: { promptId: "revenue_relevance" } });
    expect(JSON.stringify(result)).not.toMatch(/unsupported answer|internal error/i);
    const draft = JSON.parse(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8"));
    expect(draft.session.answers).toMatchObject({
      targetRegions: ["United States"],
      targetCompanyTypes: [
        "Medical practices with 2-5 rotating reception staff",
        "Dental practices with 2-5 rotating reception staff",
      ],
      employeePreference: "range",
      employeeMinimum: 10,
      employeeMaximum: 20,
      employeeBoundary: "approximate",
    });
    expect(JSON.stringify(draft.session.answers)).not.toContain("inclusive");
    expect(draft.session.rawAnswers).toContainEqual(expect.objectContaining({
      screen_id: "target_market",
      answer: raw,
    }));
  });

  it("returns a focused clarification for an unsupported constrained value without saving", async () => {
    const root = await prepareQuestionnaireRoot();
    const session = await draftUntil(root, "target_market");
    const before = await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8");
    const result = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "target_market",
        rawAnswer: "doctors and dentists in the usa. regular sized ones, that have between 2-5\nrotating reception staff. i assume total staff, including doctors, would be max 20\nminimum 10",
        values: {
          targetRegions: ["United States"],
          targetCompanyTypes: ["Accounting firms"],
          employeePreference: "range",
          employeeMinimum: 10,
          employeeMaximum: 20,
          employeeBoundary: "inclusive" as QuestionnaireAnswers["employeeBoundary"],
        },
        checkpointToken: questionnaireCheckpointToken(session),
      },
      now: GENERATED_AT,
    });
    expect(result).toMatchObject({ status: "clarification_required" });
    expect(JSON.stringify(result)).toContain("rough guide");
    expect(JSON.stringify(result)).not.toMatch(/internal error/i);
    expect(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).toBe(before);
  });

  it("returns a normal clarification when a client value cannot be normalized", async () => {
    const root = await prepareQuestionnaireRoot();
    const started = await startOrResumeAgentSetup({
      repositoryRoot: root,
      nodeVersion: "v24.0.0",
      npmVersion: "11.0.0",
      now: GENERATED_AT,
    });
    if (started.status !== "question") throw new Error("expected public-identity question");
    const before = await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8");
    const result = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "public_identity",
        rawAnswer: "Example Operations and not a website",
        values: { publicBrandName: "Example Operations", website: "not a website" },
        checkpointToken: started.question.checkpointToken,
      },
      now: GENERATED_AT,
    });
    expect(result).toMatchObject({
      status: "clarification_required",
      question: { promptId: "public_identity" },
    });
    expect(JSON.stringify(result)).not.toMatch(/internal error/i);
    expect(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).toBe(before);
  });

  it("requires review and exact approval before returning the build handoff", async () => {
    const root = await prepareQuestionnaireRoot();
    const session = await completeDraft(root);
    const reviewed = await reviewAgentSetup({ repositoryRoot: root, generatedAt: GENERATED_AT });
    expect(reviewed).toMatchObject({
      status: "final_review",
      approvalPhrase: AGENT_SETUP_APPROVAL_PHRASE,
    });
    expect(reviewed).not.toHaveProperty("title");
    expect(reviewed).not.toHaveProperty("heading");
    expect(JSON.stringify(reviewed)).not.toContain("Build my campaign from this setup");
    await expect(approveAgentSetup({
      repositoryRoot: root,
      reviewToken: String(reviewed.reviewToken),
      reviewGeneratedAt: String(reviewed.reviewGeneratedAt),
      approvalPhrase: "Looks good",
    })).rejects.toThrow("has not clearly confirmed the campaign summary");
    expect(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).toBeTruthy();

    const approved = await approveAgentSetup({
      repositoryRoot: root,
      reviewToken: String(reviewed.reviewToken),
      reviewGeneratedAt: String(reviewed.reviewGeneratedAt),
      approvalPhrase: AGENT_SETUP_APPROVAL_PHRASE,
    });
    expect(approved.message).toBe(AGENT_SETUP_COMPLETE_MESSAGE);
    expect(approved.message).not.toContain("====");
    expect((await inspectSetupState(root)).kind).toBe("complete");
    await expect(readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const config = JSON.parse(await readFile(resolve(root, "techify.config.json"), "utf8"));
    expect(Object.values(config.authorizations)).toEqual([false, false, false, false, false]);
    const intake = JSON.parse(await readFile(resolve(root, "scripts/campaigns/example-readiness-outreach/intake.json"), "utf8"));
    expect(await readFile(resolve(root, "scripts/campaigns/example-readiness-outreach/campaign-brief.md"), "utf8"))
      .toContain("# Example Readiness Outreach");
    expect(intake.outreach).toMatchObject({
      tracking_authorized: false,
      lead_upload_authorized: false,
      campaign_activation_authorized: false,
      sending_authorized: false,
      automatic_winner_selection_authorized: false,
      stop_on_reply: true,
    });
    expect(questionnaireCheckpointToken(session)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("shows an old-to-new draft edit before applying it", async () => {
    const root = await prepareQuestionnaireRoot();
    const session = await completeDraft(root);
    const first = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        rawAnswer: "updated-example.invalid",
        values: { website: "updated-example.invalid" },
        checkpointToken: questionnaireCheckpointToken(session),
        editFieldId: "website",
      },
      now: GENERATED_AT,
    }) as Record<string, unknown>;
    expect(first).toMatchObject({ status: "edit_confirmation_required" });
    expect(first.changes).toEqual([{
      questionId: "website",
      oldValue: "https://example.invalid",
      newValue: "https://updated-example.invalid",
    }]);
    const applied = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        rawAnswer: "updated-example.invalid",
        values: { website: "updated-example.invalid" },
        checkpointToken: questionnaireCheckpointToken(session),
        editFieldId: "website",
        editConfirmationToken: String(first.confirmationToken),
      },
      now: GENERATED_AT,
    });
    expect(applied).toMatchObject({ status: "ready_for_review" });
    expect(JSON.stringify(applied)).not.toContain("Build my campaign from this setup");
  });
});

describe("Techify brief import through the agent bridge", () => {
  const fixture = resolve("tests/setup/fixtures/documents/techify-offer-export.md");

  async function startWithBrief() {
    const root = await prepareQuestionnaireRoot();
    const document = resolve(root, "techify-offer-export.md");
    await writeFile(document, await readFile(fixture, "utf8"));
    const started = await startOrResumeAgentSetup({
      repositoryRoot: root, documentPath: document,
      nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    });
    return { root, started };
  }

  async function currentToken(root: string) {
    return questionnaireCheckpointToken((await loadQuestionnaireCheckpoint(root))!);
  }

  it("asks only for the website once the brief has supplied the brand name", async () => {
    const { root, started } = await startWithBrief();
    expect(started).toMatchObject({ status: "question", question: { promptId: "public_identity" } });
    const question = (started as { question: Record<string, unknown> }).question;
    expect(question.question).toBe("What is the public website?");
    expect(String(question.question)).not.toContain("brand name");
    expect(question.fields).toEqual(["website"]);
    expect((question.documentContext as string[]).join(" ")).toContain('brand name — "Northwind Automation"');

    const answered = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "public_identity", rawAnswer: "northwind.test",
        values: { website: "northwind.test" }, checkpointToken: await currentToken(root),
      },
      now: GENERATED_AT,
    });
    const session = await loadQuestionnaireCheckpoint(root);
    // The document value stands; answering the rest of the bundle did not disturb it.
    expect(session!.answers.publicBrandName).toBe("Northwind Automation");
    expect(session!.answers.website).toBe("https://northwind.test");
    expect(answered).toMatchObject({ status: "question", question: { promptId: "sender_identity" } });
  });

  it("uses the sender name from the document and asks only for the missing role", async () => {
    const { root } = await startWithBrief();
    await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "public_identity", rawAnswer: "northwind.test",
        values: { website: "northwind.test" }, checkpointToken: await currentToken(root),
      },
      now: GENERATED_AT,
    });
    const sender = await startOrResumeAgentSetup({
      repositoryRoot: root, nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    });
    const question = (sender as { question: Record<string, unknown> }).question;
    expect(question.promptId).toBe("sender_identity");
    expect(question.question).toBe("What is the sender's role or title?");
    expect((await loadQuestionnaireCheckpoint(root))!.answers.senderFullName).toBe("Dana Whitfield");

    const accepted = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "sender_identity", rawAnswer: "Yes, Dana is the sender. She is the Founder.",
        values: { senderRole: "Founder" },
        checkpointToken: await currentToken(root),
      },
      now: GENERATED_AT,
    });
    expect(accepted).toMatchObject({ status: "question" });
    const session = await loadQuestionnaireCheckpoint(root);
    expect(session!.answers.senderFullName).toBe("Dana Whitfield");
    expect(session!.answers.senderRole).toBe("Founder");
    expect(session!.fieldResolutions.find((entry) => entry.field_id === "senderFullName")?.status)
      .not.toBe("ambiguous");
  });

  it("lets the client reject the candidate, and never turns the document's own author into the sender", async () => {
    const { root } = await startWithBrief();
    await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "public_identity", rawAnswer: "northwind.test",
        values: { website: "northwind.test" }, checkpointToken: await currentToken(root),
      },
      now: GENERATED_AT,
    });
    await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "sender_identity", rawAnswer: "No, it should be Robin Vale, Head of Revenue.",
        values: { senderFullName: "Robin Vale", senderRole: "Head of Revenue" },
        checkpointToken: await currentToken(root),
      },
      now: GENERATED_AT,
    });
    const session = await loadQuestionnaireCheckpoint(root);
    expect(session!.answers.senderFullName).toBe("Robin Vale");
    expect(session!.answers.senderFullName).not.toBe("Dana Whitfield");
    expect(session!.answers.senderFullName).not.toBe("Techify AI");
    expect(session!.answers.publicBrandName).not.toBe("Techify AI");
  });

  it("uses document targeting facts without asking the client to confirm them", async () => {
    const { root } = await startWithBrief();
    for (const request of [
      { promptId: "public_identity", rawAnswer: "northwind.test", values: { website: "northwind.test" } },
      {
        promptId: "sender_identity", rawAnswer: "Dana Whitfield, Founder",
        values: { senderRole: "Founder" },
      },
    ]) {
      await answerAgentSetup({
        repositoryRoot: root,
        request: { ...request, checkpointToken: await currentToken(root) } as never,
        now: GENERATED_AT,
      });
    }
    const market = await startOrResumeAgentSetup({
      repositoryRoot: root, nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    });
    const question = (market as { question: Record<string, unknown> }).question;
    // The cta prompt was satisfied entirely by the brief, so it was never asked.
    expect(question.promptId).toBe("target_market");
    expect(String(question.question)).toContain("Where should target companies be located?");
    expect(String(question.question)).not.toContain("What types of companies are a fit?");

    const targeting = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "target_market",
        rawAnswer: "United States B2B SaaS companies, and size does not matter",
        values: { employeePreference: "no_preference" }, checkpointToken: await currentToken(root),
      },
      now: GENERATED_AT,
    });
    expect(targeting).toMatchObject({ status: "question" });
    const session = await loadQuestionnaireCheckpoint(root);
    expect(session!.answers.targetRegions).toEqual(["United States"]);
    expect(session!.answers.targetCompanyTypes).toEqual(["b2b saas revops with messy handoffs"]);
    expect(session!.answers.desiredCta).toBe("Book your Free Pipeline Leak Scan");
    // The guarantee wording never became an approved claim.
    expect(session!.answers.approvedClaims).toBeUndefined();
    expect(session!.answers.prohibitedClaims).toBeUndefined();
  });
});

describe("multi-part targeting answers settle instead of looping", () => {
  async function atTargetMarket() {
    const root = await prepareQuestionnaireRoot();
    await startOrResumeAgentSetup({
      repositoryRoot: root, nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    });
    const token = async () => questionnaireCheckpointToken((await loadQuestionnaireCheckpoint(root))!);
    for (const [promptId, values, rawAnswer] of [
      ["public_identity", { publicBrandName: "Example AI", website: "example-ai.test" }, "Example AI, example-ai.test"],
      ["sender_identity", { senderFullName: "Alex Morgan", senderRole: "Founder" }, "Alex Morgan, Founder"],
      ["offer", { offerDescription: "AI follow-up systems", primaryOutcome: "Faster follow-up" }, "AI follow-up systems"],
      ["cta", { desiredCta: "Reply for the checklist" }, "Reply for the checklist"],
    ] as Array<[string, Partial<QuestionnaireAnswers>, string]>) {
      await answerAgentSetup({
        repositoryRoot: root,
        request: { promptId, rawAnswer, values, checkpointToken: await token() },
        now: GENERATED_AT,
      });
    }
    return { root, token };
  }

  it("keeps the settled targeting when it has to ask about the employee boundary", async () => {
    const { root, token } = await atTargetMarket();
    const asked = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "target_market",
        rawAnswer: "United States, B2B SaaS companies, 50-500 employees",
        values: {}, checkpointToken: await token(),
      },
      now: GENERATED_AT,
    });
    expect(asked).toMatchObject({ status: "clarification_required" });
    // Everything the client just settled survives, which is what the follow-up answer attaches to.
    const session = await loadQuestionnaireCheckpoint(root);
    expect(session!.answers.targetRegions).toEqual(["United States"]);
    expect(session!.answers.employeePreference).toBe("range");
    expect(session!.answers.employeeMinimum).toBe(50);
    expect(session!.answers.employeeMaximum).toBe(500);
    expect(session!.answers.employeeBoundary).toBeUndefined();
    expect(session!.completedPromptIds).not.toContain("target_market");
    // Nothing is claimed as saved that was not saved.
    expect(String((asked as { message: string }).message)).not.toContain("Nothing was saved");
  });

  it("saves region, company type, and employee range as separate structured targeting fields", async () => {
    const { root, token } = await atTargetMarket();
    await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "target_market",
        rawAnswer: "United States, B2B SaaS companies, 50-500 employees",
        values: {}, checkpointToken: await token(),
      },
      now: GENERATED_AT,
    });
    const session = await loadQuestionnaireCheckpoint(root);
    expect(session!.answers.targetRegions).toEqual(["United States"]);
    expect(session!.answers.targetCompanyTypes).toEqual(["B2B SaaS companies"]);
    expect(session!.answers.employeePreference).toBe("range");
    expect(session!.answers.employeeMinimum).toBe(50);
    expect(session!.answers.employeeMaximum).toBe(500);
    // The size and the region live in their own fields, never folded into the company type.
    const companyTypes = JSON.stringify(session!.answers.targetCompanyTypes);
    expect(companyTypes).not.toContain("50");
    expect(companyTypes).not.toContain("employees");
    expect(companyTypes).not.toMatch(/United States/i);
  });

  it("settles the boundary clarification on a rough-guide answer instead of repeating it", async () => {
    const { root, token } = await atTargetMarket();
    await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "target_market",
        rawAnswer: "United States, B2B SaaS companies, 50-500 employees",
        values: {}, checkpointToken: await token(),
      },
      now: GENERATED_AT,
    });
    const settled = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "target_market", rawAnswer: "rough guide",
        values: { employeeBoundary: "approximate" }, checkpointToken: await token(),
      },
      now: GENERATED_AT,
    });
    expect(settled).toMatchObject({ status: "question" });
    expect((settled as { question: { promptId: string } }).question.promptId).not.toBe("target_market");
    const session = await loadQuestionnaireCheckpoint(root);
    // The whole structured targeting state, with the boundary the follow-up supplied.
    expect(session!.answers.employeeBoundary).toBe("approximate");
    expect(session!.answers.targetRegions).toEqual(["United States"]);
    expect(session!.answers.targetCompanyTypes).toEqual(["B2B SaaS companies"]);
    expect(session!.answers.employeePreference).toBe("range");
    expect(session!.answers.employeeMinimum).toBe(50);
    expect(session!.answers.employeeMaximum).toBe(500);
    expect(session!.completedPromptIds).toContain("target_market");
  });

  it("asks only the outstanding boundary, not the targeting the client already gave", async () => {
    const { root, token } = await atTargetMarket();
    const asked = await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "target_market",
        rawAnswer: "United States, B2B SaaS companies, 50-500 employees",
        values: {}, checkpointToken: await token(),
      },
      now: GENERATED_AT,
    });
    const question = (asked as { question: Record<string, unknown> }).question;
    expect(question.fields).toEqual(["employeeBoundary"]);
    expect(question.question).toBe("How closely should we follow the employee range?");
    expect(question.exampleOrHelp).toBe("Choose a rough guide or a strict limit.");
    const rendered = `${question.question} ${question.exampleOrHelp} ${(question.documentContext as string[]).join(" ")}`;
    for (const alreadyAnswered of [
      "What kind of companies do you want to reach?",
      "United States and English-speaking markets",
      "b2b saas revops with messy handoffs",
      "Where should target companies be located?",
      "What types of companies are a fit?",
    ]) {
      expect(rendered).not.toContain(alreadyAnswered);
    }
  });

  it("asks for the sender name and role together, without a mismatched example", async () => {
    const root = await prepareQuestionnaireRoot();
    const started = await startOrResumeAgentSetup({
      repositoryRoot: root, nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    });
    await answerAgentSetup({
      repositoryRoot: root,
      request: {
        promptId: "public_identity", rawAnswer: "Example AI, example-ai.test",
        values: { publicBrandName: "Example AI", website: "example-ai.test" },
        checkpointToken: questionnaireCheckpointToken((await loadQuestionnaireCheckpoint(root))!),
      },
      now: GENERATED_AT,
    });
    const sender = await startOrResumeAgentSetup({
      repositoryRoot: root, nodeVersion: "v24.0.0", npmVersion: "11.0.0", now: GENERATED_AT,
    });
    const question = (sender as { question: Record<string, unknown> }).question;
    expect(question.promptId).toBe("sender_identity");
    expect(question.exampleOrHelp)
      .toBe("Use the real first and last name people should see, plus the sender's role or title. Example: Alex Morgan, Founder.");
    // The old wording paired a name instruction with a job-title example.
    expect(question.exampleOrHelp).not.toBe("Use the real first and last name people should see. Example: Founder or Account Director");
    expect(String(question.exampleOrHelp).match(/Example:/g)).toHaveLength(1);
    expect(started).toBeTruthy();
  });
});

describe("setup survives real restarts between separate agent invocations", () => {
  /** Every step runs the real CLI in its own process, so nothing can share an in-memory session. */
  function cli(root: string, args: string[], input?: string) {
    const result = spawnSync(process.execPath, [NPM_CLI, "run", "setup:agent", "--", ...args], {
      cwd: root, encoding: "utf8", ...(input === undefined ? {} : { input }),
    });
    return result;
  }

  function jsonOf(stdout: string): Record<string, any> {
    const start = stdout.indexOf("{");
    if (start < 0) throw new Error(`no JSON in CLI output: ${stdout}`);
    return JSON.parse(stdout.slice(start));
  }

  function ok(root: string, args: string[], input?: string): Record<string, any> {
    const result = cli(root, args, input);
    expect(result.status, `stderr: ${result.stderr}`).toBe(0);
    return jsonOf(result.stdout);
  }

  /** Reads the persisted checkpoint straight from disk, never from a live object. */
  async function onDisk(root: string) {
    const raw = await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8");
    return JSON.parse(raw).session;
  }

  async function answer(root: string, promptId: string, rawAnswer: string, values: Record<string, unknown>,
    extra: Record<string, unknown> = {}) {
    const current = ok(root, ["start"]);
    return ok(root, ["answer"], JSON.stringify({
      promptId, rawAnswer, values, ...extra,
      checkpointToken: current.question.checkpointToken,
    }));
  }

  it("keeps the brief, the answers, and the position across restarts", async () => {
    const root = await prepareQuestionnaireRoot();
    const brief = resolve(root, "techify-brief.md");
    await writeFile(brief, await readFile(resolve("tests/setup/fixtures/documents/techify-offer-export.md"), "utf8"));

    // A. start fresh, in its own process.
    const started = ok(root, ["start"]);
    expect(started.question.promptId).toBe("public_identity");
    expect(started.savedDocuments).toEqual([]);
    expect(started.completedPromptIds).toEqual([]);

    // B. import the brief, in another process.
    const imported = ok(root, ["start", "--document", brief]);
    expect(imported.documentImport.fileName).toBe("techify-brief.md");
    expect(imported.savedDocuments).toEqual(["techify-brief.md"]);
    let disk = await onDisk(root);
    expect(disk.documents.map((entry: any) => entry.file_name)).toEqual(["techify-brief.md"]);
    expect(disk.answers.publicBrandName).toBe("Northwind Automation");

    // C. answer the one field the brief did not supply.
    await answer(root, "public_identity", "northwind.test", { website: "northwind.test" });

    // D/E. a brand new invocation reads only what is on disk.
    disk = await onDisk(root);
    expect(disk.answers.website).toBe("https://northwind.test");
    const resumed = ok(root, ["start"]);

    // F. everything survived, and setup moved on rather than restarting.
    expect(resumed.savedDocuments).toEqual(["techify-brief.md"]);
    expect(resumed.completedPromptIds).toContain("public_identity");
    expect(resumed.question.promptId).toBe("sender_identity");
    expect(resumed.question.promptId).not.toBe("public_identity");
    expect(resumed.savedAnswerCount).toBeGreaterThan(0);

    // G. provide the one sender detail the document did not contain, then restart again.
    await answer(root, "sender_identity", "Yes, Dana is the sender and she is the Founder.",
      { senderRole: "Founder" });
    // H/I.
    const afterSender = ok(root, ["start"]);
    disk = await onDisk(root);
    expect(disk.answers.senderFullName).toBe("Dana Whitfield");
    expect(disk.answers.senderRole).toBe("Founder");
    expect(disk.completedPromptIds).toContain("sender_identity");
    expect(afterSender.question.promptId).not.toBe("sender_identity");
  }, 60_000);

  it("keeps a partly settled targeting answer across a restart before the boundary is known", async () => {
    const root = await prepareQuestionnaireRoot();
    for (const [promptId, rawAnswer, values] of [
      ["public_identity", "Example AI, example-ai.test", { publicBrandName: "Example AI", website: "example-ai.test" }],
      ["sender_identity", "Alex Morgan, Founder", { senderFullName: "Alex Morgan", senderRole: "Founder" }],
      ["offer", "AI follow-up systems", { offerDescription: "AI follow-up systems", primaryOutcome: "Faster follow-up" }],
      ["cta", "Reply for the checklist", { desiredCta: "Reply for the checklist" }],
    ] as Array<[string, string, Record<string, unknown>]>) {
      await answer(root, promptId, rawAnswer, values);
    }

    // J. the multi-part targeting answer, which needs one more thing before it can complete.
    const asked = await answer(root, "target_market",
      "United States, B2B SaaS companies, 50-500 employees", {});
    expect(asked.status).toBe("clarification_required");

    // K/L. restart before answering the boundary: the settled part is on disk, not in memory.
    const disk = await onDisk(root);
    expect(disk.answers.targetRegions).toEqual(["United States"]);
    expect(disk.answers.targetCompanyTypes).toEqual(["B2B SaaS companies"]);
    expect(disk.answers.employeePreference).toBe("range");
    expect(disk.answers.employeeMinimum).toBe(50);
    expect(disk.answers.employeeMaximum).toBe(500);
    expect(disk.answers.employeeBoundary).toBeUndefined();
    expect(disk.completedPromptIds).not.toContain("target_market");

    const resumed = ok(root, ["start"]);
    expect(resumed.question.promptId).toBe("target_market");
    expect(resumed.question.fields).toEqual(["employeeBoundary"]);
    expect(resumed.question.question).toBe("How closely should we follow the employee range?");

    // M. answer the boundary in yet another process.
    await answer(root, "target_market", "rough guide", { employeeBoundary: "approximate" });

    // N. restart once more and confirm the prompt is genuinely complete on disk.
    const after = await onDisk(root);
    expect(after.answers.employeeBoundary).toBe("approximate");
    expect(after.answers.targetRegions).toEqual(["United States"]);
    expect(after.answers.targetCompanyTypes).toEqual(["B2B SaaS companies"]);
    expect(after.completedPromptIds).toContain("target_market");
    expect(ok(root, ["start"]).question.promptId).not.toBe("target_market");
  }, 60_000);

  it("refuses an answer aimed at the wrong question and says where setup actually is", async () => {
    const root = await prepareQuestionnaireRoot();
    const started = ok(root, ["start"]);
    // An answer for a later prompt, written against a session that never reached it.
    const result = cli(root, ["answer"], JSON.stringify({
      promptId: "target_market", rawAnswer: "United States, B2B SaaS companies",
      values: { targetRegions: ["United States"] },
      checkpointToken: started.question.checkpointToken,
    }));
    expect(result.status, result.stderr).toBe(0);
    const response = jsonOf(result.stdout);
    expect(response.status).toBe("not_saved");
    expect(response.reason).toBe("not_current_question");
    expect(response.saved).toBe(false);
    // The engine states the real position instead of failing opaquely.
    expect(response.question.promptId).toBe("public_identity");
    const disk = await onDisk(root);
    expect(disk.answers.targetRegions).toBeUndefined();
    expect(disk.completedPromptIds).toEqual([]);
  }, 60_000);

  it("refuses a stale answer and never reports it as saved", async () => {
    const root = await prepareQuestionnaireRoot();
    const started = ok(root, ["start"]);
    const stale = started.question.checkpointToken;
    await answer(root, "public_identity", "Example AI, example-ai.test",
      { publicBrandName: "Example AI", website: "example-ai.test" });
    const result = cli(root, ["answer"], JSON.stringify({
      promptId: "public_identity", rawAnswer: "Something else",
      values: { publicBrandName: "Overwritten" }, checkpointToken: stale,
    }));
    expect(result.status, result.stderr).toBe(0);
    const response = jsonOf(result.stdout);
    expect(response.status).toBe("not_saved");
    expect(response.reason).toBe("stale_question");
    expect(response.saved).toBe(false);
    const disk = await onDisk(root);
    expect(disk.answers.publicBrandName).toBe("Example AI");
  }, 60_000);
});

describe("a client with no approved proof yet can finish the claims question", () => {
  function cliRun(root: string, args: string[], input?: string) {
    return spawnSync(process.execPath, [NPM_CLI, "run", "setup:agent", "--", ...args], {
      cwd: root, encoding: "utf8", ...(input === undefined ? {} : { input }),
    });
  }
  function parse(stdout: string): Record<string, any> {
    const at = stdout.indexOf("{");
    if (at < 0) throw new Error(`no JSON in CLI output: ${stdout}`);
    return JSON.parse(stdout.slice(at));
  }
  function okRun(root: string, args: string[], input?: string): Record<string, any> {
    const result = cliRun(root, args, input);
    expect(result.status, `stderr: ${result.stderr}`).toBe(0);
    return parse(result.stdout);
  }
  async function draft(root: string) {
    return JSON.parse(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).session;
  }
  async function reply(root: string, promptId: string, rawAnswer: string, values: Record<string, unknown>,
    extra: Record<string, unknown> = {}) {
    const now = okRun(root, ["start"]);
    return okRun(root, ["answer"], JSON.stringify({
      promptId, rawAnswer, values, ...extra, checkpointToken: now.question.checkpointToken,
    }));
  }

  /** Walks a real imported-brief session up to the claims question, one process per step. */
  async function atClaims(root: string) {
    const brief = resolve(root, "techify-brief.md");
    await writeFile(brief, await readFile(resolve("tests/setup/fixtures/documents/techify-offer-export.md"), "utf8"));
    okRun(root, ["start", "--document", brief]);
    for (const [promptId, rawAnswer, values, extra] of [
      ["public_identity", "northwind.test", { website: "northwind.test" }, {}],
      ["sender_identity", "Yes, Dana, Founder", { senderRole: "Founder" }, {}],
      ["target_market", "United States, B2B SaaS companies, 50-500 employees", {}, {}],
      ["target_market", "rough guide", { employeeBoundary: "approximate" }, {}],
      ["revenue_relevance", "no preference", { revenueRelevant: false }, {}],
      ["company_exclusions", "none", { companyExclusions: [] },
        { resolutionStatusByField: { companyExclusions: "explicitly_none" } }],
      ["buyers", "Founders and CEOs", { buyerRoleCategories: ["Founder", "CEO"] }, {}],
      ["qualification", "no other rules", { qualificationConditions: [] },
        { resolutionStatusByField: { qualificationConditions: "explicitly_none" } }],
      ["contact_policy", "yes, and leave earlier contacts out",
        { multipleContactsPerCompany: true, priorContactPolicy: "suppress" }, {}],
    ] as Array<[string, string, Record<string, unknown>, Record<string, unknown>]>) {
      await reply(root, promptId, rawAnswer, values, extra);
    }
    return okRun(root, ["start"]);
  }

  const NO_PROOF = {
    values: { approvedClaims: [], pendingClaims: [], prohibitedClaims: [] },
    extra: { resolutionStatusByField: {
      approvedClaims: "explicitly_none", pendingClaims: "explicitly_none", prohibitedClaims: "explicitly_none",
    } },
  };

  it("saves an explicit no-approved-proof answer and keeps it across a restart", async () => {
    const root = await prepareQuestionnaireRoot();
    // A/B. real progress, persisted, parked on the claims question.
    const parked = await atClaims(root);
    expect(parked.question.promptId).toBe("claims");
    expect(parked.savedDocuments).toEqual(["techify-brief.md"]);
    expect(parked.savedAnswerCount).toBeGreaterThan(15);

    // C. the client says they have no approved proof yet.
    const answered = await reply(root, "claims", "no approved proof yet", NO_PROOF.values, NO_PROOF.extra);
    expect(answered.status).toBe("question");
    expect(answered.question.promptId).not.toBe("claims");

    // D/E. a brand new process reads only what is on disk.
    const disk = await draft(root);
    expect(disk.answers.approvedClaims).toEqual([]);
    expect(disk.answers.pendingClaims).toEqual([]);
    expect(disk.answers.prohibitedClaims).toEqual([]);
    expect(disk.completedPromptIds).toContain("claims");
    // Absence is recorded as a decision, not as an unanswered field.
    for (const field of ["approvedClaims", "pendingClaims", "prohibitedClaims"]) {
      expect(disk.fieldResolutions.find((entry: any) => entry.field_id === field)?.status)
        .toBe("explicitly_none");
    }
    // Nothing was invented from the brief's guarantee or scorecard wording.
    expect(JSON.stringify(disk.answers.approvedClaims)).not.toContain("build is free");

    // F. setup moves on rather than re-asking, and the earlier answers survive.
    const resumed = okRun(root, ["start"]);
    expect(resumed.status).toBe("question");
    expect(resumed.question.promptId).not.toBe("claims");
    expect(resumed.completedPromptIds).toContain("claims");
    expect(resumed.savedDocuments).toEqual(["techify-brief.md"]);
    const stillNeeded = missingRequiredClientInformation(disk.answers, disk.fieldResolutions);
    expect(stillNeeded.join(" ")).not.toContain("approved proof");
  }, 120_000);

  it("keeps setup resumable after a malformed claims answer", async () => {
    const root = await prepareQuestionnaireRoot();
    const parked = await atClaims(root);
    expect(parked.question.promptId).toBe("claims");
    const before = await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8");

    for (const values of [
      { approvedClaims: [{ claim: "" }] },
      { approvedClaims: "no approved proof yet" },
      { approvedClaims: [{ claim: "ok", bogus: 1 }] },
    ] as Array<Record<string, unknown>>) {
      const refused = await reply(root, "claims", "no approved proof yet", values);
      // Refused as a business clarification, never as an opaque failure.
      expect(refused.status).toBe("clarification_required");
      expect(JSON.stringify(refused)).not.toContain('"status": "error"');
      // No partial or malformed claims state is written.
      expect(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).toBe(before);
      // One rejected answer never makes setup impossible to resume.
      const resumed = okRun(root, ["start"]);
      expect(resumed.status).toBe("question");
      expect(resumed.question.promptId).toBe("claims");
    }

    // The valid answer still works afterwards.
    const accepted = await reply(root, "claims", "no approved proof yet", NO_PROOF.values, NO_PROOF.extra);
    expect(accepted.status).toBe("question");
    expect((await draft(root)).completedPromptIds).toContain("claims");
  }, 120_000);

  it("never leaves a required field present but empty in the saved answers", async () => {
    const root = await prepareQuestionnaireRoot();
    await atClaims(root);
    await reply(root, "claims", "no approved proof yet", NO_PROOF.values, NO_PROOF.extra);
    // personalization_mode auto-advances here; it used to write an undefined-valued key that JSON
    // dropped on the way to disk, so the saved file looked healthy while every later run threw.
    const disk = await draft(root);
    expect(Object.prototype.hasOwnProperty.call(disk.answers, "prospectSpecificProvenanceAccepted")).toBe(false);
    for (const [field, value] of Object.entries(disk.answers)) {
      expect(value, `${field} is present but undefined`).not.toBeUndefined();
    }
    // Proves the loaded session validates, which is what previously failed.
    expect(okRun(root, ["start"]).status).toBe("question");
  }, 120_000);
});

describe("a plain-language sequence answer is submittable", () => {
  function cliSeq(root: string, args: string[], input?: string) {
    return spawnSync(process.execPath, [NPM_CLI, "run", "setup:agent", "--", ...args], {
      cwd: root, encoding: "utf8", ...(input === undefined ? {} : { input }),
    });
  }
  function jsonSeq(stdout: string): Record<string, any> {
    const at = stdout.indexOf("{");
    if (at < 0) throw new Error(`no JSON in CLI output: ${stdout}`);
    return JSON.parse(stdout.slice(at));
  }
  function okSeq(root: string, args: string[], input?: string): Record<string, any> {
    const result = cliSeq(root, args, input);
    expect(result.status, `stderr: ${result.stderr}`).toBe(0);
    return jsonSeq(result.stdout);
  }
  async function diskSeq(root: string) {
    return JSON.parse(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).session;
  }
  async function send(root: string, promptId: string, rawAnswer: string, values: Record<string, unknown>) {
    const current = okSeq(root, ["start"]);
    return okSeq(root, ["answer"], JSON.stringify({
      promptId, rawAnswer, values, checkpointToken: current.question.checkpointToken,
    }));
  }
  /** Drives a real session to the sequence question through the CLI. */
  async function atSequence(root: string) {
    await draftUntil(root, "sequence");
    return okSeq(root, ["start"]);
  }

  const CLIENT_WORDING = "I want 2 emails, one initial one introducing the offer and then a follow up";
  const TWO_STEPS = {
    sequenceSteps: [
      { purpose: "Introduce the offer", delayDays: 0 },
      { purpose: "Follow up", delayDays: 3 },
    ],
  };

  it("publishes the exact item shape so no property has to be guessed", async () => {
    const root = await prepareQuestionnaireRoot();
    const parked = await atSequence(root);
    expect(parked.question.promptId).toBe("sequence");
    const shape = (parked.question.itemShapes as Array<Record<string, any>>)
      .find((entry) => entry.field === "sequenceSteps");
    expect(shape).toBeDefined();
    // Exactly the properties the validator accepts, and nothing else.
    expect(shape!.requiredProperties).toEqual(["purpose", "delayDays"]);
    expect(shape!.optionalProperties).toEqual([]);
    expect(shape!.notes.join(" ")).toContain("first step must be 0");
    // The published shape is the same declaration the engine validates against.
    expect(shape!.requiredProperties).toEqual([...nestedAnswerShape("sequenceSteps")!.required]);
  });

  it("saves the two-email answer, keeps it across a restart, and moves on", async () => {
    const root = await prepareQuestionnaireRoot();
    await atSequence(root);
    const saved = await send(root, "sequence", CLIENT_WORDING, TWO_STEPS);
    expect(saved.status).toBe("question");
    expect(saved.question.promptId).not.toBe("sequence");

    const disk = await diskSeq(root);
    expect(disk.answers.sequenceSteps).toEqual([
      { purpose: "Introduce the offer", delayDays: 0 },
      { purpose: "Follow up", delayDays: 3 },
    ]);
    // Only schema-allowed properties are stored; nothing derived is persisted as input.
    for (const step of disk.answers.sequenceSteps) {
      expect(Object.keys(step).sort()).toEqual(["delayDays", "purpose"]);
    }
    expect(disk.completedPromptIds).toContain("sequence");
    // A/B is a separate question, so answering the sequence never settles it.
    expect(disk.completedPromptIds).not.toContain("ab_testing");
    expect(saved.question.promptId).toBe("ab_testing");
    expect(JSON.stringify(disk.answers)).not.toContain("winner");

    // A brand new process reads the same two steps and the next real question.
    const resumed = okSeq(root, ["start"]);
    expect(resumed.completedPromptIds).toContain("sequence");
    expect(resumed.question.promptId).not.toBe("sequence");
    expect((await diskSeq(root)).answers.sequenceSteps).toHaveLength(2);
  }, 60_000);

  it("refuses a malformed sequence answer without an internal error, and stays resumable", async () => {
    const root = await prepareQuestionnaireRoot();
    await atSequence(root);
    const before = await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8");
    for (const values of [
      // The shapes a caller might previously have guessed.
      { sequenceSteps: [{ position: 1, purpose: "Introduce the offer", day: 0 }] },
      { sequenceSteps: [{ step: 1, purpose: "Introduce", delay: 0 }] },
      // A later step placed first, which the day-0 rule forbids.
      { sequenceSteps: [{ purpose: "Follow up", delayDays: 3 }] },
      {},
    ] as Array<Record<string, unknown>>) {
      const refused = await send(root, "sequence", CLIENT_WORDING, values);
      expect(refused.status).toBe("clarification_required");
      expect(refused.status).not.toBe("error");
      expect(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).toBe(before);
      expect(okSeq(root, ["start"]).question.promptId).toBe("sequence");
    }
    // The message names the properties to use rather than leaving them to be guessed.
    const named = await send(root, "sequence", CLIENT_WORDING,
      { sequenceSteps: [{ position: 1, purpose: "Introduce", day: 0 }] });
    expect(String(named.message)).toContain("purpose, delayDays");
    // The correct answer still works afterwards.
    expect((await send(root, "sequence", CLIENT_WORDING, TWO_STEPS)).status).toBe("question");
  }, 60_000);

  it("keeps the client wording free of unexplained jargon", () => {
    const sequence = CLIENT_QUESTIONNAIRE_PROMPTS.find((entry) => entry.id === "sequence")!;
    const abTesting = QUESTIONNAIRE_QUESTIONS.find((entry) => entry.id === "abTesting")!;
    // The sequence question is about how many emails, not about testing.
    expect(`${sequence.prompt} ${sequence.help}`).not.toMatch(/\bA\/B\b|\bvariant/i);
    expect(`${sequence.prompt} ${sequence.help}`).not.toContain("starter version");
    expect(sequence.help).toContain("Any reply stops the automated emails");
    // The A/B question explains itself instead of relying on the word "version".
    expect(abTesting.prompt).toMatch(/two different wordings/i);
    expect(abTesting.help).toMatch(/optional/i);
    expect(abTesting.help).not.toMatch(/automatic winner/i);
    expect(abTesting.help).toMatch(/you choose any winner yourself/i);
    const recommendation = recommendationsForPrompt("sequence", {});
    expect(JSON.stringify(recommendation)).not.toContain("starter version");
    expect(JSON.stringify(recommendation)).not.toMatch(/\bone version\b/i);
  });
});

describe("A/B testing is an explicit client choice", () => {
  function cliAb(root: string, args: string[], input?: string) {
    return spawnSync(process.execPath, [NPM_CLI, "run", "setup:agent", "--", ...args], {
      cwd: root, encoding: "utf8", ...(input === undefined ? {} : { input }),
    });
  }
  function okAb(root: string, args: string[], input?: string): Record<string, any> {
    const result = cliAb(root, args, input);
    expect(result.status, `stderr: ${result.stderr}`).toBe(0);
    const at = result.stdout.indexOf("{");
    return JSON.parse(result.stdout.slice(at));
  }
  async function diskAb(root: string) {
    return JSON.parse(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).session;
  }
  async function answerAb(root: string, choice: boolean) {
    const current = okAb(root, ["start"]);
    expect(current.question.promptId).toBe("ab_testing");
    return okAb(root, ["answer"], JSON.stringify({
      promptId: "ab_testing", rawAnswer: choice ? "yes please" : "no thanks",
      values: { abTesting: choice }, checkpointToken: current.question.checkpointToken,
    }));
  }

  it("asks the client instead of silently keeping the fallback", async () => {
    const root = await prepareQuestionnaireRoot();
    await draftUntil(root, "ab_testing");
    const asked = okAb(root, ["start"]);
    expect(asked.question.promptId).toBe("ab_testing");
    // The field still holds its safe fallback, yet is reported as outstanding.
    expect((await diskAb(root)).answers.abTesting).toBe(false);
    expect(asked.question.missingFields).toEqual(["abTesting"]);
    expect(asked.question.fields).toEqual(["abTesting"]);
    expect(asked.question.constraints).toEqual([
      expect.objectContaining({ field: "abTesting", allowedValues: [true, false] }),
    ]);
    // Plain wording, and none of the internal vocabulary.
    expect(asked.question.question).toBe(
      "Would you like to test two different wordings of the same email to see which gets more replies?");
    expect(`${asked.question.question} ${asked.question.exampleOrHelp}`)
      .not.toMatch(/variant|spintax|schema|winner selection|A\/B/i);
    expect(asked.question.exampleOrHelp).toMatch(/optional/i);
    expect(asked.question.exampleOrHelp).toMatch(/does not send anything/i);
  }, 60_000);

  it("saves no as false and yes as true, and keeps the answer across a restart", async () => {
    for (const choice of [false, true]) {
      const root = await prepareQuestionnaireRoot();
      await draftUntil(root, "ab_testing");
      const moved = await answerAb(root, choice);
      expect(moved.question.promptId).not.toBe("ab_testing");

      const disk = await diskAb(root);
      expect(disk.answers.abTesting).toBe(choice);
      expect(disk.completedPromptIds).toContain("ab_testing");
      // Recorded as the client's own decision, not as an untouched fallback.
      expect(disk.fieldResolutions.find((entry: any) => entry.field_id === "abTesting"))
        .toMatchObject({ status: "confirmed", source: "direct" });

      // A separate process reads the same choice and does not re-ask.
      const resumed = okAb(root, ["start"]);
      expect(resumed.completedPromptIds).toContain("ab_testing");
      expect(resumed.question.promptId).not.toBe("ab_testing");
      expect((await diskAb(root)).answers.abTesting).toBe(choice);
    }
  }, 120_000);

  it("keeps the sequence independent of the A/B choice", async () => {
    const root = await prepareQuestionnaireRoot();
    await draftUntil(root, "sequence");
    const sequencePrompt = okAb(root, ["start"]);
    // The sequence question is only about how many emails.
    expect(sequencePrompt.question.fields).toEqual(["sequenceSteps"]);
    expect(`${sequencePrompt.question.question} ${sequencePrompt.question.exampleOrHelp}`)
      .not.toMatch(/wording of the same email|A\/B|variant/i);
    okAb(root, ["answer"], JSON.stringify({
      promptId: "sequence", rawAnswer: "two emails, an intro and a follow up",
      values: { sequenceSteps: [
        { purpose: "Introduce the offer", delayDays: 0 },
        { purpose: "Follow up", delayDays: 3 },
      ] },
      checkpointToken: sequencePrompt.question.checkpointToken,
    }));
    // Answering the sequence never settles the A/B decision.
    const afterSequence = await diskAb(root);
    expect(afterSequence.answers.sequenceSteps).toHaveLength(2);
    expect(afterSequence.completedPromptIds).not.toContain("ab_testing");
    await answerAb(root, true);
    // Choosing A/B never alters the configured steps.
    const afterAb = await diskAb(root);
    expect(afterAb.answers.sequenceSteps).toEqual(afterSequence.answers.sequenceSteps);
  }, 60_000);

  it("shows the choice in the final review and never authorizes automatic winner selection", () => {
    for (const choice of [false, true]) {
      const intake = normalizeQuestionnaireAnswers(syntheticAnswers({ abTesting: choice }), GENERATED_AT);
      expect(intake.outreach.ab_testing).toBe(choice);
      // The product decision is structural and independent of the client's answer.
      expect(intake.outreach.automatic_winner_selection_authorized).toBe(false);
      expect(intake.outreach.sending_authorized).toBe(false);
      expect(intake.outreach.campaign_activation_authorized).toBe(false);
      const review = createQuestionnaireReview(syntheticAnswers({ abTesting: choice }), GENERATED_AT)
        .sections.flatMap(({ items }) => items).join("\n");
      expect(review).toContain("Test two wordings of the same email:");
      expect(review).toContain(choice ? "Yes, on the emails you set up" : "No, one wording per email");
      expect(review).not.toContain("Starter versions per email");
      if (choice) expect(review).toContain("no winner is picked automatically");
    }
  });
});

describe("personalization is an explicit client choice", () => {
  function cliP(root: string, args: string[], input?: string) {
    return spawnSync(process.execPath, [NPM_CLI, "run", "setup:agent", "--", ...args], {
      cwd: root, encoding: "utf8", ...(input === undefined ? {} : { input }),
    });
  }
  function okP(root: string, args: string[], input?: string): Record<string, any> {
    const result = cliP(root, args, input);
    expect(result.status, `stderr: ${result.stderr}`).toBe(0);
    return JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
  }
  async function diskP(root: string) {
    return JSON.parse(await readFile(resolve(root, ".techify/questionnaire-draft.json"), "utf8")).session;
  }
  async function choose(root: string, mode: string, extra: Record<string, unknown> = {}) {
    const current = okP(root, ["start"]);
    expect(current.question.promptId).toBe("personalization_mode");
    return okP(root, ["answer"], JSON.stringify({
      promptId: "personalization_mode", rawAnswer: `client chose ${mode}`,
      values: { personalizationMode: mode, ...extra }, checkpointToken: current.question.checkpointToken,
    }));
  }

  it("asks the client rather than settling the fallback silently", async () => {
    const root = await prepareQuestionnaireRoot();
    await draftUntil(root, "personalization_mode");
    const asked = okP(root, ["start"]);
    expect(asked.question.promptId).toBe("personalization_mode");
    // The field holds its safe fallback yet is still reported as outstanding.
    expect((await diskP(root)).answers.personalizationMode).toBe("disabled");
    expect(asked.question.missingFields).toEqual(["personalizationMode"]);
    // Plain wording, with every option explained from what the pipeline actually does.
    expect(asked.question.question).toBe(
      "Should each email include a tailored line, or use the same wording for everyone?");
    expect(asked.question.question).not.toMatch(/personalization|category.level|prospect.specific/i);
    const meanings = (asked.question.constraints as Array<Record<string, any>>)
      .find((entry) => entry.field === "personalizationMode")!.meanings;
    expect(Object.keys(meanings)).toEqual(["disabled", "category_level", "prospect_specific"]);
    expect(meanings.prospect_specific).toMatch(/whole-group sentence is used whenever it is not/);
  }, 60_000);

  it("persists each supported choice, and asks for the group sentence only when one is needed", async () => {
    for (const [mode, extra, followUp] of [
      ["disabled", {}, false],
      ["category_level", {}, true],
      ["prospect_specific", {}, true],
    ] as Array<[string, Record<string, unknown>, boolean]>) {
      const root = await prepareQuestionnaireRoot();
      await draftUntil(root, "personalization_mode");
      const moved = await choose(root, mode, extra);
      const disk = await diskP(root);
      expect(disk.answers.personalizationMode).toBe(mode);
      // Recorded as the client's own decision, not carried in from a default or a document.
      expect(disk.fieldResolutions.find((entry: any) => entry.field_id === "personalizationMode"))
        .toMatchObject({ status: "confirmed", source: "direct" });
      expect(disk.completedPromptIds.filter((id: string) => id === "personalization_mode")).toHaveLength(1);
      // The provenance safety rule is derived, never asked.
      expect(disk.answers.prospectSpecificProvenanceAccepted)
        .toBe(mode === "prospect_specific" ? true : undefined);
      expect(moved.question.promptId).toBe(followUp ? "personalization_details" : "campaign_identity");

      // A separate process keeps the decision and does not re-ask.
      const resumed = okP(root, ["start"]);
      expect(resumed.question.promptId).not.toBe("personalization_mode");
      expect((await diskP(root)).answers.personalizationMode).toBe(mode);
    }
  }, 120_000);

  it("asks once when an old checkpoint holds only the fallback, then leaves it settled", async () => {
    const root = await prepareQuestionnaireRoot();
    let session = await draftUntil(root, "personalization_mode");
    // Reproduce the old shape: the prompt completed while the value came from the engine default,
    // so its resolution records anything other than the client's own answer.
    session = {
      ...session,
      completedPromptIds: [...session.completedPromptIds, "personalization_mode"],
      fieldResolutions: [...session.fieldResolutions,
        { field_id: "personalizationMode", status: "confirmed", source: "default" as const }],
    } as typeof session;
    await writeQuestionnaireCheckpoint(root, session, GENERATED_AT);

    // Reopened once, with every other saved answer untouched.
    const reopened = okP(root, ["start"]);
    expect(reopened.question.promptId).toBe("personalization_mode");
    const before = await diskP(root);
    await choose(root, "category_level");
    const after = await diskP(root);
    expect(after.answers.personalizationMode).toBe("category_level");
    expect(after.fieldResolutions.find((entry: any) => entry.field_id === "personalizationMode"))
      .toMatchObject({ source: "direct" });
    // Recorded once, not twice, and nothing else was disturbed.
    expect(after.completedPromptIds.filter((id: string) => id === "personalization_mode")).toHaveLength(1);
    expect(after.answers.publicBrandName).toBe(before.answers.publicBrandName);
    expect(after.answers.sequenceSteps).toEqual(before.answers.sequenceSteps);
    // Settled now: a further restart does not ask again.
    expect(okP(root, ["start"]).question?.promptId).not.toBe("personalization_mode");
  }, 60_000);

  it("shows the confirmed choice in the final review and changes nothing downstream", () => {
    for (const [mode, expected] of [
      ["disabled", "None, every recipient gets the same wording"],
      ["category_level", "One sentence that is true of your whole target group"],
      ["prospect_specific", "A checked detail about the specific company when one is available"],
    ] as Array<[string, string]>) {
      const answers = syntheticAnswers({
        personalizationMode: mode as never,
        ...(mode === "prospect_specific" ? { prospectSpecificProvenanceAccepted: true } : {}),
      });
      const intake = normalizeQuestionnaireAnswers(answers, GENERATED_AT);
      expect(intake.personalization.mode).toBe(mode);
      const review = createQuestionnaireReview(answers, GENERATED_AT)
        .sections.flatMap(({ items }) => items).join("\n");
      expect(review).toContain(`Tailored line in each email: ${expected}`);
      expect(review).not.toContain("Email tailoring:");
      // This choice never widens any downstream permission.
      expect(intake.outreach.lead_upload_authorized).toBe(false);
      expect(intake.outreach.campaign_activation_authorized).toBe(false);
      expect(intake.outreach.sending_authorized).toBe(false);
      expect(intake.outreach.automatic_winner_selection_authorized).toBe(false);
      expect(intake.infrastructure_planning.spending_authorized).toBe(false);
      expect(intake.infrastructure_planning.purchasing_authorized).toBe(false);
      // The offer's guarantee wording stays descriptive and never becomes approved proof.
      expect(intake.claims.approved).toEqual(expect.any(Array));
      expect(JSON.stringify(intake.claims.approved)).not.toContain("build is free");
    }
  });
});
