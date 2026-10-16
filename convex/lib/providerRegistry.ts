/**
 * The reviewed Actor allowlist, mirrored server-side.
 *
 * The pipeline has the same table in `pipeline/src/providers/registry.ts`. It is repeated
 * here because the server must be able to refuse an unreviewed Actor on its own account
 * rather than because the caller said the Actor was fine. The two copies are pinned to
 * each other by `tests/convex/sourcing-envelope-verification.test.ts`, so adding an Actor
 * on one side without the other fails the suite.
 */

export const PROVIDER_STAGES = [
  "source_leads",
  "employment_validation",
  "email_enrichment",
  "email_verification",
] as const;
export type ProviderStage = typeof PROVIDER_STAGES[number];

export const PROVIDER_REGISTRY: Record<string, { stage: ProviderStage; actorId: string }> = {
  code_crafter: { stage: "source_leads", actorId: "code_crafter/leads-finder" },
  harvest: { stage: "employment_validation", actorId: "harvestapi/linkedin-profile-scraper" },
  harvest_email: { stage: "email_enrichment", actorId: "harvestapi/linkedin-profile-scraper" },
  million: { stage: "email_verification", actorId: "account56/email-verifier" },
};

export function isProviderStage(value: unknown): value is ProviderStage {
  return typeof value === "string" && (PROVIDER_STAGES as readonly string[]).includes(value);
}
