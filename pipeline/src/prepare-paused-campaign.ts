import type { CampaignConfig } from "./config";
import type { PipelineStateClient } from "./contracts";
import { loadDesiredInstantlyCampaign } from "./instantly-campaign-preparation";
import { reconcileInstantlyMailboxes } from "./instantly-reconciliation";
import type { InstantlyPausedCampaignClient } from "./providers/instantly";

type PreparationState = PipelineStateClient & {
  recordInstantlyCampaign(input: {
    campaignId: string; campaignName: string; remoteStatus: number; desiredStateSha256: string;
  }, ownership: { runId: string; environment: CampaignConfig["environment"]; lockToken: string }): Promise<void>;
};

/** Prepares only a paused campaign. It never uploads a contact or starts sending. */
export async function preparePausedCampaignForPipeline(input: {
  config: CampaignConfig;
  instantly: Pick<InstantlyPausedCampaignClient, "listAccounts" | "preparePausedCampaign">;
  state: PreparationState;
}): Promise<{ status: "prepared"; campaignId: string } | { status: "needs_review"; reason: string }> {
  const { config, instantly, state } = input;
  if (!config.instantly.sync_enabled || !config.instantly.paused_only
    || config.instantly.activation_allowed || config.instantly.sending_authorized) {
    throw new Error("paused_campaign_preparation_disabled");
  }
  const desired = await loadDesiredInstantlyCampaign(config);
  const mailboxes = reconcileInstantlyMailboxes(config, await instantly.listAccounts());
  if (!mailboxes.setMatches || !mailboxes.healthMatches) {
    return { status: "needs_review", reason: "sender_accounts_not_reconciled" };
  }

  const lockToken = crypto.randomUUID();
  const started = await state.start({
    campaignSlug: config.campaign_slug,
    environment: config.environment,
    runKey: `${config.environment}:${config.campaign_slug}:prepare-paused:${crypto.randomUUID()}`,
    lockToken,
    lockDurationMs: config.pipeline.lock_timeout_seconds * 1_000,
    budgetMicroUsd: 0,
  });
  if (!started.started) return { status: "needs_review", reason: "campaign_preparation_overlapping" };
  const ownership = { runId: started.runId, environment: config.environment, lockToken };
  try {
    const result = await instantly.preparePausedCampaign({ desired, mailboxReconciliation: mailboxes });
    if (result.status === "needs_review") {
      await state.finish(ownership);
      return { status: "needs_review", reason: result.reason };
    }
    if (result.campaign.status.code !== 2 || result.campaign.name !== desired.name) {
      throw new Error("paused_campaign_identity_mismatch");
    }
    await state.recordInstantlyCampaign({
      campaignId: result.campaign.id,
      campaignName: result.campaign.name,
      remoteStatus: result.campaign.status.code,
      desiredStateSha256: result.desiredSha256,
    }, ownership);
    await state.finish(ownership);
    return { status: "prepared", campaignId: result.campaign.id };
  } catch (error) {
    try { await state.fail({ ...ownership, errorCode: "paused_campaign_preparation_failed" }); } catch { /* retain original error */ }
    throw error;
  }
}
