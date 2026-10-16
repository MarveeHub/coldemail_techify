import { readFile } from "node:fs/promises";
import {
  evaluateCopyApproval,
  loadCopyApproval,
  type CopyApprovalStatus,
} from "./copy-approval";
import { buildCanonicalCopy, type CopyIdentityInput } from "./instantly-campaign-preparation";

/**
 * Combines operational readiness, which lives in Convex, with approval of the exact outbound copy,
 * which lives in local campaign artifacts.
 *
 * Neither source can answer on its own: the Convex query cannot read local files, and the local
 * copy record says nothing about domains, mailboxes, leads or verification. The verdict is produced
 * here so a pass cannot be reported from only one half.
 */
export const LAUNCH_READINESS_PASS = "LAUNCH READINESS: PASS";
export const LAUNCH_READINESS_NOT_READY = "LAUNCH READINESS: NOT READY";

/** The gate names campaignReadiness returns. Every one must be true for the operational half. */
const CONVEX_GATE_REASONS: Record<string, string> = {
  infrastructureWithinBound: "The campaign's domains or mailboxes exceed the supported bound.",
  statsConsistent: "The campaign's stored counts are inconsistent and cannot be trusted.",
  infrastructureProvisioned: "The sending infrastructure has not been confirmed by its source.",
  mailboxesConnected: "Not every sending mailbox is connected and finished with setup.",
  warmupReady: "Mailbox warmup has not met the required time and score on every mailbox.",
  hasDeployableLeads: "There are no deployable leads.",
  verificationFresh: "Email verification for the deployable leads is missing or expired.",
  verificationBounceRateBelowThreePercent: "The estimated bounce rate is not below three percent.",
};

/**
 * Why the provisioning gate failed, in the client's terms.
 *
 * An order that is still running, one that finished with warnings, and one that failed are
 * three different situations with three different next steps, and a single sentence covering
 * all of them would send a client to look at the wrong thing. `completed_with_warnings` is
 * deliberately its own case: the provider finished but flagged something, so it goes to a
 * person rather than quietly counting as done.
 */
function provisioningReason(status: string | null): string {
  if (status === null) return "The sending infrastructure has not been checked with the provider yet.";
  if (status === "completed_with_warnings") {
    return "The sending infrastructure order finished with warnings, so it needs checking before launch.";
  }
  if (status === "failed" || status === "cancelled") {
    return "The sending infrastructure order did not complete.";
  }
  return "The sending infrastructure order has not finished yet.";
}

/**
 * Why the client's own domains failed the gate: each domain and the DNS records Instantly did not
 * pass, so the client knows exactly what to ask their host to add. A domain with no reading is
 * named too, because no reading is never a pass.
 */
function domainAuthenticationReasons(convexReadiness: unknown): string[] {
  const rows = (convexReadiness as Record<string, unknown>).domainAuthentication;
  const reasons: string[] = [];
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const { domain, failing } = row as { domain?: unknown; failing?: unknown };
      if (typeof domain !== "string") continue;
      if (failing === null) reasons.push(`${domain} has not been checked for MX, SPF, DKIM and DMARC records yet.`);
      else if (Array.isArray(failing) && failing.length > 0) {
        reasons.push(`${domain} is not passing its ${failing.join(", ")} record${failing.length === 1 ? "" : "s"}. The domain's DNS host must fix this.`);
      }
    }
  }
  return reasons.length > 0
    ? reasons
    : ["The sending domains have not passed the MX, SPF, DKIM and DMARC check."];
}

/** The provisioning status the Convex result carries, when it carries a recognisable one. */
function readOrderStatus(convexReadiness: unknown): string | null {
  if (!convexReadiness || typeof convexReadiness !== "object" || Array.isArray(convexReadiness)) return null;
  const order = (convexReadiness as Record<string, unknown>).infrastructureOrder;
  if (!order || typeof order !== "object" || Array.isArray(order)) return null;
  const status = (order as Record<string, unknown>).status;
  return typeof status === "string" ? status : null;
}

function readSource(convexReadiness: unknown): string {
  const source = (convexReadiness as Record<string, unknown>).infrastructureSource;
  return typeof source === "string" ? source : "inbox-insiders";
}

