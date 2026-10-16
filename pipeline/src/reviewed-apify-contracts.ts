import { createHash } from "node:crypto";
import reviewedContracts = require("./reviewed-apify-contracts.json");

/**
 * What must still match before a paid run: everything that changes what the pinned build
 * does or costs. A newer build published by the Actor's author is not part of it, because
 * runs always use the pinned build; the audit reports a newer build as a note only.
 */
export type ReviewedApifyContract = {
  actorId: string;
  actorPublicId: string;
  pinnedBuildId: string;
  pinnedBuildVersion: string;
  permissionLevel: "FULL_PERMISSIONS" | "LIMITED_PERMISSIONS";
  inputSchemaSha256: string;
  outputSchemaSha256: string;
  pricingSha256: string;
};

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => [key, stable(child)]));
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

function parsedInputSchema(build: Record<string, unknown>): unknown {
  const input = build.inputSchema;
  if (typeof input !== "string") return null;
  try {
    return JSON.parse(input);
  } catch {
    return null;
  }
}

function semanticPricing(actor: Record<string, unknown>): unknown {
  const infos = Array.isArray(actor.pricingInfos) ? actor.pricingInfos : [];
  const current = record(infos.at(-1));
  const pricingPerEvent = record(current.pricingPerEvent);
  const events = record(pricingPerEvent.actorChargeEvents);
  return {
    pricingModel: current.pricingModel ?? null,
    minimalMaxTotalChargeUsd: current.minimalMaxTotalChargeUsd ?? null,
    pricePerUnitUsd: current.pricePerUnitUsd ?? null,
    unitName: current.unitName ?? null,
    actorChargeEvents: Object.fromEntries(Object.entries(events).map(([name, raw]) => {
      const event = record(raw);
      return [name, {
        eventPriceUsd: event.eventPriceUsd ?? null,
        eventTieredPricingUsd: event.eventTieredPricingUsd ?? null,
        isOneTimeEvent: event.isOneTimeEvent ?? false,
        isPrimaryEvent: event.isPrimaryEvent ?? false,
      }];
    })),
  };
}

export function observedApifyContract(
  actorId: string,
  pinnedBuildId: string,
  actor: Record<string, unknown>,
  build: Record<string, unknown>,
): ReviewedApifyContract {
  return {
    actorId,
    actorPublicId: String(actor.id ?? ""),
    pinnedBuildId,
    pinnedBuildVersion: String(build.buildNumber ?? ""),
    permissionLevel: actor.actorPermissionLevel === "FULL_PERMISSIONS"
      ? "FULL_PERMISSIONS"
      : "LIMITED_PERMISSIONS",
    inputSchemaSha256: hash(parsedInputSchema(build)),
    outputSchemaSha256: hash(record(build.actorDefinition).storages ?? null),
    pricingSha256: hash(semanticPricing(actor)),
  };
}

export const REVIEWED_APIFY_CONTRACTS = reviewedContracts as Readonly<Record<string, ReviewedApifyContract>>;

export function apifyContractDrift(
  actorId: string,
  pinnedBuildId: string,
  actor: Record<string, unknown>,
  build: Record<string, unknown>,
): string[] {
  const reviewed = REVIEWED_APIFY_CONTRACTS[actorId];
  if (!reviewed || reviewed.pinnedBuildId !== pinnedBuildId) return ["reviewed_contract_missing"];
  const observed = observedApifyContract(actorId, pinnedBuildId, actor, build);
  return (Object.keys(reviewed) as Array<keyof ReviewedApifyContract>)
    .filter((key) => reviewed[key] !== observed[key])
    .map((key) => `apify_contract_${key}_changed`);
}
