import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CampaignConfig } from "./config";
import type { CanonicalCopyStep } from "./instantly-campaign-preparation";

/**
 * Durable evidence that the client approved the exact outbound copy that would be prepared.
 *
 * Setup approval covers the saved business configuration and launch approval covers activation and
 * sending. Neither says anything about the wording of the emails, so this is its own record and is
 * never satisfied by either of the other two.
 *
 * The record is bound to a fingerprint of the copy itself rather than to a boolean, so an approval
 * cannot survive the copy changing underneath it.
 */
export type CopyApprovalRecord = {
  schema_version: 1;
  campaign_slug: string;
  /** Fingerprint of the approved sequence, its steps and every active variant. */
  copy_sha256: string;
  approved_at: string;
  /** The client's own words, kept so the decision is auditable. */
  approval_statement: string;
  ab_testing_enabled: boolean;
  step_count: number;
  /** Active alternate wordings covered by the approval, zero when A/B is off. */
  variant_count: number;
};

export type CopyApprovalStatus =
  | { status: "approved"; record: CopyApprovalRecord }
  | { status: "missing" | "stale" | "ambiguous"; reason: string };

export class CopyApprovalError extends Error {
  readonly status: "missing" | "stale" | "ambiguous";
  constructor(status: "missing" | "stale" | "ambiguous", message: string) {
    super(message);
    this.name = "CopyApprovalError";
    this.status = status;
  }
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, stable(entry)]));
  }
  return value;
}

/**
 * Identity of the copy that would actually be sent: every step, its position, its delay, and every
 * active variant's subject and body, in order.
 *
 * Taken from the canonical copy rather than from a prepared campaign, so it can be computed before
 * any sending infrastructure exists. Mailboxes, sending domains, order and run identifiers, the
 * schedule, the campaign name and provider identifiers are all outside it, which is what lets
 * infrastructure be added later without invalidating the client's approval of the wording.
 */
export function copyFingerprint(canonical: CanonicalCopyStep[]): string {
  return createHash("sha256")
    .update(JSON.stringify(stable({ steps: canonical })))
    .digest("hex");
}

/** Alternate wordings beyond each step's primary one, which is what A/B approval covers. */
export function activeVariantCount(canonical: CanonicalCopyStep[]): number {
  return canonical.reduce((total, step) => total + Math.max(0, step.variants.length - 1), 0);
}

export function copyApprovalPath(config: { references: { sequence: string } }): string {
  return resolve(config.references.sequence, "..", "copy-approval.json");
}

function parseRecord(value: unknown): CopyApprovalRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const text = (key: string) => typeof row[key] === "string" && (row[key] as string).trim() ? row[key] as string : null;
  const count = (key: string) => Number.isSafeInteger(row[key]) && (row[key] as number) >= 0 ? row[key] as number : null;
  const slug = text("campaign_slug");
  const sha = text("copy_sha256");
  const approvedAt = text("approved_at");
  const statement = text("approval_statement");
  const steps = count("step_count");
  const variants = count("variant_count");
  if (row.schema_version !== 1 || !slug || !sha || !approvedAt || !statement
    || steps === null || variants === null || typeof row.ab_testing_enabled !== "boolean"
    || !/^[a-f0-9]{64}$/.test(sha) || !Number.isFinite(Date.parse(approvedAt))) {
    return null;
  }
  return {
    schema_version: 1,
    campaign_slug: slug,
    copy_sha256: sha,
    approved_at: approvedAt,
    approval_statement: statement,
    ab_testing_enabled: row.ab_testing_enabled,
    step_count: steps,
    variant_count: variants,
  };
}

export async function loadCopyApproval(config: { references: { sequence: string } }): Promise<unknown | null> {
  let raw: string;
  try {
    raw = await readFile(copyApprovalPath(config), "utf8");
  } catch {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    // A malformed record is ambiguous provenance, never treated as absent.
    return { malformed: true };
  }
}

/**
 * Compares a stored approval against the copy as it stands now. Anything other than an exact match
 * is refused, so a changed sequence, a changed step or a changed active variant cannot inherit an
 * earlier decision.
 */
export function evaluateCopyApproval(
  canonical: CanonicalCopyStep[],
  stored: unknown | null,
  config: { campaign_slug: string },
): CopyApprovalStatus {
  if (stored === null) {
    return {
      status: "missing",
      reason: "The current email copy has not been approved yet. Show the client the copy and ask whether they approve it.",
    };
  }
  const record = parseRecord(stored);
  if (!record) {
    return {
      status: "ambiguous",
      reason: "The saved copy approval could not be read, so it cannot be trusted. Ask the client to review and approve the current copy again.",
    };
  }
  if (record.campaign_slug !== config.campaign_slug) {
    return {
      status: "ambiguous",
      reason: `The saved copy approval belongs to campaign "${record.campaign_slug}", not "${config.campaign_slug}".`,
    };
  }
  const current = copyFingerprint(canonical);
  if (record.copy_sha256 !== current) {
    return {
      status: "stale",
      reason: "The email copy has changed since it was approved, so that approval no longer covers it."
        + " Show the client the current copy and ask whether they approve it.",
    };
  }
  return { status: "approved", record };
}

/** Fails closed: preparation may only proceed for copy the client approved as it stands now. */
export function assertCurrentCopyApproved(
  canonical: CanonicalCopyStep[],
  stored: unknown | null,
  config: { campaign_slug: string },
): CopyApprovalRecord {
  const evaluated = evaluateCopyApproval(canonical, stored, config);
  if (evaluated.status !== "approved") throw new CopyApprovalError(evaluated.status, evaluated.reason);
  return evaluated.record;
}

/** The record a client's explicit approval of the copy as it stands should produce. */
export function buildCopyApprovalRecord(options: {
  config: { campaign_slug: string; ab_testing: { enabled: boolean } };
  canonical: CanonicalCopyStep[];
  approvalStatement: string;
  approvedAt: Date;
}): CopyApprovalRecord {
  const statement = options.approvalStatement.trim();
  if (!statement) throw new CopyApprovalError("ambiguous", "Record the client's own approval wording.");
  return {
    schema_version: 1,
    campaign_slug: options.config.campaign_slug,
    copy_sha256: copyFingerprint(options.canonical),
    approved_at: options.approvedAt.toISOString(),
    approval_statement: statement,
    ab_testing_enabled: options.config.ab_testing.enabled,
    step_count: options.canonical.length,
    variant_count: activeVariantCount(options.canonical),
  };
}
