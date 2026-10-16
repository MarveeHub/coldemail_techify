import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertBoundedCampaignSourcingSafety } from "./bounded-campaign-sourcing";
import { runBackgroundLeadUploadSlice, type BackgroundLeadUploadResult } from "./background-lead-upload";
import { assertBackgroundUploadApproved, type BackgroundUploadApproval } from "./background-upload-approval";
import { environmentMatchesDeployment, loadCampaignConfig } from "./config";
import { ConvexLeadUploadClient, ConvexPipelineClient } from "./convex-client";
import { uploadOneLead } from "./instantly-lead-upload";
import { parseLeadVariableContract } from "./lead-copy-materialization";
import { InstantlyLeadClient } from "./providers/instantly";
import {
  loadSourcingApproval, loadSourcingEnvelope, sourcingApprovalPath, sourcingEnvelopePath,
} from "./sourcing-envelope";

type EnvironmentVariables = Record<string, string | undefined>;

function required(environment: EnvironmentVariables, name: string): string {
  const value = environment[name];
  if (!value?.trim()) throw new Error(`${name.toLowerCase()}_missing`);
  return value;
}

export function backgroundUploadApprovalPath(campaignDirectory: string): string {
  return resolve(campaignDirectory, "leads", "background-upload-approval.json");
}

/** One scheduled upload slice. No source Actor, campaign activation, or sending calls. */
export async function executeBackgroundUpload(input: {
  campaign: string;
  environment: EnvironmentVariables;
  repositoryRoot?: string;
}): Promise<BackgroundLeadUploadResult & { remainingBefore: number }> {
  const root = input.repositoryRoot ?? process.cwd();
  const campaignDirectory = resolve(root, "scripts", "campaigns", input.campaign);
  const config = await loadCampaignConfig(input.campaign, root);
  if (config.environment !== input.environment.PIPELINE_ENVIRONMENT) throw new Error("pipeline_environment_mismatch");
  const deployment = environmentMatchesDeployment(config.environment, input.environment.CONVEX_DEPLOY_KEY);
  if (!deployment.ok) throw new Error(deployment.reason);
  const envelope = await loadSourcingEnvelope(sourcingEnvelopePath(campaignDirectory));
  const sourceApproval = await loadSourcingApproval(sourcingApprovalPath(campaignDirectory));
  const plan = assertBoundedCampaignSourcingSafety(config, envelope, sourceApproval);
  let saved: unknown;
  try {
    saved = JSON.parse(await readFile(backgroundUploadApprovalPath(campaignDirectory), "utf8")) as unknown;
  } catch {
    throw new Error("upload_approval_missing_or_unreadable");
  }
  const proposed = saved as Partial<BackgroundUploadApproval> | null;
  const approval = assertBackgroundUploadApproved({
    campaignSlug: config.campaign_slug,
    environment: config.environment,
    sourceEnvelopeSha256: plan.envelopeSha256,
    instantlyCampaignId: proposed?.instantly_campaign_id ?? "",
    maxUploads: proposed?.max_uploads ?? 0,
    maxSourceLeads: plan.maxTotalLeads,
  }, saved);

  const convexUrl = required(input.environment, "CONVEX_URL");
  const serviceToken = required(input.environment, "PIPELINE_SERVICE_TOKEN");
  const state = new ConvexPipelineClient(convexUrl, serviceToken);
  const synced = await state.syncSourcingEnvelope({
    campaignSlug: config.campaign_slug, environment: config.environment,
    envelopeDocument: plan.sync.envelopeDocument, approvalRecord: plan.sync.approvalRecord,
  });
  if (synced.envelopeSha256 !== plan.envelopeSha256) throw new Error("source_approval_identity_mismatch");
  const allowance = await state.syncBackgroundUploadApproval({
    campaignSlug: config.campaign_slug, environment: config.environment, approvalRecord: approval,
  });
  if (allowance.instantlyCampaignId !== approval.instantly_campaign_id) {
    throw new Error("upload_target_identity_mismatch");
  }
  const instantlyKey = required(input.environment, "INSTANTLY_API_KEY");
  const contract = parseLeadVariableContract(JSON.parse(
    await readFile(resolve(root, config.references.variable_contract), "utf8"),
  ) as unknown);
  const lockToken = crypto.randomUUID();
  const started = await state.start({
    campaignSlug: config.campaign_slug,
    environment: config.environment,
    runKey: `${config.environment}:${config.campaign_slug}:upload:${crypto.randomUUID()}`,
    lockToken,
    lockDurationMs: config.pipeline.lock_timeout_seconds * 1_000,
    budgetMicroUsd: 0,
    sourcingEnvelopeSha256: plan.envelopeSha256,
  });
  if (!started.started) throw Object.assign(new Error("upload_run_overlapping"), { code: "upload_run_overlapping" });
  const ownership = { runId: started.runId, environment: config.environment, lockToken };
  try {
    const uploadState = new ConvexLeadUploadClient(convexUrl, serviceToken, ownership);
    const instantly = new InstantlyLeadClient(instantlyKey);
    const result = await runBackgroundLeadUploadSlice(100, {
      listEligibleLeadIds: async (limit) => {
        const batch = await uploadState.listEligibleLeadUploads(limit);
        if (batch.instantlyCampaignId !== approval.instantly_campaign_id) {
          throw new Error("upload_target_identity_mismatch");
        }
        return batch.leadIds;
      },
      uploadOneLead: async (leadId) => await uploadOneLead({
        leadId, state: uploadState, instantly, variableContract: contract,
      }),
    });
    await state.finish(ownership);
    return { ...result, remainingBefore: allowance.remaining };
  } catch (error) {
    try { await state.fail({ ...ownership, errorCode: "background_upload_failed" }); } catch { /* retain original error */ }
    throw error;
  }
}
