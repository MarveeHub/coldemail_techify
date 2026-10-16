import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { assertValidCampaignIntake, QuestionnaireValidationError } from "./schema.ts";
import type { QuestionnaireReview } from "./types.ts";
import type { CredentialStatus } from "../state.ts";

const ARTIFACT_DIRECTORIES = ["ab-testing", "copy", "exports", "leads", "source"] as const;
const REPLACEABLE_CAMPAIGN_ENTRIES = new Set([".metadata.json", "campaign-brief.md", "intake.json", ...ARTIFACT_DIRECTORIES]);

export type IntakeGenerationFileSystem = {
  mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  readdir(path: string): Promise<string[]>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options: { force: boolean; recursive?: boolean }): Promise<void>;
  stat(path: string): Promise<{ isDirectory(): boolean; isFile(): boolean }>;
  writeFile(path: string, data: string, options?: { encoding?: "utf8"; mode?: number }): Promise<void>;
};

const defaultFileSystem: IntakeGenerationFileSystem = { mkdir, readFile, readdir, rename, rm, stat, writeFile };

export type GeneratedIntakePaths = {
  techifyConfig: string;
  campaignRoot: string;
  intake: string;
  metadata: string;
  campaignBrief: string;
  artifactDirectories: string[];
};

export class IntakeGenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntakeGenerationError";
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function exists(path: string, fileSystem: IntakeGenerationFileSystem): Promise<boolean> {
  try {
    await fileSystem.stat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw new IntakeGenerationError("Existing campaign files could not be inspected. Check folder permissions and try again.");
  }
}

