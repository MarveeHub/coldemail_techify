import { resolve } from "node:path";
import { loadCampaignConfig } from "../../pipeline/src/config";

export const TEST_CAMPAIGN_SLUG = "example-campaign";
export const TEST_CAMPAIGNS_DIRECTORY = resolve("tests/fixtures/campaigns");
export const TEST_CAMPAIGN_DIRECTORY = resolve(TEST_CAMPAIGNS_DIRECTORY, TEST_CAMPAIGN_SLUG);

export function loadTestCampaign() {
  return loadCampaignConfig(TEST_CAMPAIGN_SLUG, process.cwd(), TEST_CAMPAIGNS_DIRECTORY);
}
