import { normalizeWebsite } from "./schema.ts";

export type PresentationSuggestion = {
  original: string;
  suggested: string;
  reason: string;
};

const INITIALISMS = new Set(["ai", "b2b", "b2c", "crm", "erp", "saas"]);

export function suggestBrandPresentation(value: string): PresentationSuggestion | null {
  const original = value.trim();
  const suggested = original.replace(/[\t ]+/g, " ").split(" ").map((part) => {
    const lower = part.toLowerCase();
    if (INITIALISMS.has(lower)) return lower.toUpperCase();
    if (part === lower) return `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
    return part;
  }).join(" ");
  if (suggested === original) return null;
  return {
    original,
    suggested,
    reason: "This capitalization is usually easier to read in email copy.",
  };
}

export function normalizeClientWebsite(value: string): string {
  return normalizeWebsite(value);
}