export type LaunchReadinessVerdict = {
  heading: typeof LAUNCH_READINESS_PASS | typeof LAUNCH_READINESS_NOT_READY;
  ready: boolean;
  /** Plain reasons, in a stable order. Empty only on a pass. */
  reasons: string[];
  copyApproval: CopyApprovalStatus["status"];
  operationalGates: Record<string, boolean> | null;
};

function readGates(convexReadiness: unknown): Record<string, boolean> | null {
  if (!convexReadiness || typeof convexReadiness !== "object" || Array.isArray(convexReadiness)) return null;
  const gates = (convexReadiness as Record<string, unknown>).gates;
  if (!gates || typeof gates !== "object" || Array.isArray(gates)) return null;
  const entries = Object.entries(gates as Record<string, unknown>);
  if (entries.some(([, value]) => typeof value !== "boolean")) return null;
  // A result that does not carry every known gate is incomplete, never a pass.
  if (Object.keys(CONVEX_GATE_REASONS).some((name) => !(name in (gates as Record<string, unknown>)))) return null;
  return Object.fromEntries(entries) as Record<string, boolean>;
}

/**
 * Fails closed on every uncertain input: an absent or unrecognised Convex result, a failed gate, or
 * copy that is unapproved, changed since approval, or whose approval cannot be read.
 */
export function evaluateLaunchReadiness(input: {
  convexReadiness: unknown;
  copyApproval: CopyApprovalStatus;
}): LaunchReadinessVerdict {
  const reasons: string[] = [];
  const operationalGates = readGates(input.convexReadiness);
  if (operationalGates === null) {
    reasons.push("The campaign's operational readiness could not be read, so it cannot be treated as ready.");
  } else {
    const orderStatus = readOrderStatus(input.convexReadiness);
    const ownInboxes = readSource(input.convexReadiness) === "existing-mailboxes";
    for (const [name, reason] of Object.entries(CONVEX_GATE_REASONS)) {
      if (operationalGates[name]) continue;
      if (name !== "infrastructureProvisioned") reasons.push(reason);
      else if (ownInboxes) reasons.push(...domainAuthenticationReasons(input.convexReadiness));
      else reasons.push(provisioningReason(orderStatus));
    }
  }
  if (input.copyApproval.status !== "approved") reasons.push(input.copyApproval.reason);
  const ready = reasons.length === 0;
  return {
    heading: ready ? LAUNCH_READINESS_PASS : LAUNCH_READINESS_NOT_READY,
    ready,
    reasons,
    copyApproval: input.copyApproval.status,
    operationalGates,
  };
}

/**
 * Reads the campaign's current copy and its approval, then composes the verdict with an already
 * retrieved Convex readiness result. Reading copy here never throws on unapproved copy: readiness
 * reports, while preparation refuses.
 */
export async function evaluateLaunchReadinessForCampaign(input: {
  /** A full campaign config, or a copy plan when no sending infrastructure exists yet. */
  config: CopyIdentityInput & { references: { sequence: string; variable_contract: string; ab_schema: string } };
  convexReadiness: unknown;
}): Promise<LaunchReadinessVerdict> {
  let copyApproval: CopyApprovalStatus;
  try {
    const [markdown, variableJson, abJson] = await Promise.all([
      readFile(input.config.references.sequence, "utf8"),
      readFile(input.config.references.variable_contract, "utf8"),
      readFile(input.config.references.ab_schema, "utf8"),
    ]);
    const canonical = buildCanonicalCopy(
      input.config, markdown, JSON.parse(variableJson), JSON.parse(abJson));
    copyApproval = evaluateCopyApproval(canonical, await loadCopyApproval(input.config), input.config);
  } catch {
    copyApproval = {
      status: "ambiguous",
      reason: "The current email copy could not be read, so its approval cannot be confirmed."
        + " Regenerate the copy and ask the client to approve it.",
    };
  }
  return evaluateLaunchReadiness({ convexReadiness: input.convexReadiness, copyApproval });
}

/** The exact lines to show the client: one verdict heading, then plain reasons when not ready. */
export function renderLaunchReadiness(verdict: LaunchReadinessVerdict): string[] {
  return [verdict.heading, ...verdict.reasons.map((reason) => `- ${reason}`)];
}
