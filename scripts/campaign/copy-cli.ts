import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  buildCopyApprovalRecord,
  copyApprovalPath,
  evaluateCopyApproval,
  loadCopyApproval,
} from "../../dist/pipeline/copy-approval.js";
import { loadCampaignCopyPlan, type CampaignCopyPlan } from "../../dist/pipeline/copy-plan.js";
import {
  DEFAULT_COPY_RENDER_PROFILES,
  randomOptionsInCanonicalCopy,
  renderCopyQa,
} from "../../dist/pipeline/copy-render-qa.js";
import { parseLeadVariableContract } from "../../dist/pipeline/lead-copy-materialization.js";
import { buildCanonicalCopy, type CanonicalCopyStep } from "../../dist/pipeline/instantly-campaign-preparation.js";
import { COPY_REVIEW_FILENAME, writeCopyReview } from "../../dist/pipeline/copy-review.js";

/**
 * The campaign-phase bridge for reviewing and approving outbound copy.
 *
 * `scripts/` is an ES module package while the pipeline sources compile to CommonJS, so the
 * pipeline is imported from its build output rather than from `pipeline/src`. `npm run campaign:copy`
 * builds it first, the same way `npm run pipeline` does.
 *
 * Approval is recorded here rather than described in conversation, so "approved" can only be said
 * once a record has actually been written. The printed record is the evidence.
 */
async function readStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

function campaignDirectory(): string {
  const flag = process.argv.indexOf("--campaign");
  const slug = flag >= 0 ? process.argv[flag + 1] : undefined;
  if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    throw new Error("Pass --campaign <slug> naming the campaign directory.");
  }
  return resolve(process.cwd(), "scripts", "campaigns", slug);
}

async function loadPlanAndCopy(): Promise<{
  plan: CampaignCopyPlan;
  canonical: CanonicalCopyStep[];
  variableContract: unknown;
}> {
  const plan = await loadCampaignCopyPlan(resolve(campaignDirectory(), "copy", "copy-plan.json"));
  const [markdown, variableJson, abJson] = await Promise.all([
    readFile(plan.references.sequence, "utf8"),
    readFile(plan.references.variable_contract, "utf8"),
    readFile(plan.references.ab_schema, "utf8"),
  ]);
  let variableContract: unknown;
  let abSchema: unknown;
  try { variableContract = JSON.parse(variableJson); } catch { throw new Error("The variable contract is not valid JSON."); }
  try { abSchema = JSON.parse(abJson); } catch { throw new Error("The A/B schema is not valid JSON."); }
  return { plan, canonical: buildCanonicalCopy(plan, markdown, variableContract, abSchema), variableContract };
}

async function main(): Promise<void> {
  const operation = process.argv[2];
  let result: unknown;
  if (operation === "preview") {
    const expectedPath = resolve(campaignDirectory(), "copy", COPY_REVIEW_FILENAME);
    // A stale derived review must not survive a parser failure and appear reviewable.
    await rm(expectedPath, { force: true });
    const { plan, canonical } = await loadPlanAndCopy();
    const reviewPath = await writeCopyReview(plan, canonical);
    result = {
      status: "review_ready",
      campaignSlug: plan.campaign_slug,
      reviewPath,
      emails: canonical.length,
      wordings: canonical.reduce((total, step) => total + step.variants.length, 0),
    };
  } else if (operation === "show") {
    const { plan, canonical } = await loadPlanAndCopy();
    result = {
      status: "copy",
      campaignSlug: plan.campaign_slug,
      abTestingEnabled: plan.ab_testing.enabled,
      // Everything the client must read before deciding, in sending order.
      emails: canonical.map((step) => ({
        position: step.position,
        role: step.role,
        sendsAfterDays: step.delay_days,
        wordings: step.variants.map((variant, index) => ({
          label: index === 0 ? "main wording" : `alternate wording ${index}`,
          subject: variant.subject,
          body: variant.body,
        })),
      })),
    };
  } else if (operation === "render") {
    // Local proof only: every wording is materialized here, against every lead shape
    // personalization can produce, before any copy could be written to a provider.
    const { plan, canonical, variableContract } = await loadPlanAndCopy();
    const report = renderCopyQa({ canonical, contract: parseLeadVariableContract(variableContract) });
    result = {
      status: report.ok ? "renders" : "render_failed",
      campaignSlug: plan.campaign_slug,
      emails: report.steps,
      wordings: report.variants,
      leadProfiles: DEFAULT_COPY_RENDER_PROFILES.map((profile) => profile.description),
      alternateOpenings: randomOptionsInCanonicalCopy(canonical).length,
      renderings: report.renderings,
      defects: report.defects,
    };
    // Fails closed: nothing may treat copy as sendable while a wording will not materialize.
    if (!report.ok) process.exitCode = 1;
  } else if (operation === "status") {
    const { plan, canonical } = await loadPlanAndCopy();
    const evaluated = evaluateCopyApproval(canonical, await loadCopyApproval(plan), plan);
    result = evaluated.status === "approved"
      ? { status: "approved", record: evaluated.record }
      : { status: evaluated.status, approved: false, reason: evaluated.reason };
  } else if (operation === "approve") {
    const raw = await readStdin();
    let request: Record<string, unknown>;
    try { request = JSON.parse(raw) as Record<string, unknown>; }
    catch { throw new Error("This operation needs a JSON request on standard input."); }
    const statement = typeof request.approvalStatement === "string" ? request.approvalStatement : "";
    if (!statement.trim()) {
      throw new Error("Record the client's own approval wording in approvalStatement. Nothing was saved.");
    }
    const { plan, canonical } = await loadPlanAndCopy();
    const record = buildCopyApprovalRecord({
      config: plan, canonical, approvalStatement: statement, approvedAt: new Date(),
    });
    await writeFile(copyApprovalPath(plan), `${JSON.stringify(record, null, 2)}\n`, "utf8");
    // Re-read from disk so the printed success proves the record is durable, not merely computed.
    const confirmed = evaluateCopyApproval(canonical, await loadCopyApproval(plan), plan);
    if (confirmed.status !== "approved") {
      throw new Error("The approval could not be confirmed after writing. Nothing may be treated as approved.");
    }
    result = { status: "approved", recordedAt: copyApprovalPath(plan), record: confirmed.record };
  } else {
    throw new Error("Use one copy operation: preview, show, render, status, or approve.");
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : "The copy step could not continue safely.";
  process.stderr.write(`${JSON.stringify({ status: "error", approved: false, message })}\n`);
  process.exitCode = 1;
});
