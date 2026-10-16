import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateQuestionnaireOutputs } from "../../scripts/setup/questionnaire/generate.ts";
import { createQuestionnaireReview } from "../../scripts/setup/questionnaire/review.ts";
import { GENERATED_AT, syntheticAnswers } from "./questionnaire-fixture.ts";

const roots: string[] = [];
const INTERNAL_CLIENT_TERMS = [
  ["P", "IV"].join(""),
  ["PLAN", " MODE"].join(""),
  ["IMPLEMENT", " MODE"].join(""),
  ["Cod", "ex session"].join(""),
];

const VENDOR_LOCK_IN = /must use (?:Claude|Codex)|Claude-only|Codex-only|Claude Code is required|requires Claude Code/i;
const CLIENT_APPROVAL_GATES = [
  "spending",
  "purchases",
  "lead uploads",
  "campaign activation",
  "sending",
];

function expectNoInternalClientTerms(value: string): void {
  for (const term of INTERNAL_CLIENT_TERMS) expect(value.toLowerCase()).not.toContain(term.toLowerCase());
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), "techify-agent-handoff-test-"));
  roots.push(root);
  return root;
}

describe("vendor-neutral AI-agent handoff", () => {
  it("uses one shared guide and keeps compatibility files pointer-only", async () => {
    const agents = (await readFile(resolve("AGENTS.md"), "utf8")).replace(/\r\n?/g, "\n");
    const readme = (await readFile(resolve("README.md"), "utf8")).replace(/\r\n?/g, "\n");
    const sop = (await readFile(resolve("docs/client-setup.md"), "utf8")).replace(/\r\n?/g, "\n");
    const claude = (await readFile(resolve("CLAUDE.md"), "utf8")).replace(/\r\n?/g, "\n");

    expect(agents).toContain("When the user asks to connect their tools or prepare the project");
    expect(agents).not.toMatch(/\bclients?\b/i);
    expect(agents).toContain("Can you help me connect my tools and prepare this project?");
    expect(sop).toContain("Can you help me connect my tools and prepare this project?");
    expect(agents).toContain("npm run setup:agent -- start");
    expect(agents).toContain("npm run setup:agent -- answer");
    expect(agents).not.toContain("npm run setup:agent -- pause");
    expect(agents).toContain("npm run setup:agent -- review");
    expect(agents).toContain("npm run setup:agent -- approve");
    expect(agents).toContain("Returning to unfinished work");
    expect(agents).toContain("There is no pause or resume ritual");
    expect(agents).toContain("When the user wants to build their campaign");
    expect(agents).toContain("npm run setup:agent -- campaign");
    expect(agents).toContain("It must return `tools_ready`");
    expect(agents).toContain("prepareCommand");
    expect(agents).toContain("validationCommand");
    expect(agents.indexOf("connect Railway before starting Convex"))
      .toBeLessThan(agents.indexOf("the bridge returns `database_required`"));
    expect(agents).toContain("Do not create a service, apply infrastructure, deploy, or add variables during Part 3");
    expect(agents).toContain("Do not submit help or control text as an answer");
    expect(agents).toContain("do not begin downstream campaign work");
    expect(agents).toContain("Setup guidance mode");
    expect(agents).toContain("Correct a local environment, path, shell, package-manager, permission, or compatibility issue");
    expect(agents).toContain("Make a small repository compatibility correction only when the cause is verified");
    expect(agents).toContain("do not ask a business question in Part 3");
    expect(agents).toContain("Stop and involve Techify only when a fix would change campaign behavior");
    expect(agents).toContain("Do not ask the user to choose a developer or debugging mode");
    expect(agents).toContain("Never bypass validation, invent progress");
    // Copy approval is its own gate: shown to the client, recorded, and required before readiness.
    expect(agents).toContain("Email copy is approved by the user");
    expect(agents).toContain("an earlier approval never covers changed copy");
    expect(agents).toContain("emits `LAUNCH READINESS: PASS` only when the operational gates and the exact current copy approval both pass");
    expect(agents).toContain("Never treat setup approval or launch approval as copy approval");
    expect(agents).toContain("| Outbound copy |");
    // Copy is approved before infrastructure, and only a written record may be called approval.
    expect(agents).toContain("before** any sending infrastructure is quoted, purchased or provisioned");
    expect(agents).toContain("npm run campaign:copy");
    // The copy artifact must be written in the shape the parser reads, and proven to parse.
    expect(agents).toContain("exact canonical layout given in `skills/cold-email-copywriting/references/sequence-contract.md`");
    expect(agents).toContain("nothing at all after the last email");
    expect(agents).toContain("Never say copy has been generated, written or completed until the product has parsed it");
    expect(agents).toContain("do not change approved wording to get a file to parse");
    expect(agents).toContain("only after a successful `approve` result");
    // Still evidence-bound, but the evidence is read, not recited to the client.
    expect(agents).toContain("Do not paste the record, the fingerprint, the filename or the command output");
    expect(agents).toContain("Never infer approval from your own prose");
    expect(agents).toContain("never hand-written and never under another name");
    // The runtime config is generated through the product path, never improvised around it.
    expect(agents).toContain("npm run campaign:config");
    expect(agents).toContain("never write a differently named substitute such as `campaign-config.json`");
    expect(agents).toContain("Do not hand-author a runtime config to work around incomplete infrastructure");
    expect(agents).toContain("tell the user what is missing in the real world");
    expect(agents).toContain("Every one is a real observed fact. Do not fill one in, estimate it");
    // "Warmup minimum complete." is routed to the combined evaluator, never a Convex-only result.
    expect(agents).toContain("pipeline/src/launch-readiness.ts");
    expect(agents).toContain("evaluateLaunchReadinessForCampaign");
    expect(agents).toContain("A Convex-only result is half an answer");
    expect(agents).toContain("Do not write either heading by hand");
    expect(agents).toContain("This setup phase covers repository and tool preparation only.");
    expect(agents).toContain("The campaign conversation below may create or edit intended campaign artifacts");
    expect(agents).toContain("Tell the user that `.env` is ready in the editor");
    expect(agents).toContain("Do not open or read `.env` after the user enters the values");
    expect(agents).toContain("Read source only when diagnosing a verified technical failure");
    expect(agents).toContain("user answer → one answer command → engine response → next question");
    expect(agents).toContain("Do not read raw status text, JSON, or a canned welcome message to the user");
    expect(agents).toContain("Read the current prompt descriptor's `constraints`");
    expect(agents).toContain("Use those exact values and property names only");
    // A field answered as a list of objects publishes its own shape, so nothing is guessed.
    expect(agents).toContain("`constraints` and `itemShapes`");
    expect(agents).toContain("invent a property such as `position` or `day`");
    expect(agents).toContain("Never guess or manufacture an enum name such as `inclusive`");
    expect(agents).toContain("A `clarification_required` response is a normal business clarification, not a technical failure");
    expect(agents).toContain("Use one foreground invocation with JSON connected to standard input from the start");
    expect(agents).toContain("do not interpolate the user's wording into a shell command");
    expect(agents).toContain("`npm.cmd run setup:agent -- answer` on Windows");
    expect(agents).toContain("If the one-shot command fails unexpectedly");
    expect(agents).toContain("use the setup recovery order");
    expect(agents).toContain("invite them to drag it into the chat");
    expect(agents).toContain("Techify-generated offer document");
    expect(agents).toContain("Never require a command or fixed reply");
    expect(agents).toContain("manual path entry is a fallback only");
    expect(agents).not.toContain("send me its local path");
    expect(agents).toContain("A document may be attached at any point before the summary");
    expect(agents).toContain("attaching one never discards accepted answers");
    expect(agents).toContain("Never read the document yourself and hand-write answers from it");
    expect(agents).toContain("It does not upload the file to Techify, Instantly, Apify, Inbox Insiders, Railway, or Convex");
    expect(agents).toContain("The coding assistant may send relevant text to the AI service");
    expect(agents).toContain("Do not claim that the file never leaves the computer");
    expect(agents).toContain("A `conflict` response means an imported document disagrees");
    expect(agents).toContain("Nothing has changed and their saved answer still stands");
    expect(agents).toContain("Do not show a banner or the internal choices object");
    expect(agents).toContain("Never choose for the user");
    expect(agents).toContain("Do not print `heading`, separators, internal status labels, or raw descriptors");
    expect(agents).toContain("Do not show a banner or the internal choices object");
    expect(agents).toContain("Confirmed structured facts");
    expect(agents).toContain("client_context.raw_answers");
    expect(agents).toContain("client_context.documents");
    expect(agents).toContain("needs_regeneration");
    expect(agents).toContain("Only `claims.approved` may be used");
    expect(agents).toContain("`claims.pending` is not ready");
    expect(agents).toContain("`claims.prohibited` must never be used");
    expect(readme).toContain("illustrated client setup guide");
    expect(sop).toContain("## Step 44. Authorize Convex");
    expect(sop).toContain("# PART 4 — Build your campaign");
    expect(sop).toContain("I want to build my campaign.");
    expect(sop).not.toContain("Build my campaign from this setup");
    expect(claude).toBe("@AGENTS.md\n");

    for (const clientFile of [agents, readme, claude]) {
      expectNoInternalClientTerms(clientFile);
      expect(clientFile).not.toMatch(/\/Users\/[^/\s]+\//);
    }
    // The README may name an assistant as an example; it must never mandate one.
    expect(sop).toContain(
      "Choose **Antigravity IDE** or **VS Code**. Then click the **Coding IDE** tab above.",
    );
    expect(sop).toContain("Both IDEs follow the same setup. Choose either one.");
    for (const clientFile of [agents, readme]) {
      expect(clientFile).not.toMatch(VENDOR_LOCK_IN);
    }
  });

  it("leads the full safe build and treats warmup completion as review rather than approval", async () => {
    const agents = await readFile(resolve("AGENTS.md"), "utf8");
    const readme = await readFile(resolve("README.md"), "utf8");

    expect(agents).toContain("lead the user through the complete safe campaign build");
    expect(agents).toContain("continue to the next runnable safe stage");
    expect(agents).toContain("without making the user invent a technical prompt");
    expect(agents).toContain("Railway preparation using `RAILWAY.md`");
    expect(agents).toContain("Otherwise, continue the safe build loop automatically");
    expect(agents).toContain("When the user asks for a launch-readiness review");
    expect(agents).toContain("request for a launch-readiness review");
    expect(agents).toContain("Return `PASS`");
    expect(agents).toContain("return `NOT READY`");
    expect(agents).toContain("Keep the Instantly campaign paused throughout the review");
    expect(agents).toContain("does not authorize that call");
    expect(agents).toContain("does not authorize lead upload, activation, or sending");
    const sop = await readFile(resolve("docs/client-setup.md"), "utf8");
    expect(sop).toContain("background sourcing switched off");
    expect(sop).not.toContain("| Variable | Initial value or source |");
    expect(sop).toContain("Yes, let's build it.");
    expect(sop).not.toContain("Build my campaign from this setup");
  });

  it("points to every canonical authorization without copying values into handoff metadata", async () => {
    const root = await temporaryRoot();
    const review = createQuestionnaireReview(syntheticAnswers(), GENERATED_AT);
    const paths = await generateQuestionnaireOutputs({
      repositoryRoot: root,
      review,
      confirmedReviewToken: review.confirmationToken,
      setupComplete: true,
    });
    const config = JSON.parse(await readFile(paths.techifyConfig, "utf8"));
    const intake = JSON.parse(await readFile(paths.intake, "utf8"));
    const metadata = JSON.parse(await readFile(paths.metadata, "utf8"));
    const agents = await readFile(resolve("AGENTS.md"), "utf8");

    expect(config.authorizations).toMatchObject({
      provider_spend: false,
      infrastructure_purchase: false,
      lead_upload_authorized: false,
    });
    expect(intake.infrastructure_planning).toMatchObject({
      spending_authorized: false,
      purchasing_authorized: false,
    });
    expect(intake.outreach).toMatchObject({
      tracking_authorized: false,
      lead_upload_authorized: false,
      campaign_activation_authorized: false,
      sending_authorized: false,
      automatic_winner_selection_authorized: false,
      stop_on_reply: true,
    });
    expect(intake.outreach.lead_upload_authorized).toBe(config.authorizations.lead_upload_authorized);
    for (const name of [
      "provider_spend",
      "infrastructure_purchase",
      "spending_authorized",
      "purchasing_authorized",
      "tracking_authorized",
      "lead_upload_authorized",
      "campaign_activation_authorized",
      "sending_authorized",
      "automatic_winner_selection_authorized",
      "stop_on_reply",
    ]) expect(agents).toContain(name);
    expect(metadata.agent_handoff).toEqual({
      shared_instructions: "AGENTS.md",
      product_config: "techify.config.json",
      setup_state: ".techify/setup-state.json",
      confirmed_intake: "scripts/campaigns/example-readiness-outreach/intake.json",
      campaign_metadata: "scripts/campaigns/example-readiness-outreach/.metadata.json",
      reusable_playbooks_root: "skills",
      authorization_sources: [
        "techify.config.json",
        "scripts/campaigns/example-readiness-outreach/intake.json",
      ],
    });
    await expect(readFile(resolve(root, metadata.agent_handoff.product_config), "utf8")).resolves.toBeTruthy();
    await expect(readFile(resolve(root, metadata.agent_handoff.confirmed_intake), "utf8")).resolves.toBeTruthy();
    await expect(readFile(resolve(root, metadata.agent_handoff.campaign_metadata), "utf8")).resolves.toBeTruthy();
    await expect(readFile(resolve(metadata.agent_handoff.shared_instructions), "utf8")).resolves.toBeTruthy();
    await expect(readFile(resolve(metadata.agent_handoff.reusable_playbooks_root, "cold-email-quickstart/SKILL.md"), "utf8")).resolves.toBeTruthy();
    expect(JSON.stringify(metadata.agent_handoff)).not.toMatch(
      /provider_spend|infrastructure_purchase|authorized|stop_on_reply/i,
    );
  });

  it("references only present, reusable starter playbooks", async () => {
    const agents = await readFile(resolve("AGENTS.md"), "utf8");
    const skillPaths = [...agents.matchAll(/\]\((skills\/[^)]+\/SKILL\.md)\)/g)].map((match) => match[1]);
    expect(skillPaths).toEqual([
      "skills/cold-email-quickstart/SKILL.md",
      "skills/cold-email-strategy/SKILL.md",
      "skills/inbox-insiders/SKILL.md",
      "skills/apify-lead-sourcing/SKILL.md",
      "skills/list-optimize/SKILL.md",
      "skills/email-verification/SKILL.md",
      "skills/cold-email-copywriting/SKILL.md",
      "skills/cold-email-ab-testing/SKILL.md",
      "skills/cold-email-campaign-deploy/SKILL.md",
      "skills/lead-tracking-db/SKILL.md",
    ]);
    for (const path of skillPaths) {
      const skill = await readFile(resolve(path), "utf8");
      expectNoInternalClientTerms(skill);
      expect(skill).not.toMatch(/\/Users\/[^/\s]+\//);
      expect(skill).not.toMatch(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/);
    }
  });

  it("keeps setup guidance vendor-neutral and distinguishes safe reading from external permission", async () => {
    const agents = await readFile(resolve("AGENTS.md"), "utf8");
    const readme = await readFile(resolve("README.md"), "utf8");
    expect(agents).toMatch(/preferred AI coding assistant|AI coding assistant/);
    expect(agents).toContain("Reading project files is not permission to perform an external action");
    expect(agents).toMatch(/credential access/i);
    expect(agents).toMatch(/provider or network calls/i);
    expect(agents).toMatch(/spending|purchases/);
    expect(agents).toMatch(/deployments/);
    expect(agents).toMatch(/lead uploads/);
    expect(agents).toMatch(/campaign activation/);
    expect(agents).toMatch(/sending/);

    // The client README states the same boundaries in non-technical language.
    const sop = await readFile(resolve("docs/client-setup.md"), "utf8");
    expect(readme).toMatch(/coding agent/);
    expect(sop).toContain("Keep keys out of chat");
    for (const approval of CLIENT_APPROVAL_GATES) {
      expect(agents).toMatch(new RegExp(approval.replace(/s$/, "s?"), "i"));
    }
    expect(sop).toContain("Review the listed files");

    for (const text of [agents, readme, sop]) {
      expect(text).not.toMatch(VENDOR_LOCK_IN);
    }
  });
});
