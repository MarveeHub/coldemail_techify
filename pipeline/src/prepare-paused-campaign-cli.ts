import { environmentMatchesDeployment, loadCampaignConfig } from "./config";
import { ConvexPipelineClient } from "./convex-client";
import { preparePausedCampaignForPipeline } from "./prepare-paused-campaign";
import { InstantlyPausedCampaignClient } from "./providers/instantly";

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`${name.toLowerCase()}_missing`);
  return value;
}

async function main(): Promise<void> {
  const slug = process.argv[2];
  if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug) || process.argv.length !== 3) {
    throw new Error("campaign_slug_missing_or_invalid");
  }
  const config = await loadCampaignConfig(slug);
  if (process.env.PIPELINE_ENVIRONMENT !== config.environment) throw new Error("pipeline_environment_mismatch");
  const agreement = environmentMatchesDeployment(config.environment, process.env.CONVEX_DEPLOY_KEY);
  if (!agreement.ok) throw new Error(agreement.reason);
  if (!config.instantly.sync_enabled || !config.instantly.paused_only
    || config.instantly.activation_allowed || config.instantly.sending_authorized) {
    throw new Error("paused_campaign_preparation_disabled");
  }
  const result = await preparePausedCampaignForPipeline({
    config,
    state: new ConvexPipelineClient(required("CONVEX_URL"), required("PIPELINE_SERVICE_TOKEN")),
    instantly: new InstantlyPausedCampaignClient(required("INSTANTLY_API_KEY")),
  });
  // Never print provider payloads, addresses, keys, or remote error text.
  console.log(JSON.stringify(result));
  if (result.status !== "prepared") process.exitCode = 1;
}

void main().catch((error: unknown) => {
  const code = error instanceof Error && /^[a-z0-9_]{1,80}$/.test(error.message)
    ? error.message : "paused_campaign_preparation_failed";
  console.error(JSON.stringify({ status: "failed", detail: code }));
  process.exitCode = 1;
});