async function writeJson(path: string, value: unknown, fileSystem: IntakeGenerationFileSystem): Promise<void> {
  await fileSystem.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await fileSystem.writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function campaignBriefMarkdown(review: QuestionnaireReview): string {
  const sections = review.sections.flatMap((section) => [
    `## ${section.title}`,
    "",
    ...section.items.map((item) => `- ${item}`),
    "",
  ]);
  return [
    `# ${review.intake.outreach.campaign_name}`,
    "",
    "This brief contains the campaign details collected from your document and conversation. Ask the agent to change anything that is wrong.",
    "",
    ...sections,
  ].join("\n").trimEnd() + "\n";
}

export async function writeQuestionnaireReview(
  repositoryRoot: string,
  review: QuestionnaireReview,
  fileSystem: IntakeGenerationFileSystem = defaultFileSystem,
): Promise<string> {
  const reviewPath = resolve(repositoryRoot, ".techify", "campaign-brief-review.md");
  await fileSystem.mkdir(dirname(reviewPath), { recursive: true, mode: 0o700 });
  await fileSystem.writeFile(reviewPath, campaignBriefMarkdown(review), { encoding: "utf8", mode: 0o600 });
  return reviewPath;
}

export async function clearQuestionnaireReview(
  repositoryRoot: string,
  fileSystem: IntakeGenerationFileSystem = defaultFileSystem,
): Promise<void> {
  await fileSystem.rm(resolve(repositoryRoot, ".techify", "campaign-brief-review.md"), { force: true });
}

function techifyConfig(review: QuestionnaireReview, setupComplete = false) {
  return {
    schema_version: 1,
    setup_status: setupComplete ? "complete" : "in_progress",
    active_campaign: review.intake.campaign_slug,
    environment: "local",
    generated_at: review.intake.generated_at,
    authorizations: {
      provider_spend: false,
      infrastructure_purchase: false,
      lead_upload_authorized: false,
      campaign_activation: false,
      email_sending: false,
    },
  } as const;
}

function campaignCredentialStatus(status: CredentialStatus | undefined): "pending" | "available_unvalidated" | "validated" {
  return status === "validated" ? "validated" : status === "available_unvalidated" ? "available_unvalidated" : "pending";
}

function campaignMetadata(review: QuestionnaireReview, credentialStatuses: Record<string, CredentialStatus> = {}) {
  const identity = review.intake.business_identity;
  const campaignRoot = `scripts/campaigns/${review.intake.campaign_slug}`;
  return {
    schema_version: 4,
    campaign_name: review.intake.campaign_slug,
    stack: {
      sequencer: "instantly",
      mailboxes: "inbox-insiders",
      sourcing: "apify",
      enrichment_verification: "apify",
      database: "convex",
    },
    created_at: review.intake.generated_at,
    orchestrator: "cold-email-quickstart",
    confirmed_decisions: {
      intake_review_sha256: review.confirmationToken,
      external_identity: {
        brand: identity.public_brand_name,
        sender: identity.sender_full_name,
        sender_role: identity.sender_role,
        voice: "first_person_singular",
        prohibited_external_identities: identity.prohibited_external_identities,
      },
    },
    credential_status: {
      convex: campaignCredentialStatus(credentialStatuses.convex),
      instantly: campaignCredentialStatus(credentialStatuses.instantly),
      inbox_insiders: campaignCredentialStatus(credentialStatuses.inbox_insiders),
      apify: campaignCredentialStatus(credentialStatuses.apify),
      personalization_provider: "pending",
    },
    agent_handoff: {
      shared_instructions: "AGENTS.md",
      product_config: "techify.config.json",
      setup_state: ".techify/setup-state.json",
      confirmed_intake: `${campaignRoot}/intake.json`,
      campaign_metadata: `${campaignRoot}/.metadata.json`,
      reusable_playbooks_root: "skills",
      authorization_sources: ["techify.config.json", `${campaignRoot}/intake.json`],
    },
    phases: {
      preflight: { status: "complete" },
      convex: { status: "pending" },
      instantly_access: { status: "pending" },
      inboxes: { status: "pending" },
      warmup: { status: "pending" },
      strategy: { status: "pending" },
      apify_sourcing: { status: "pending" },
      qualification: { status: "pending" },
      apify_email_enrichment: { status: "pending" },
      apify_email_verification: { status: "pending" },
      personalization: { status: "pending" },
      copywriting: { status: "pending" },
      ab_testing: { status: "pending" },
      deployment: { status: "pending" },
      quickstart_complete: false,
    },
    external_ids: {
      convex_campaign_id: null,
      inbox_insiders_order_id: null,
      apify_run_id: null,
      apify_dataset_id: null,
      apify_email_enrichment_run_id: null,
      apify_email_enrichment_dataset_id: null,
      apify_email_verification_run_id: null,
      apify_email_verification_dataset_id: null,
      instantly_campaign_id: null,
    },
  } as const;
}

async function validateStagedFiles(stagingCampaign: string, stagingConfig: string, fileSystem: IntakeGenerationFileSystem) {
  const intake = JSON.parse(await fileSystem.readFile(resolve(stagingCampaign, "intake.json"), "utf8"));
  assertValidCampaignIntake(intake);
  const config = JSON.parse(await fileSystem.readFile(stagingConfig, "utf8"));
  const metadata = JSON.parse(await fileSystem.readFile(resolve(stagingCampaign, ".metadata.json"), "utf8"));
  if (config.schema_version !== 1 || !["in_progress", "complete"].includes(config.setup_status)
    || config.active_campaign !== intake.campaign_slug
    || config.authorizations?.provider_spend !== false
    || config.authorizations?.lead_upload_authorized !== false
    || config.authorizations?.email_sending !== false) {
    throw new IntakeGenerationError("Generated product configuration failed validation.");
  }
  if (intake.schema_version !== 2 || metadata.schema_version !== 4 || metadata.campaign_name !== intake.campaign_slug
    || metadata.phases?.quickstart_complete !== false
    || metadata.agent_handoff?.shared_instructions !== "AGENTS.md"
    || metadata.agent_handoff?.product_config !== "techify.config.json"
    || metadata.agent_handoff?.setup_state !== ".techify/setup-state.json"
    || metadata.agent_handoff?.confirmed_intake !== `scripts/campaigns/${intake.campaign_slug}/intake.json`
    || metadata.agent_handoff?.campaign_metadata !== `scripts/campaigns/${intake.campaign_slug}/.metadata.json`
    || metadata.agent_handoff?.reusable_playbooks_root !== "skills"
    || JSON.stringify(metadata.agent_handoff?.authorization_sources) !== JSON.stringify([
      "techify.config.json",
      `scripts/campaigns/${intake.campaign_slug}/intake.json`,
    ])) {
    throw new IntakeGenerationError("Generated campaign metadata failed validation.");
  }
}

async function assertReplaceableCampaign(campaignRoot: string, fileSystem: IntakeGenerationFileSystem): Promise<void> {
  let entries: string[];
  try {
    if (!(await fileSystem.stat(campaignRoot)).isDirectory()) throw new Error("not a directory");
    entries = await fileSystem.readdir(campaignRoot);
  } catch {
    throw new IntakeGenerationError("The existing campaign folder is malformed and cannot be replaced safely.");
  }
  if (entries.some((entry) => !REPLACEABLE_CAMPAIGN_ENTRIES.has(entry))) {
    throw new IntakeGenerationError("The existing campaign contains later-stage work and cannot be replaced by setup.");
  }
  if (!entries.includes("intake.json") || !entries.includes(".metadata.json")) {
    throw new IntakeGenerationError("The existing campaign was not created by this intake generator and cannot be replaced safely.");
  }
  try {
    const intake = JSON.parse(await fileSystem.readFile(resolve(campaignRoot, "intake.json"), "utf8"));
    const metadata = JSON.parse(await fileSystem.readFile(resolve(campaignRoot, ".metadata.json"), "utf8"));
    assertValidCampaignIntake(intake);
    if (metadata.schema_version !== 4
      || metadata.campaign_name !== intake.campaign_slug
      || metadata.orchestrator !== "cold-email-quickstart"
      || !/^[a-f0-9]{64}$/.test(String(metadata.confirmed_decisions?.intake_review_sha256 ?? ""))) {
      throw new Error("invalid generated metadata");
    }
  } catch {
    throw new IntakeGenerationError("The existing generated campaign files are malformed. Nothing was overwritten.");
  }
  for (const directory of ARTIFACT_DIRECTORIES) {
    const path = resolve(campaignRoot, directory);
    if (await exists(path, fileSystem) && (await fileSystem.readdir(path)).length > 0) {
      throw new IntakeGenerationError("The existing campaign contains later-stage work and cannot be replaced by setup.");
    }
  }
}

export async function generateQuestionnaireOutputs(options: {
  repositoryRoot: string;
  review: QuestionnaireReview;
  confirmedReviewToken: string;
  replaceExisting?: boolean;
  fileSystem?: IntakeGenerationFileSystem;
  setupComplete?: boolean;
  credentialStatuses?: Record<string, CredentialStatus>;
}): Promise<GeneratedIntakePaths> {
  const fileSystem = options.fileSystem ?? defaultFileSystem;
  const { review } = options;
  if (options.confirmedReviewToken !== review.confirmationToken) {
    throw new QuestionnaireValidationError("Review the final summary and confirm it before generating files.");
  }
  assertValidCampaignIntake(review.intake);
  const campaignRoot = resolve(options.repositoryRoot, "scripts/campaigns", review.intake.campaign_slug);
  const configPath = resolve(options.repositoryRoot, "techify.config.json");
  const campaignExists = await exists(campaignRoot, fileSystem);
  const configExists = await exists(configPath, fileSystem);
  if ((campaignExists || configExists) && !options.replaceExisting) {
    throw new IntakeGenerationError("This campaign or product configuration already exists. Nothing was overwritten.");
  }
  if (campaignExists) await assertReplaceableCampaign(campaignRoot, fileSystem);
  if (configExists) {
    let existingConfig: Record<string, unknown>;
    try {
      existingConfig = JSON.parse(await fileSystem.readFile(configPath, "utf8"));
    } catch {
      throw new IntakeGenerationError("Existing techify.config.json is malformed. Nothing was overwritten.");
    }
    if (existingConfig.active_campaign !== review.intake.campaign_slug) {
      throw new IntakeGenerationError("techify.config.json belongs to a different campaign. Nothing was overwritten.");
    }
  }

  const transactionId = randomUUID();
  const stagingRoot = resolve(options.repositoryRoot, ".techify", `intake-stage-${transactionId}`);
  const backupRoot = resolve(options.repositoryRoot, ".techify", `intake-backup-${transactionId}`);
  const stagingCampaign = resolve(stagingRoot, "campaign");
  const stagingConfig = resolve(stagingRoot, "techify.config.json");
  const backupCampaign = resolve(backupRoot, "campaign");
  const backupConfig = resolve(backupRoot, "techify.config.json");
  let campaignBackedUp = false;
  let configBackedUp = false;
  let campaignInstalled = false;
  let configInstalled = false;

  try {
    await fileSystem.mkdir(stagingCampaign, { recursive: true, mode: 0o700 });
    for (const directory of ARTIFACT_DIRECTORIES) {
      await fileSystem.mkdir(resolve(stagingCampaign, directory), { recursive: true, mode: 0o700 });
    }
    await writeJson(resolve(stagingCampaign, "intake.json"), review.intake, fileSystem);
    await writeJson(resolve(stagingCampaign, ".metadata.json"), campaignMetadata(review, options.credentialStatuses), fileSystem);
    await fileSystem.writeFile(resolve(stagingCampaign, "campaign-brief.md"), campaignBriefMarkdown(review), {
      encoding: "utf8", mode: 0o600,
    });
    await writeJson(stagingConfig, techifyConfig(review, options.setupComplete), fileSystem);
    await validateStagedFiles(stagingCampaign, stagingConfig, fileSystem);

    await fileSystem.mkdir(dirname(campaignRoot), { recursive: true, mode: 0o700 });
    await fileSystem.mkdir(backupRoot, { recursive: true, mode: 0o700 });
    if (campaignExists) {
      await fileSystem.rename(campaignRoot, backupCampaign);
      campaignBackedUp = true;
    }
    if (configExists) {
      await fileSystem.rename(configPath, backupConfig);
      configBackedUp = true;
    }
    await fileSystem.rename(stagingCampaign, campaignRoot);
    campaignInstalled = true;
    await fileSystem.rename(stagingConfig, configPath);
    configInstalled = true;
  } catch {
    try {
      if (configInstalled) await fileSystem.rm(configPath, { force: true });
      if (campaignInstalled) await fileSystem.rm(campaignRoot, { recursive: true, force: true });
      if (configBackedUp) await fileSystem.rename(backupConfig, configPath);
      if (campaignBackedUp) await fileSystem.rename(backupCampaign, campaignRoot);
    } catch {
      throw new IntakeGenerationError(
        `Campaign generation could not be rolled back automatically. Review the local recovery folder: .techify/intake-backup-${transactionId}`,
      );
    } finally {
      await fileSystem.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    await fileSystem.rm(backupRoot, { recursive: true, force: true }).catch(() => undefined);
    throw new IntakeGenerationError("Campaign files could not be generated safely. Existing files were preserved.");
  }

  await fileSystem.rm(stagingRoot, { recursive: true, force: true });
  await fileSystem.rm(backupRoot, { recursive: true, force: true });
  return {
    techifyConfig: configPath,
    campaignRoot,
    intake: resolve(campaignRoot, "intake.json"),
    metadata: resolve(campaignRoot, ".metadata.json"),
    campaignBrief: resolve(campaignRoot, "campaign-brief.md"),
    artifactDirectories: ARTIFACT_DIRECTORIES.map((directory) => resolve(campaignRoot, directory)),
  };
}
