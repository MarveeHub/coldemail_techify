import {
  runScheduledSourcingIteration,
  type ScheduledSourcingEnvironment,
  type ScheduledSourcingOutcome,
} from "./scheduled-sourcing";

/**
 * The scheduled entry point: what a Railway firing actually does.
 *
 * It resolves the campaign from configuration and hands one iteration to the bounded
 * sourcing runtime. Nothing about which client is being worked on lives in this file or in
 * the image; the campaign is named by `TECHIFY_CAMPAIGN_SLUG`, and a firing without a usable
 * one refuses rather than guessing.
 *
 * Two switches must both be deliberate before anything happens: scheduled execution itself
 * has to be enabled here, and the campaign's own lead search has to be approved and within
 * its limits, which the sourcing runtime checks for itself. The first is off by default, so
 * a freshly deployed service is inert and says so.
 */

type ScheduledDependencies = {
  runIteration: typeof runScheduledSourcingIteration;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
};

const defaults: ScheduledDependencies = {
  runIteration: runScheduledSourcingIteration,
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

function line(outcome: ScheduledSourcingOutcome): string {
  return JSON.stringify(outcome);
}

export async function executeScheduledPipeline(
  environment: ScheduledSourcingEnvironment,
  dependencies: Partial<ScheduledDependencies> = {},
): Promise<number> {
  const runtime = { ...defaults, ...dependencies };
  const sourcingEnabled = environment.PIPELINE_SCHEDULE_ENABLED === "true";
  if (!sourcingEnabled) {
    // Nothing is loaded and nothing is contacted, so zero provider activity is a fact here.
    runtime.stdout(line({ status: "disabled", detail: "pipeline_schedule_disabled", providerCalls: 0 }));
    return 0;
  }

  const campaign = environment.TECHIFY_CAMPAIGN_SLUG;
  if (!campaign || !/^[a-z0-9][a-z0-9-]*$/.test(campaign)) {
    runtime.stderr(line({ status: "failed", detail: "campaign_slug_missing_or_invalid", providerCalls: 0 }));
    return 1;
  }

  const { outcome, exitCode } = await runtime.runIteration(campaign, environment);
  if (exitCode === 0) runtime.stdout(line(outcome));
  else runtime.stderr(line(outcome));
  return exitCode;
}
