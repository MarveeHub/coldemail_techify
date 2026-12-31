import type { Environment } from "./config";

/**
 * Evidence of the client's approved sourcing envelope, sent so the server can verify it.
 *
 * The document and the approval record travel together and no ceiling does. The server
 * re-validates the document, recomputes its fingerprint, checks the approval against it,
 * and derives every bound it will enforce from what it verified, so there is no number
 * here for a caller to overstate.
 */
export type SourcingEnvelopeSyncInput = {
  campaignSlug: string;
  environment: Environment;
  envelopeDocument: unknown;
  approvalRecord: unknown;
};

export type SourcingEnvelopeSyncResult = {
  campaignId: string;
  envelopeSha256: string;
  recorded: boolean;
};

/** What the approved envelope has left, as the server counts it. */
export type SourcingAllowance =
  | { approved: false; reason: string }
  | {
    approved: true;
    campaignId: string;
    envelopeSha256: string;
    maxTotalLeads: number | null;
    remainingCandidates: number;
    remainingMicroUsd: number;
    remainingDispatches: number;
    spentMicroUsd: number;
    committedMicroUsd: number;
    usedCandidates: number;
    usedDispatches: number;
    /** The envelope's weekly limit, or null when it has none. Older servers omit these. */
    weeklyLimitMicroUsd?: number | null;
    /** Spent or committed in the last 7 days. */
    weeklyUsedMicroUsd?: number;
    /** What is left of the total alone, before the weekly limit narrows it. */
    totalRemainingMicroUsd?: number;
    /** Which limit set `remainingMicroUsd`: the total, or the weekly limit. */
    limitedBy?: "total" | "weekly";
  };

/**
 * The sourcing half of the state client, kept separate from `PipelineStateClient`.
 */
export interface SourcingEnvelopeStateClient {
  syncSourcingEnvelope(input: SourcingEnvelopeSyncInput): Promise<SourcingEnvelopeSyncResult>;
  sourcingAllowance(input: { campaignSlug: string; environment: Environment }): Promise<SourcingAllowance>;
}

export type StartRunInput = {
  campaignSlug: string;
  environment: Environment;
  runKey: string;
  lockToken: string;
  lockDurationMs: number;
  /** Approved run spend ceiling in micro-USD, fixed for the life of the run. */
  budgetMicroUsd: number;
  /**
   * The envelope this run works under, named by the fingerprint the server already
   * verified and recorded. Only the fingerprint crosses this boundary; the server refuses
   * a run that names an envelope it has not verified. A run that buys no leads omits it.
   */
  sourcingEnvelopeSha256?: string;
};

export type StartedRun = {
  started: boolean;
  reason: string;
  runId: string;
  campaignId: string;
  status: string;
  lockExpiresAt: number;
};

export interface PipelineStateClient {
  start(input: StartRunInput): Promise<StartedRun>;
  finish(input: { runId: string; environment: Environment; lockToken: string }): Promise<void>;
  fail(input: { runId: string; environment: Environment; lockToken: string; errorCode: string }): Promise<void>;
}
