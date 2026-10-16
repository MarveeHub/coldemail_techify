import type { CampaignConfig } from "./config";
import type {
  PipelineStateClient,
  SourcingEnvelopeStateClient,
  StartedRun,
} from "./contracts";
import { assertProviderCallsEnabled, assertWithinLeadCap } from "./provider-activity-gate";
import { createRunCallBudget, type RunCallBudget } from "./run-budget";
import {
  assertApprovedSourcingEnvelope,
  envelopeMicroUsd,
  loadSourcingApproval,
  sourcingApprovalPath,
  sourcingEnvelopeFingerprint,
  sourcingEnvelopeSync,
  SourcingEnvelopeError,
  type SourcingApprovalRecord,
  type SourcingEnvelope,
  type SourcingEnvelopeSync,
} from "./sourcing-envelope";

/**
 * Bounded campaign sourcing mode: the safety and approval layer a campaign-scale
 * sourcing run must pass before it may contact a provider.
 *
 * A campaign-scale run derives every ceiling from the client's approved envelope, and
 * may not start at all unless that approval matches the envelope as it stands now.
 *
 * The batch that runs inside these bounds lives in `bounded-sourcing-run.ts`. It reads the
 * remaining allowance from the server before every provider call, so nothing it does can
 * leave the envelope this module established.
 */

export class BoundedCampaignSourcingError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "BoundedCampaignSourcingError";
  }
}

export type BoundedCampaignSourcingPlan = {
  campaignSlug: string;
  environment: CampaignConfig["environment"];
  approval: SourcingApprovalRecord;
  /** The evidence the server verifies for itself, carrying no ceilings of its own. */
  sync: SourcingEnvelopeSync;
  /** The verified envelope's identity, used only to name it when starting a run. */
  envelopeSha256: string;
  /** Per-run ceiling, never wider than the campaign envelope. */
  runBudgetMicroUsd: number;
  maxDispatches: number;
  maxTotalCandidates: number;
  maxTotalLeads: number;
};

/**
 * The per-run money ceiling for a bounded sourcing run.
 *
 * It is the narrower of the campaign envelope and the campaign's own per-run ceiling,
 * so neither control can be widened by the other. A campaign whose per-run ceiling is
 * zero permits no paid call regardless of what the envelope approves.
 */
export function boundedRunBudgetMicroUsd(config: CampaignConfig, envelope: SourcingEnvelope): number {
  const envelopeCeiling = envelopeMicroUsd(envelope.limits.maxTotalUsd);
  const perRun = config.pipeline?.max_cost_usd;
  if (typeof perRun !== "number" || !Number.isFinite(perRun) || perRun <= 0) return 0;
  return Math.min(envelopeCeiling, envelopeMicroUsd(perRun));
}

/**
 * Every gate a bounded sourcing run passes before any provider client exists.
 *
 * Nothing here is inherited from setup completion, from a saved credential, or from
 * copy approval. The envelope's own safety block must still refuse upload, activation
 * and sending, so a sourcing approval cannot widen into any of them.
 */
export function assertBoundedCampaignSourcingSafety(
  config: CampaignConfig,
  envelope: SourcingEnvelope,
  storedApproval: unknown | null,
): BoundedCampaignSourcingPlan {
  if (envelope.campaignSlug !== config.campaign_slug) {
    throw new BoundedCampaignSourcingError(
      "sourcing_campaign_mismatch",
      "The saved lead-search limits belong to a different campaign.",
    );
  }
  if (envelope.environment !== config.environment) {
    throw new BoundedCampaignSourcingError(
      "sourcing_environment_mismatch",
      "The saved lead-search limits were approved for a different environment.",
    );
  }
  // Approving a lead search never approves uploading, activating or sending. The
  // envelope must still say so at the moment it is used, not only when written.
  if (envelope.safety.leadUploadAuthorized !== false
    || envelope.safety.campaignActivationAuthorized !== false
    || envelope.safety.sendingAuthorized !== false) {
    throw new BoundedCampaignSourcingError("sourcing_safety_invalid");
  }
  if (config.instantly.paused_only !== true || config.instantly.activation_allowed !== false
    || config.instantly.sending_authorized !== false) {
    throw new BoundedCampaignSourcingError(
      "sourcing_instantly_safety_invalid",
      "The campaign is not in the paused, non-sending state that sourcing requires.",
    );
  }

  const approval = assertApprovedSourcingEnvelope(envelope, storedApproval);
  assertProviderCallsEnabled(config);
  assertWithinLeadCap(config, envelope.limits.maxTotalLeads);

  const runBudgetMicroUsd = boundedRunBudgetMicroUsd(config, envelope);
  if (runBudgetMicroUsd <= 0) {
    throw new BoundedCampaignSourcingError(
      "sourcing_run_budget_unavailable",
      "This campaign has no spending ceiling set for a sourcing run, so nothing paid may run.",
    );
  }
  return {
    campaignSlug: config.campaign_slug,
    environment: config.environment,
    approval,
    sync: sourcingEnvelopeSync(envelope, approval),
    envelopeSha256: sourcingEnvelopeFingerprint(envelope),
    runBudgetMicroUsd,
    maxDispatches: envelope.limits.maxProviderDispatches,
    maxTotalCandidates: envelope.limits.maxTotalCandidates,
    maxTotalLeads: envelope.limits.maxTotalLeads,
  };
}

