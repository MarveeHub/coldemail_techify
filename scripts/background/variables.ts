import { createRequire } from "node:module";
import type { Environment } from "../../pipeline/src/config.ts";

// This script runs directly under Node, while pipeline source is compiled as CommonJS.
// The caller builds dist first, so load the compiled runtime contract here.
const { environmentMatchesDeployment } = createRequire(import.meta.url)(
  "../../dist/pipeline/config.js",
) as typeof import("../../pipeline/src/config.ts");

// The variables the hourly background job reads, whichever host runs it (Render or Railway).
export const BACKGROUND_VARIABLE_NAMES = [
  "APIFY_API_TOKEN",
  "CONVEX_DEPLOY_KEY",
  "CONVEX_URL",
  "PIPELINE_ENVIRONMENT",
  "PIPELINE_SCHEDULE_ENABLED",
  "PIPELINE_UPLOAD_ENABLED",
  "PIPELINE_SERVICE_TOKEN",
  "TECHIFY_CAMPAIGN_SLUG",
] as const;

export type BackgroundVariableName = typeof BACKGROUND_VARIABLE_NAMES[number];

export type BackgroundVariableInputs = {
  campaignSlug: string;
  environment: Environment;
  apifyToken: string;
  convexDeployKey: string;
  convexUrl: string;
  pipelineServiceToken: string;
};

function required(value: string, name: string): string {
  const trimmed = value.trim();
  if (!trimmed || /^<YOUR_[A-Z0-9_]+>$/.test(trimmed)) {
    throw new Error(`${name} is missing or still contains a placeholder`);
  }
  if (/\r|\n|\0/.test(trimmed)) throw new Error(`${name} contains unsupported characters`);
  return trimmed;
}

/**
 * Builds the background job's variables with both switches off. The campaign's environment
 * must match the Convex deploy key, so the job never writes leads into the wrong database.
 */
export function buildBackgroundVariableValues(
  inputs: BackgroundVariableInputs,
): Record<BackgroundVariableName, string> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(inputs.campaignSlug)) {
    throw new Error("campaign slug is invalid");
  }
  const convexDeployKey = required(inputs.convexDeployKey, "CONVEX_DEPLOY_KEY");
  const deploymentMatch = environmentMatchesDeployment(inputs.environment, convexDeployKey);
  if (!deploymentMatch.ok) throw new Error(deploymentMatch.reason);
  const convexUrl = required(inputs.convexUrl, "CONVEX_URL");
  if (!/^https:\/\/.+/.test(convexUrl)) throw new Error("CONVEX_URL must be an HTTPS URL");

  return {
    APIFY_API_TOKEN: required(inputs.apifyToken, "APIFY_API_TOKEN"),
    CONVEX_DEPLOY_KEY: convexDeployKey,
    CONVEX_URL: convexUrl,
    PIPELINE_ENVIRONMENT: inputs.environment,
    PIPELINE_SCHEDULE_ENABLED: "false",
    PIPELINE_UPLOAD_ENABLED: "false",
    PIPELINE_SERVICE_TOKEN: required(inputs.pipelineServiceToken, "PIPELINE_SERVICE_TOKEN"),
    TECHIFY_CAMPAIGN_SLUG: inputs.campaignSlug,
  };
}
