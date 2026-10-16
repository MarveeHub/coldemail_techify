export const PROVIDER_STAGES = [
  "source_leads",
  "employment_validation",
  "email_enrichment",
  "email_verification",
] as const;
export type ProviderStage = typeof PROVIDER_STAGES[number];

// The registry is the allowlist: one reviewed Actor per stage. A campaign may only
// name keys that appear here, so no Actor can enter a run without first being
// reviewed into this file.
export const PROVIDER_REGISTRY = {
  code_crafter: { stage: "source_leads", actorId: "code_crafter/leads-finder" },
  harvest: { stage: "employment_validation", actorId: "harvestapi/linkedin-profile-scraper" },
  harvest_email: { stage: "email_enrichment", actorId: "harvestapi/linkedin-profile-scraper" },
  million: { stage: "email_verification", actorId: "account56/email-verifier" },
} as const satisfies Record<string, { stage: ProviderStage; actorId: string }>;

export type ProviderRegistryKey = keyof typeof PROVIDER_REGISTRY;

export function isRegisteredProvider(providerKey: string): providerKey is ProviderRegistryKey {
  return Object.prototype.hasOwnProperty.call(PROVIDER_REGISTRY, providerKey);
}