/**
 * The in-process dispatch and money budget for a bounded sourcing run.
 *
 * It replaces the proof's fixed five-dispatch ceiling with the envelope's approved
 * dispatch count, and is defence in depth only: the campaign-wide cumulative gate in
 * Convex is authoritative, because it survives this process ending.
 */
export function boundedCampaignRunBudget(plan: BoundedCampaignSourcingPlan): RunCallBudget {
  return createRunCallBudget({
    maxDispatches: plan.maxDispatches,
    budgetMicroUsd: plan.runBudgetMicroUsd,
  });
}

/**
 * Start a bounded sourcing run, synchronizing the approved envelope first so the server
 * has verified it before the run exists.
 *
 * The order matters. A run that could contact a provider before its envelope was verified
 * and recorded would, for that window, be bounded only by its own run budget — which is
 * exactly the gap that made a per-run budget insufficient in the first place.
 */
export async function startBoundedSourcingRun(options: {
  config: CampaignConfig;
  envelope: SourcingEnvelope;
  storedApproval: unknown | null;
  state: PipelineStateClient & SourcingEnvelopeStateClient;
  runKey?: string;
  lockToken?: string;
}): Promise<{
  plan: BoundedCampaignSourcingPlan;
  started: StartedRun;
  /** The lock this run holds. Returned because every later call must prove it owns the run. */
  lockToken: string;
  budget: RunCallBudget;
}> {
  const plan = assertBoundedCampaignSourcingSafety(options.config, options.envelope, options.storedApproval);
  const lockToken = options.lockToken ?? crypto.randomUUID();
  // Synchronize first, so the server has verified the envelope for itself before the run
  // exists. The run then only names the fingerprint; it cannot introduce an envelope, and
  // a fingerprint the server has not verified is refused.
  const synced = await options.state.syncSourcingEnvelope({
    campaignSlug: options.config.campaign_slug,
    environment: options.config.environment,
    envelopeDocument: plan.sync.envelopeDocument,
    approvalRecord: plan.sync.approvalRecord,
  });
  if (synced.envelopeSha256 !== plan.envelopeSha256) {
    throw new BoundedCampaignSourcingError(
      "sourcing_envelope_identity_mismatch",
      "The saved lead-search limits did not match what the system recorded for this campaign.",
    );
  }
  const started = await options.state.start({
    campaignSlug: options.config.campaign_slug,
    environment: options.config.environment,
    runKey: options.runKey ?? `${options.config.environment}:${options.config.campaign_slug}:sourcing:${Date.now()}`,
    lockToken,
    lockDurationMs: options.config.pipeline.lock_timeout_seconds * 1_000,
    budgetMicroUsd: plan.runBudgetMicroUsd,
    sourcingEnvelopeSha256: plan.envelopeSha256,
  });
  return { plan, started, lockToken, budget: boundedCampaignRunBudget(plan) };
}

/** Load a campaign's envelope approval from the campaign directory. */
export async function loadCampaignSourcingApproval(campaignDirectory: string): Promise<unknown | null> {
  return await loadSourcingApproval(sourcingApprovalPath(campaignDirectory));
}

export { SourcingEnvelopeError };
