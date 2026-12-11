import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
  if (typeof build.inputSchema !== "string") return null;
  try { return JSON.parse(build.inputSchema); } catch { return null; }
}

function semanticPricing(actor: Record<string, unknown>): unknown {
  const infos = Array.isArray(actor.pricingInfos) ? actor.pricingInfos : [];
  const current = record(infos.at(-1));
  const events = record(record(current.pricingPerEvent).actorChargeEvents);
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

function observedApifyContract(
  actorId: string,
  pinnedBuildId: string,
  actor: Record<string, unknown>,
  build: Record<string, unknown>,
) {
  return {
    actorId,
    actorPublicId: String(actor.id ?? ""),
    pinnedBuildId,
    pinnedBuildVersion: String(build.buildNumber ?? ""),
    permissionLevel: actor.actorPermissionLevel,
    inputSchemaSha256: hash(parsedInputSchema(build)),
    outputSchemaSha256: hash(record(build.actorDefinition).storages ?? null),
    pricingSha256: hash(semanticPricing(actor)),
  };
}

const ACTORS = [
  ["code_crafter/leads-finder", "0FRSVh6S4FR2DmRcR"],
  ["harvestapi/linkedin-profile-scraper", "e4ZOkNXYXUbMX2OSY"],
  ["account56/email-verifier", "65hd7pro94QewYDPa"],
] as const;

function actorIds(value: unknown, found: Set<string>): void {
  if (Array.isArray(value)) {
    for (const child of value) actorIds(child, found);
    return;
  }
  for (const [key, child] of Object.entries(record(value))) {
    if ((key === "actor_id" || key === "actorId") && typeof child === "string") found.add(child);
    else actorIds(child, found);
  }
}

async function campaignActorIds(campaignsPath: string): Promise<Set<string>> {
  const found = new Set<string>();
  const campaigns = await readdir(campaignsPath, { withFileTypes: true }).catch(() => []);
  for (const campaign of campaigns.filter((entry) => entry.isDirectory())) {
    const leadsPath = resolve(campaignsPath, campaign.name, "leads");
    const files = await readdir(leadsPath).catch(() => [] as string[]);
    for (const file of files.filter((name) => name.endsWith(".json"))) {
      try {
        actorIds(JSON.parse(await readFile(resolve(leadsPath, file), "utf8")), found);
      } catch {
        // A file that is not valid JSON names no tool; the pipeline reports it when it reads the file.
      }
    }
  }
  return found;
}

async function json(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`Apify metadata request failed with HTTP ${response.status}.`);
  const body = await response.json() as { data?: unknown };
  if (typeof body.data !== "object" || body.data === null || Array.isArray(body.data)) {
    throw new Error("Apify metadata response did not contain an object.");
  }
  return body.data as Record<string, unknown>;
}

