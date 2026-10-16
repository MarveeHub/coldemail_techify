import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  buildBackgroundUploadApproval, evaluateBackgroundUploadApproval,
} from "../../dist/pipeline/background-upload-approval.js";
import { backgroundUploadApprovalPath } from "../../dist/pipeline/background-upload-command.js";
import { loadCampaignConfig } from "../../dist/pipeline/config.js";
import { evaluateSourcingApproval, loadSourcingApproval, loadSourcingEnvelope,
  sourcingApprovalPath, sourcingEnvelopeFingerprint, sourcingEnvelopePath,
} from "../../dist/pipeline/sourcing-envelope.js";

async function stdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

function argument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const operation = process.argv[2];
  if (operation !== "show" && operation !== "check" && operation !== "approve") {
    throw new Error("use show, check, or approve");
  }
  const slug = argument("--campaign");
  const config = await loadCampaignConfig(slug);
  const directory = resolve(process.cwd(), "scripts", "campaigns", slug);
  const envelope = await loadSourcingEnvelope(sourcingEnvelopePath(directory));
  if (envelope.campaignSlug !== slug || envelope.environment !== config.environment
    || envelope.limits.maxTotalLeads > config.pipeline.lead_cap) {
    throw new Error("upload_source_limits_mismatch");
  }
  const path = backgroundUploadApprovalPath(directory);
  const sourceApproval = evaluateSourcingApproval(envelope,
    await loadSourcingApproval(sourcingApprovalPath(directory)));
  let saved: unknown = null;
  try { saved = JSON.parse(await readFile(path, "utf8")) as unknown; } catch { /* no approval */ }
  const target = operation === "approve" ? argument("--instantly-campaign-id")
    : (saved as { instantly_campaign_id?: string } | null)?.instantly_campaign_id ?? "";
  const maxUploads = operation === "approve" ? Number(argument("--max-uploads"))
    : (saved as { max_uploads?: number } | null)?.max_uploads ?? 0;
  const scope = {
    campaignSlug: slug,
    environment: config.environment,
    sourceEnvelopeSha256: sourcingEnvelopeFingerprint(envelope),
    instantlyCampaignId: target,
    maxUploads,
    maxSourceLeads: envelope.limits.maxTotalLeads,
  };
  if (operation === "show") {
    console.log(JSON.stringify({
      status: "review", sourceApproved: sourceApproval.status === "approved",
      maxSourceCandidates: envelope.limits.maxTotalCandidates,
      maxSourceLeads: envelope.limits.maxTotalLeads, maxUploadsAllowed: envelope.limits.maxTotalLeads,
      pausedOnly: true, sendsEmail: false,
    }));
    return;
  }
  if (operation === "check") {
    const result = sourceApproval.status === "approved" && target && maxUploads
      ? evaluateBackgroundUploadApproval(scope, saved) : { status: "missing" };
    console.log(JSON.stringify({ status: result.status, maxUploads: result.status === "approved" ? maxUploads : null }));
    return;
  }
  if (sourceApproval.status !== "approved") throw new Error("source_approval_missing_or_stale");
  const request = JSON.parse(await stdin()) as { approvalStatement?: unknown };
  if (typeof request.approvalStatement !== "string" || !request.approvalStatement.trim()) {
    throw new Error("upload_approval_statement_missing");
  }
  const record = buildBackgroundUploadApproval({
    scope, approvalStatement: request.approvalStatement, approvedAt: new Date(),
  });
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  const confirmed = evaluateBackgroundUploadApproval(scope, JSON.parse(await readFile(path, "utf8")) as unknown);
  if (confirmed.status !== "approved") throw new Error("upload_approval_not_confirmed");
  console.log(JSON.stringify({ status: "approved", maxUploads: confirmed.record.max_uploads,
    pausedOnly: true, sendsEmail: false }));
}

void main().catch(() => {
  console.error(JSON.stringify({ status: "error", detail: "upload_approval_not_saved" }));
  process.exitCode = 1;
});
