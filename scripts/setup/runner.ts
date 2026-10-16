import { runPreflight, type PreflightResult } from "./preflight.ts";
import {
  createFreshSetupState,
  inspectSetupState,
  recordSuccessfulPreflight,
  writeSetupState,
  type SetupState,
} from "./state.ts";

export type SetupRunOutcome = "fresh_started" | "resumed" | "resume_declined" | "already_complete";

export type SetupRunResult = {
  outcome: SetupRunOutcome;
  preflight: PreflightResult;
  state: SetupState | null;
};

export async function runSetupFoundation(options: {
  root: string;
  nodeVersion?: string;
  npmVersion?: string;
  now?: Date;
  confirmResume: (state: SetupState) => Promise<boolean>;
  report?: (message: string) => void;
}): Promise<SetupRunResult> {
  const report = options.report ?? (() => undefined);
  report("Checking this computer and starter folder...");
  const preflight = await runPreflight(options);
  for (const check of preflight.checks) report(`✓ ${check.message}`);

  const inspection = await inspectSetupState(options.root);
  if (inspection.kind === "fresh") {
    const state = createFreshSetupState(options.now);
    await writeSetupState(options.root, state);
    report("A new setup has been started. Your progress can be resumed later.");
    return { outcome: "fresh_started", preflight, state };
  }

  if (inspection.kind === "complete") {
    report("Setup is already complete. No existing progress was changed.");
    return { outcome: "already_complete", preflight, state: inspection.state };
  }

  report("An incomplete setup was found.");
  if (!(await options.confirmResume(inspection.state))) {
    report("Setup was left unchanged.");
    return { outcome: "resume_declined", preflight, state: inspection.state };
  }

  const state = recordSuccessfulPreflight(inspection.state, options.now);
  await writeSetupState(options.root, state);
  report("Setup resumed safely from the existing progress.");
  return { outcome: "resumed", preflight, state };
}