async function main(): Promise<void> {
  const scriptDirectory = dirname(fileURLToPath(import.meta.url));
  const used = await campaignActorIds(resolve(scriptDirectory, "../campaigns"));
  const reviewedIds = new Set<string>(ACTORS.map(([actorId]) => actorId));
  const unreviewed = [...used].filter((actorId) => !reviewedIds.has(actorId));
  const notes = unreviewed.length > 0
    ? [`Named in a campaign but not reviewed, so the pipeline will not run them: ${unreviewed.join(", ")}.`]
    : [];
  const contracts = [];
  const prices: Record<string, unknown> = {};
  let codeCrafterEnums: Record<string, string[]> | null = null;
  for (const [actorId, buildId] of ACTORS) {
    const actorPath = actorId.replace("/", "~");
    const [actor, build] = await Promise.all([
      json(`https://api.apify.com/v2/acts/${actorPath}`),
      json(`https://api.apify.com/v2/actor-builds/${buildId}`),
    ]);
    contracts.push(observedApifyContract(actorId, buildId, actor, build));
    prices[actorId] = semanticPricing(actor);
    // Runs always use the pinned build, so a newer one is news, not drift.
    const latest = record(record(actor.taggedBuilds).latest);
    if (typeof latest.buildId === "string" && latest.buildId !== buildId) {
      notes.push(`Note: ${actorId} has a newer build ${String(latest.buildNumber ?? latest.buildId)}. `
        + `The template keeps running the reviewed build ${String(build.buildNumber ?? buildId)}, so this alone needs no action.`);
    }
    if (actorId === "code_crafter/leads-finder" && typeof build.inputSchema === "string") {
      const schema = record(JSON.parse(build.inputSchema));
      const properties = record(schema.properties);
      codeCrafterEnums = Object.fromEntries(Object.entries(properties).flatMap(([name, raw]) => {
        const property = record(raw);
        const values = Array.isArray(property.enum)
          ? property.enum
          : Array.isArray(record(property.items).enum) ? record(property.items).enum as unknown[] : [];
        return values.length > 0 && values.every((value) => typeof value === "string")
          ? [[name, values as string[]]]
          : [];
      }));
    }
  }
  if (process.argv.includes("--print")) {
    // The snapshot keeps only fingerprints, so show the prices behind them for the review.
    process.stdout.write(`${JSON.stringify(contracts.map((contract) => ({
      ...contract, pricing: prices[contract.actorId] })), null, 2)}\n`);
    return;
  }
  const snapshotPath = resolve(scriptDirectory, "../../pipeline/src/reviewed-apify-contracts.json");
  const enumSnapshotPath = resolve(scriptDirectory, "../../pipeline/src/reviewed-code-crafter-enums.json");
  if (process.argv.includes("--write-enums")) {
    if (!codeCrafterEnums) throw new Error("CodeCrafter input enums were unavailable.");
    await writeFile(enumSnapshotPath, `${JSON.stringify(codeCrafterEnums, null, 2)}\n`, "utf8");
  }
  const reviewed = JSON.parse(await readFile(snapshotPath, "utf8")) as Record<string, Record<string, unknown>>;
  const drift: string[] = [];
  for (const observed of contracts) {
    const expected = reviewed[observed.actorId];
    if (!expected) {
      drift.push(`${observed.actorId}: reviewed contract missing`);
      continue;
    }
    for (const key of Object.keys(observed)) {
      if (JSON.stringify(stable(observed[key as keyof typeof observed])) !== JSON.stringify(stable(expected[key]))) {
        drift.push(`${observed.actorId}: ${key} changed`);
      }
    }
  }
  const reviewedEnums = JSON.parse(await readFile(enumSnapshotPath, "utf8")) as Record<string, string[]>;
  if (JSON.stringify(stable(reviewedEnums)) !== JSON.stringify(stable(codeCrafterEnums))) {
    drift.push("code_crafter/leads-finder: accepted enum values changed");
  }
  const noteText = notes.map((note) => `${note}\n`).join("");
  if (drift.length > 0 && process.argv.includes("--accept")) {
    // The agent reviewed the drift with the client and the code fits the Actor as published now.
    // Saving the observed contract updates both gates: this audit and the paid-start check.
    await writeFile(snapshotPath, `${JSON.stringify(
      Object.fromEntries(contracts.map((contract) => [contract.actorId, contract])), null, 2)}\n`, "utf8");
    if (codeCrafterEnums) await writeFile(enumSnapshotPath, `${JSON.stringify(codeCrafterEnums, null, 2)}\n`, "utf8");
    process.stdout.write(`Saved the current Apify contracts. Accepted changes:\n- ${drift.join("\n- ")}\n`
      + `Run npm run build:pipeline before the next paid run. Update reviewed-actor-contracts.md to match.\n${noteText}`);
    return;
  }
  if (drift.length > 0) {
    throw new Error(`Apify contract drift. Review what changed with --print, adapt the code if needed, `
      + `then save it with --accept:\n- ${drift.join("\n- ")}\n${noteText}`.trimEnd());
  }
  process.stdout.write(`Apify contract audit passed for ${contracts.length} pinned Actors: ${
    contracts.map((contract) => contract.actorId).join(", ")}. No Actor was run.\n${noteText}`);
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
