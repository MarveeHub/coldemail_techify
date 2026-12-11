import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildBackgroundVariableValues,
  BACKGROUND_VARIABLE_NAMES,
} from "../../scripts/background/variables";

const valid = {
  campaignSlug: "example-campaign",
  environment: "production" as const,
  apifyToken: "apify_api_example",
  convexDeployKey: "prod:example-campaign-123|synthetic",
  convexUrl: "https://example-campaign.convex.cloud",
  pipelineServiceToken: "0123456789abcdef".repeat(4),
};

describe("Railway variable transfer", () => {
  it("builds only the scheduled runtime variables and keeps sourcing disabled", () => {
    const values = buildBackgroundVariableValues(valid);

    expect(Object.keys(values).sort()).toEqual([...BACKGROUND_VARIABLE_NAMES].sort());
    expect(values.PIPELINE_ENVIRONMENT).toBe("production");
    expect(values.PIPELINE_SCHEDULE_ENABLED).toBe("false");
    expect(values.PIPELINE_UPLOAD_ENABLED).toBe("false");
    expect(values).not.toHaveProperty("INSTANTLY_API_KEY");
    expect(values).not.toHaveProperty("INBOX_INSIDERS_API_KEY");
  });

  it("refuses placeholders and a development deploy key for production", () => {
    expect(() => buildBackgroundVariableValues({ ...valid, apifyToken: "<YOUR_APIFY_TOKEN>" }))
      .toThrow("APIFY_API_TOKEN is missing or still contains a placeholder");
    expect(() => buildBackgroundVariableValues({
      ...valid,
      convexDeployKey: "dev:example-campaign-123|synthetic",
    })).toThrow("campaign_production_on_development_database");
  });

  it("uses Railway CLI stdin, skips intermediate deploys, and never names unrelated keys", async () => {
    const source = await readFile(resolve("scripts/railway/configure-variables.ts"), "utf8");

    expect(source).toContain('"--stdin", "--skip-deploys"');
    expect(source).toContain("Values were not printed");
    expect(source).toContain('process.argv.includes("--include-instantly")');
    expect(source).toContain('"INSTANTLY_API_KEY", "--stdin", "--skip-deploys"');
    expect(source).not.toContain("INBOX_INSIDERS_API_KEY");
  });

  it("loads campaign configuration from the prepared pipeline build", async () => {
    const source = await readFile(resolve("scripts/railway/configure-variables.ts"), "utf8");
    const packageJson = JSON.parse(await readFile(resolve("package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };

    expect(source).toContain('../../dist/pipeline/config.js');
    expect(source).not.toContain('from "../../pipeline/src/config.ts"');
    expect(packageJson.scripts["railway:variables"]).toContain("build:pipeline");
  });
});
