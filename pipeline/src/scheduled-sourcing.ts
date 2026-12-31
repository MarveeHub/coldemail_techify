import {
  executeBoundedSourcing,
  type BoundedSourcingCommandResult,
} from "./bounded-sourcing-command";
import { executeBackgroundUpload } from "./background-upload-command";

/**
 * One background sourcing iteration, shaped for a scheduled container.
 *
 * Railway starts this process on a schedule, it does one safe piece of work, and it exits.
 * Nothing here is a loop, a server, or a scheduler: the platform owns the repetition, and
 * this owns the guarantee that a single firing cannot exceed what the client approved.
 *
 * Every gate is the one the interactive lead search already uses. This file adds no
 * permission of its own, and deliberately cannot: it calls the same bounded sourcing entry
 * point, which refuses before a credential is read if the envelope is unapproved, the
 * campaign is not paused, provider calls are switched off, or the approved money, candidate
 * or dispatch allowance is used up.
 *
 * What it does add is the behaviour a background runner needs and an interactive one does
 * not. Which batch to work on is resolved from the database rather than named by a person,
 * so a firing that follows a killed container reattaches to the provider run that container
 * had already paid for. And a run held by another firing's lock is an ordinary outcome
 * rather than a failure, because the lock is what stops two containers sourcing at once.
 *
 * Sourcing is the whole job. Verified leads are saved and the process stops there. It has no
 * path to the sequencer at all: no upload, no activation, no sending. Those stay separate
 * human decisions and no schedule can stand in for one.
 */

/** What one firing did, in terms an operator reading a deployment log can act on. */
export type ScheduledSourcingOutcome = {
  status: "disabled" | "complete" | "in_progress" | "stopped" | "overlapping" | "blocked" | "failed";
  /** A fixed internal code. Never a message, which could carry a path or an identifier. */
  detail: string;
  /** The designed plain-language outcome, present only where the run produced one. */
  reason?: string;
  /** The internal stop code, used to decide whether a person needs telling. */
  stoppedReason?: string;
  stage?: string;
  counters?: Record<string, number>;
  /** Present only where zero provider activity is a fact rather than an assumption. */
  providerCalls?: 0;
  upload?: { selected: number; uploaded: number; alreadyUploaded: number; needsReview: number; mayHaveMore: boolean };
  /** For a sliced search: the slice's filter values, and how many slices finished before it. */
  segment?: { filters: Record<string, string[]>; searchedBefore: number };
};

export type ScheduledSourcingEnvironment = Record<string, string | undefined>;

export type ScheduledSourcingDependencies = {
  runSourcing: (options: {
    campaign: string;
    environment: ScheduledSourcingEnvironment;
    batchNumber: "next";
    leads?: { kind: "held" };
  }) => Promise<BoundedSourcingCommandResult>;
  runUpload: (options: { campaign: string; environment: ScheduledSourcingEnvironment }) =>
    Promise<{ selected: number; uploaded: number; alreadyUploaded: number; needsReview: number; mayHaveMore: boolean }>;
};

const defaults: ScheduledSourcingDependencies = {
  runSourcing: (options) => executeBoundedSourcing(options),
  runUpload: (options) => executeBackgroundUpload(options),
};

/** Normal ends of the search, reported as a clean stop that has contacted nothing. */
const TERMINAL_SOURCING_CODES = new Set([
  "sourcing_query_space_exhausted", "sourcing_envelope_exhausted", "sourcing_weekly_budget_reached",
]);

/**
 * A lock held by another firing, which is the mechanism working rather than a fault.
 *
 * A batch that stopped mid-provider deliberately leaves its run open so the next firing can
 * reattach, and the campaign's own lock timeout decides when that becomes possible. Until
 * then a firing finds the run held, does nothing, and exits cleanly.
 */
const EXPECTED_QUIET_CODES = new Set(["sourcing_run_overlapping", "upload_run_overlapping"]);

