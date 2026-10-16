import {
  CampaignConfigGenerationError,
  generateCampaignConfig,
} from "../../dist/pipeline/campaign-config-generation.js";

/**
 * The campaign-phase bridge for generating the runtime contract `campaign.config.json`.
 *
 * `scripts/` is an ES module package while the pipeline sources compile to CommonJS, so the
 * pipeline is imported from its build output rather than from `pipeline/src`. `npm run campaign:config`
 * builds it first, the same way `npm run pipeline` does.
 *
 * The file is produced here from the approved copy plan plus confirmed infrastructure facts, so it
 * is never hand-authored and never carries a sequence the client did not approve. When a required
 * fact has not been confirmed, the run reports exactly which ones are missing and writes nothing.
 */
function campaignSlug(): string {
  const flag = process.argv.indexOf("--campaign");
  const slug = flag >= 0 ? process.argv[flag + 1] : undefined;
  if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    throw new Error("Pass --campaign <slug> naming the campaign directory.");
  }
  return slug;
}

async function main(): Promise<void> {
  const operation = process.argv[2];
  if (operation !== "generate" && operation !== "check") {
    throw new Error("Use one config operation: generate or check.");
  }
  const generated = await generateCampaignConfig({
    campaignSlug: campaignSlug(),
    write: operation === "generate",
  });
  process.stdout.write(`${JSON.stringify({
    status: operation === "generate" ? "generated" : "ready_to_generate",
    generated: generated.written,
    configPath: generated.configPath,
    // Quoted so the sequence and A/B selection can be checked against the approved copy plan.
    campaignSlug: generated.config.campaign_slug,
    sequence: generated.config.sequence.steps,
    abTesting: generated.config.ab_testing,
    copyApproval: generated.approval,
  }, null, 2)}\n`);
}

void main().catch((error) => {
  const problems = error instanceof CampaignConfigGenerationError ? error.problems : [];
  const message = error instanceof Error ? error.message : "The campaign config could not be generated safely.";
  process.stderr.write(`${JSON.stringify({
    status: "error", generated: false, message, ...(problems.length > 0 ? { problems } : {}),
  })}\n`);
  process.exitCode = 1;
});
