import type { CampaignConfig } from "./config";

/**
 * Two campaign-config controls that existed, were validated, and were then never
 * read by anything that could act on them.
 *
 * `pipeline.provider_calls_enabled` was a declared kill switch for all paid provider
 * activity, and `pipeline.lead_cap` was a declared ceiling on how many leads a
 * campaign may produce. A control that is only validated is not a control, so both
 * are enforced here, on the executable path, before any provider client is built.
 */

export class ProviderActivityError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "ProviderActivityError";
  }
}

/**
 * Refuse every paid provider call when the campaign's own switch is off. Absent is
 * treated as off: a campaign that never said provider calls are permitted has not
 * permitted them.
 */
export function assertProviderCallsEnabled(config: Pick<CampaignConfig, "pipeline">): void {
  if (config.pipeline?.provider_calls_enabled !== true) {
    throw new ProviderActivityError(
      "provider_calls_disabled",
      "This campaign's technical setup does not currently permit calls to outside services.",
    );
  }
}

/**
 * Refuse a plan that could produce more leads than the campaign's declared ceiling.
 * Checked against the plan rather than after the fact, so the cap bounds what is
 * attempted instead of describing what already happened.
 */
export function assertWithinLeadCap(
  config: Pick<CampaignConfig, "pipeline">,
  plannedLeads: number,
): void {
  const cap = config.pipeline?.lead_cap;
  if (!Number.isSafeInteger(cap) || (cap as number) < 1) {
    throw new ProviderActivityError("lead_cap_missing", "This campaign has no lead limit set, so sourcing cannot start.");
  }
  if (!Number.isSafeInteger(plannedLeads) || plannedLeads < 1) {
    throw new ProviderActivityError("lead_plan_invalid", "The number of leads to source is not a usable whole number.");
  }
  if (plannedLeads > (cap as number)) {
    throw new ProviderActivityError(
      "lead_cap_exceeded",
      `This campaign's lead limit is ${cap}, which is fewer than the ${plannedLeads} the search would keep.`,
    );
  }
}
