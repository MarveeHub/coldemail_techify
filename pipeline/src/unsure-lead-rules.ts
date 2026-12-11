import { readFile, rename, writeFile } from "node:fs/promises";

/**
 * The client's standing decisions about unsure leads.
 *
 * The qualifier calls a lead unsure (`insufficient_evidence`) when a fact is missing or only
 * slightly outside an approximate target. Such a lead is not trash, so it is never dropped
 * silently: it is held, grouped by the qualifier's blocking code, and the client includes or
 * drops each group once. The decision is saved here and applies to every later batch, so the
 * client is asked only about a kind of unsure lead they have not decided yet.
 */
export const UNSURE_RULES_FILE = "unsure-lead-rules.json";

export type UnsureDecision = "include" | "drop";

export type UnsureLeadRule = { decision: UnsureDecision; decided_at: string; statement: string };

export type UnsureLeadRules = { schema_version: 1; rules: Record<string, UnsureLeadRule> };

const CODE = /^[a-z0-9_]{3,100}$/;

export class UnsureLeadRulesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsureLeadRulesError";
  }
}

export async function loadUnsureLeadRules(path: string): Promise<UnsureLeadRules> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { schema_version: 1, rules: {} };
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<UnsureLeadRules>;
  if (parsed.schema_version !== 1 || typeof parsed.rules !== "object" || parsed.rules === null) {
    throw new UnsureLeadRulesError("The saved decisions about unsure leads could not be read.");
  }
  for (const [code, rule] of Object.entries(parsed.rules)) {
    if (!CODE.test(code) || (rule?.decision !== "include" && rule?.decision !== "drop")
      || typeof rule.statement !== "string" || !rule.statement.trim()) {
      throw new UnsureLeadRulesError(`The saved decision for "${code}" is not valid.`);
    }
  }
  return parsed as UnsureLeadRules;
}

/**
 * What the saved rules say about one unsure lead.
 *
 * A single dropped reason drops the lead. A lead is included only when every reason it was
 * unsure about has been included; otherwise it stays held for the client.
 */
export function unsureVerdict(codes: string[], rules: UnsureLeadRules): UnsureDecision | "held" {
  if (codes.length === 0) return "held";
  if (codes.some((code) => rules.rules[code]?.decision === "drop")) return "drop";
  return codes.every((code) => rules.rules[code]?.decision === "include") ? "include" : "held";
}

export async function saveUnsureDecision(path: string, input: {
  code: string; decision: UnsureDecision; statement: string; decidedAt: Date;
}): Promise<UnsureLeadRules> {
  if (!CODE.test(input.code)) throw new UnsureLeadRulesError(`"${input.code}" is not a reason code.`);
  if (input.decision !== "include" && input.decision !== "drop") {
    throw new UnsureLeadRulesError("The decision must be include or drop.");
  }
  const statement = input.statement.trim();
  if (!statement) throw new UnsureLeadRulesError("The client's own words are needed to save a decision.");
  const rules = await loadUnsureLeadRules(path);
  rules.rules[input.code] = { decision: input.decision, decided_at: input.decidedAt.toISOString(), statement };
  const sorted = Object.fromEntries(Object.entries(rules.rules).sort(([a], [b]) => a.localeCompare(b)));
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ schema_version: 1, rules: sorted }, null, 2)}\n`, "utf8");
  await rename(temporary, path);
  return { schema_version: 1, rules: sorted };
}