/**
 * The internal vocabulary is fixed and safe to log. Anything outside it is not this
 * product's code and is replaced wholesale rather than trimmed, because a half-redacted
 * internal message is still an internal message and may carry a path, a token or a row.
 */
export function safeFailureCode(error: unknown): string | null {
  const code = (error as { code?: unknown })?.code;
  if (typeof code !== "string") return null;
  return /^[a-z0-9_]{1,80}$/.test(code) ? code : null;
}

export function scheduledSourcingOutcome(result: BoundedSourcingCommandResult): ScheduledSourcingOutcome {
  const { result: batch } = result;
  const status = batch.status === "checkpoint_complete" ? "complete" : batch.status;
  return {
    status,
    detail: `sourcing_batch_${status}`,
    ...(batch.reason === undefined ? {} : { reason: batch.reason }),
    ...(batch.stoppedReason === undefined ? {} : { stoppedReason: batch.stoppedReason }),
    stage: batch.stage,
    counters: { ...batch.counters },
    ...(result.launch?.segment === undefined ? {} : { segment: result.launch.segment }),
  };
}

/**
 * Run one bounded sourcing iteration for the configured campaign.
 *
 * Returns the outcome and the process exit code together. The normal lifecycle — finished,
 * still running, stopped at an approved limit, or waiting on another firing's lock — exits
 * `0`, because a scheduled job that goes red every time a campaign reaches its approved
 * ceiling teaches an operator to ignore it. A refused gate or an unexpected fault exits `1`,
 * because those need a person.
 */
export async function runScheduledSourcingIteration(
  campaign: string,
  environment: ScheduledSourcingEnvironment,
  dependencies: Partial<ScheduledSourcingDependencies> = {},
): Promise<{ outcome: ScheduledSourcingOutcome; exitCode: number }> {
  const runtime = { ...defaults, ...dependencies };
  try {
    let outcome: ScheduledSourcingOutcome;
    try {
      // Unsure leads the client has decided on go first: they are already found, so they
      // cost only their checks. With none waiting, the firing runs the next search batch.
      let result: BoundedSourcingCommandResult;
      try {
        result = await runtime.runSourcing({ campaign, environment, batchNumber: "next", leads: { kind: "held" } });
      } catch (error) {
        if (safeFailureCode(error) !== "held_nothing_to_release") throw error;
        result = await runtime.runSourcing({ campaign, environment, batchNumber: "next" });
      }
      outcome = scheduledSourcingOutcome(result);
    } catch (error) {
      const code = safeFailureCode(error);
      if (code === null || !TERMINAL_SOURCING_CODES.has(code)) throw error;
      outcome = { status: "stopped", detail: code, providerCalls: 0 };
    }
    if (outcome.status === "failed") return { outcome, exitCode: 1 };
    if (environment.PIPELINE_UPLOAD_ENABLED === "true") {
      try {
        outcome.upload = await runtime.runUpload({ campaign, environment });
      } catch (error) {
        if (safeFailureCode(error) !== null) throw error;
        // Sourcing finished and is saved. Name the step that failed rather than blaming it.
        return { outcome: { ...outcome, status: "failed", detail: "upload_failed" }, exitCode: 1 };
      }
    }
    return { outcome, exitCode: 0 };
  } catch (error) {
    const code = safeFailureCode(error);
    if (code !== null && EXPECTED_QUIET_CODES.has(code)) {
      return { outcome: { status: "overlapping", detail: code, providerCalls: 0 }, exitCode: 0 };
    }
    // A coded refusal is a gate that held. It is reported, never retried here: retrying a
    // paid step because a schedule fired again is exactly what a background runner must not do.
    if (code !== null) return { outcome: { status: "blocked", detail: code }, exitCode: 1 };
    return { outcome: { status: "failed", detail: "sourcing_failed" }, exitCode: 1 };
  }
}
