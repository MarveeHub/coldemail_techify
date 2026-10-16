import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateQuestionnaireOutputs,
  IntakeGenerationError,
  type IntakeGenerationFileSystem,
} from "../../scripts/setup/questionnaire/generate.ts";
import { createQuestionnaireReview } from "../../scripts/setup/questionnaire/review.ts";
import { assertValidCampaignIntake } from "../../scripts/setup/questionnaire/schema.ts";
import { GENERATED_AT, syntheticAnswers } from "./questionnaire-fixture.ts";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), "techify-intake-test-"));
  temporaryRoots.push(root);
  return root;
}

function review() {
  return createQuestionnaireReview(syntheticAnswers(), GENERATED_AT);
}

describe("questionnaire intake generation", () => {
  it("atomically creates the exact non-secret starter intake structure", async () => {
    const root = await temporaryRoot();
    const approved = review();
    const paths = await generateQuestionnaireOutputs({
      repositoryRoot: root,
      review: approved,
      confirmedReviewToken: approved.confirmationToken,
    });
    expect(paths.campaignRoot).toBe(resolve(root, "scripts/campaigns/example-readiness-outreach"));
    expect((await readdir(paths.campaignRoot)).sort()).toEqual([
      ".metadata.json", "ab-testing", "campaign-brief.md", "copy", "exports", "intake.json", "leads", "source",
    ]);
    expect(paths.artifactDirectories).toHaveLength(5);
    for (const directory of paths.artifactDirectories) {
      expect((await stat(directory)).isDirectory()).toBe(true);
      expect(await readdir(directory)).toEqual([]);
    }

    const intake = JSON.parse(await readFile(paths.intake, "utf8"));
    assertValidCampaignIntake(intake);
    expect(intake.campaign_slug).toBe("example-readiness-outreach");
    const campaignBrief = await readFile(paths.campaignBrief, "utf8");
    expect(campaignBrief).toContain("# Example Readiness Outreach");
    expect(campaignBrief).toContain("## Your offer");
    expect(campaignBrief).toContain("What you sell:");
    const config = JSON.parse(await readFile(paths.techifyConfig, "utf8"));
    expect(config).toMatchObject({
      schema_version: 1,
      setup_status: "in_progress",
      active_campaign: "example-readiness-outreach",
      environment: "local",
      authorizations: {
        provider_spend: false,
        infrastructure_purchase: false,
        lead_upload_authorized: false,
        campaign_activation: false,
        email_sending: false,
      },
    });
    const metadata = JSON.parse(await readFile(paths.metadata, "utf8"));
    expect(metadata).toMatchObject({
      schema_version: 4,
      campaign_name: "example-readiness-outreach",
      agent_handoff: {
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
      },
      phases: { preflight: { status: "complete" }, quickstart_complete: false },
    });
    expect(JSON.stringify(metadata.agent_handoff)).not.toMatch(
      /provider_spend|infrastructure_purchase|authorized|stop_on_reply/i,
    );
    await expect(readFile(resolve(paths.campaignRoot, "campaign.config.json"), "utf8")).rejects.toThrow();
    const saved = [paths.techifyConfig, paths.intake, paths.metadata]
      .map((path) => readFile(path, "utf8"));
    expect((await Promise.all(saved)).join("\n")).not.toMatch(
      /(?:API_KEY|TOKEN|SECRET|PASSWORD|-----BEGIN|Bearer\s+)/i,
    );
  });

  it("requires confirmation of the exact final review before writing", async () => {
    const root = await temporaryRoot();
    const approved = review();
    await expect(generateQuestionnaireOutputs({
      repositoryRoot: root,
      review: approved,
      confirmedReviewToken: "different-review",
    })).rejects.toThrow("Review the final summary and confirm it");
    await expect(stat(resolve(root, "techify.config.json"))).rejects.toThrow();
    await expect(stat(resolve(root, "scripts/campaigns/example-readiness-outreach"))).rejects.toThrow();
  });

  it("fails on collisions and reruns without changing existing files", async () => {
    const root = await temporaryRoot();
    const first = review();
    const paths = await generateQuestionnaireOutputs({
      repositoryRoot: root, review: first, confirmedReviewToken: first.confirmationToken,
    });
    const before = {
      config: await readFile(paths.techifyConfig, "utf8"),
      intake: await readFile(paths.intake, "utf8"),
      metadata: await readFile(paths.metadata, "utf8"),
    };
    const changed = createQuestionnaireReview(syntheticAnswers({ desiredCta: "Reply yes." }), GENERATED_AT);
    await expect(generateQuestionnaireOutputs({
      repositoryRoot: root, review: changed, confirmedReviewToken: changed.confirmationToken,
    })).rejects.toBeInstanceOf(IntakeGenerationError);
    expect(await readFile(paths.techifyConfig, "utf8")).toBe(before.config);
    expect(await readFile(paths.intake, "utf8")).toBe(before.intake);
    expect(await readFile(paths.metadata, "utf8")).toBe(before.metadata);
  });

  it("allows explicit replacement only while the generated scaffold remains empty", async () => {
    const root = await temporaryRoot();
    const first = review();
    const paths = await generateQuestionnaireOutputs({
      repositoryRoot: root, review: first, confirmedReviewToken: first.confirmationToken,
    });
    const changed = createQuestionnaireReview(syntheticAnswers({ desiredCta: "Reply yes." }), GENERATED_AT);
    await generateQuestionnaireOutputs({
      repositoryRoot: root,
      review: changed,
      confirmedReviewToken: changed.confirmationToken,
      replaceExisting: true,
    });
    expect(JSON.parse(await readFile(paths.intake, "utf8")).offer.desired_cta).toBe("Reply yes.");

    await writeFile(resolve(paths.campaignRoot, "copy/reviewed-copy.md"), "Synthetic later-stage work\n");
    const later = createQuestionnaireReview(syntheticAnswers({ desiredCta: "Reply for details." }), GENERATED_AT);
    await expect(generateQuestionnaireOutputs({
      repositoryRoot: root,
      review: later,
      confirmedReviewToken: later.confirmationToken,
      replaceExisting: true,
    })).rejects.toThrow("later-stage work");
    expect(JSON.parse(await readFile(paths.intake, "utf8")).offer.desired_cta).toBe("Reply yes.");
  });

  it("fails safely when an existing product config is malformed or belongs to another campaign", async () => {
    const root = await temporaryRoot();
    await writeFile(resolve(root, "techify.config.json"), "{not json\n");
    const approved = review();
    await expect(generateQuestionnaireOutputs({
      repositoryRoot: root,
      review: approved,
      confirmedReviewToken: approved.confirmationToken,
      replaceExisting: true,
    })).rejects.toThrow("malformed");
    expect(await readFile(resolve(root, "techify.config.json"), "utf8")).toBe("{not json\n");

    await writeFile(resolve(root, "techify.config.json"), JSON.stringify({ active_campaign: "other-campaign" }));
    await expect(generateQuestionnaireOutputs({
      repositoryRoot: root,
      review: approved,
      confirmedReviewToken: approved.confirmationToken,
      replaceExisting: true,
    })).rejects.toThrow("different campaign");
  });

  it("does not replace malformed existing campaign files", async () => {
    const root = await temporaryRoot();
    const first = review();
    const paths = await generateQuestionnaireOutputs({
      repositoryRoot: root, review: first, confirmedReviewToken: first.confirmationToken,
    });
    await writeFile(paths.intake, "{malformed intake\n");
    const malformed = await readFile(paths.intake, "utf8");
    await expect(generateQuestionnaireOutputs({
      repositoryRoot: root,
      review: first,
      confirmedReviewToken: first.confirmationToken,
      replaceExisting: true,
    })).rejects.toThrow("generated campaign files are malformed");
    expect(await readFile(paths.intake, "utf8")).toBe(malformed);
  });

  it("rolls back a partial install when the second final rename fails", async () => {
    const root = await temporaryRoot();
    const approved = review();
    let failed = false;
    const fileSystem: IntakeGenerationFileSystem = {
      mkdir,
      readFile,
      readdir,
      rm,
      stat,
      writeFile,
      rename: async (from, to) => {
        if (!failed && from.includes("intake-stage-") && to === resolve(root, "techify.config.json")) {
          failed = true;
          throw new Error("synthetic interrupted final rename");
        }
        await rename(from, to);
      },
    };
    await expect(generateQuestionnaireOutputs({
      repositoryRoot: root,
      review: approved,
      confirmedReviewToken: approved.confirmationToken,
      fileSystem,
    })).rejects.toThrow("Existing files were preserved");
    await expect(stat(resolve(root, "techify.config.json"))).rejects.toThrow();
    await expect(stat(resolve(root, "scripts/campaigns/example-readiness-outreach"))).rejects.toThrow();
    expect(await readdir(resolve(root, ".techify"))).toEqual([]);
  });
});
