import type { Environment } from "./config";

/** Upload permission is separate from the approved Apify search and from sending. */
export type BackgroundUploadScope = {
  campaignSlug: string;
  environment: Environment;
  sourceEnvelopeSha256: string;
  instantlyCampaignId: string;
  maxUploads: number;
  maxSourceLeads: number;
};

export type BackgroundUploadApproval = {
  schema_version: 1;
  campaign_slug: string;
  environment: Environment;
  source_envelope_sha256: string;
  instantly_campaign_id: string;
  max_uploads: number;
  approval_statement: string;
  approved_at: string;
};

export class BackgroundUploadApprovalError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "BackgroundUploadApprovalError";
  }
}

const sha256 = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const slug = /^[a-z0-9][a-z0-9-]*$/;
const keys = new Set([
  "schema_version", "campaign_slug", "environment", "source_envelope_sha256",
  "instantly_campaign_id", "max_uploads", "approval_statement", "approved_at",
]);

function validScope(scope: BackgroundUploadScope): boolean {
  return slug.test(scope.campaignSlug)
    && (scope.environment === "production" || scope.environment === "development" || scope.environment === "staging")
    && sha256.test(scope.sourceEnvelopeSha256)
    && uuid.test(scope.instantlyCampaignId)
    && Number.isSafeInteger(scope.maxUploads) && scope.maxUploads >= 1
    && Number.isSafeInteger(scope.maxSourceLeads) && scope.maxSourceLeads >= scope.maxUploads;
}

export function buildBackgroundUploadApproval(input: {
  scope: BackgroundUploadScope;
  approvalStatement: string;
  approvedAt: Date;
}): BackgroundUploadApproval {
  if (!validScope(input.scope)) throw new BackgroundUploadApprovalError("upload_scope_invalid");
  const statement = input.approvalStatement.trim();
  if (!statement) throw new BackgroundUploadApprovalError("upload_approval_statement_missing");
  if (!Number.isFinite(input.approvedAt.getTime())) throw new BackgroundUploadApprovalError("upload_approval_time_invalid");
  return {
    schema_version: 1,
    campaign_slug: input.scope.campaignSlug,
    environment: input.scope.environment,
    source_envelope_sha256: input.scope.sourceEnvelopeSha256,
    instantly_campaign_id: input.scope.instantlyCampaignId,
    max_uploads: input.scope.maxUploads,
    approval_statement: statement,
    approved_at: input.approvedAt.toISOString(),
  };
}

function parsedRecord(value: unknown): BackgroundUploadApproval | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== keys.size || Object.keys(row).some((key) => !keys.has(key))) return null;
  if (row.schema_version !== 1 || typeof row.campaign_slug !== "string" || !slug.test(row.campaign_slug)
    || (row.environment !== "production" && row.environment !== "development" && row.environment !== "staging")
    || typeof row.source_envelope_sha256 !== "string" || !sha256.test(row.source_envelope_sha256)
    || typeof row.instantly_campaign_id !== "string" || !uuid.test(row.instantly_campaign_id)
    || !Number.isSafeInteger(row.max_uploads) || (row.max_uploads as number) < 1
    || typeof row.approval_statement !== "string" || !row.approval_statement.trim()
    || typeof row.approved_at !== "string" || !Number.isFinite(Date.parse(row.approved_at))) return null;
  return row as BackgroundUploadApproval;
}

export function evaluateBackgroundUploadApproval(
  scope: BackgroundUploadScope,
  stored: unknown | null,
): { status: "approved"; record: BackgroundUploadApproval }
  | { status: "missing" | "ambiguous" | "stale" } {
  if (!validScope(scope)) throw new BackgroundUploadApprovalError("upload_scope_invalid");
  if (stored === null) return { status: "missing" };
  const record = parsedRecord(stored);
  if (!record) return { status: "ambiguous" };
  if (record.campaign_slug !== scope.campaignSlug
    || record.environment !== scope.environment
    || record.source_envelope_sha256 !== scope.sourceEnvelopeSha256
    || record.instantly_campaign_id.toLowerCase() !== scope.instantlyCampaignId.toLowerCase()
    || record.max_uploads !== scope.maxUploads) return { status: "stale" };
  return { status: "approved", record };
}

export function assertBackgroundUploadApproved(
  scope: BackgroundUploadScope,
  stored: unknown | null,
): BackgroundUploadApproval {
  const result = evaluateBackgroundUploadApproval(scope, stored);
  if (result.status !== "approved") throw new BackgroundUploadApprovalError(`upload_approval_${result.status}`);
  return result.record;
}
