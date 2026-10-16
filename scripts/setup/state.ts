import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { inspectCredential } from "./environment.ts";

export const SETUP_STATE_SCHEMA_VERSION = 3;
export const DEFAULT_SETUP_STATE_PATH = ".techify/setup-state.json";

export type SetupStatus = "in_progress" | "complete";
export type SetupValidationStatus = "pending" | "passed" | "failed";
export type CredentialStatus = "missing" | "available_unvalidated" | "validated";
/**
 * The services whose keys the client enters through the secure prompt.
 *
 * Convex is deliberately absent. Its deploy key, deployment address and service token are
 * created by the guided database step rather than typed by anyone, so tracking a
 * "credential status" for it here would report `missing` forever on a campaign whose
 * database is set up and working.
 */
export const CREDENTIAL_PROVIDER_NAMES = ["instantly", "apify", "inbox_insiders"] as const;
export type CredentialProviderName = (typeof CREDENTIAL_PROVIDER_NAMES)[number];
export type CredentialStatuses = Record<CredentialProviderName, CredentialStatus>;
export const DEFAULT_CREDENTIAL_STATUSES: CredentialStatuses = {
  instantly: "missing",
  apify: "missing",
  inbox_insiders: "missing",
};

export type SetupValidation = {
  status: SetupValidationStatus;
  checkedAt: string;
  outcome?: "validated" | "invalid" | "insufficient_permission" | "unavailable_or_uncertain";
  diagnosticCode?: string;
  capability?: string;
};

export type SetupState = {
  schemaVersion: typeof SETUP_STATE_SCHEMA_VERSION;
  setupStatus: SetupStatus;
  activeCampaignSlug: string | null;
  completedSections: string[];
  credentialStatuses: CredentialStatuses;
  validations: Record<string, SetupValidation>;
  createdAt: string;
  updatedAt: string;
};

export type SetupStateInspection =
  | { kind: "fresh"; path: string }
  | { kind: "incomplete"; path: string; state: SetupState }
  | { kind: "complete"; path: string; state: SetupState };

export class SetupStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupStateError";
  }
}

const ALLOWED_STATE_KEYS = new Set([
  "schemaVersion",
  "setupStatus",
  "activeCampaignSlug",
  "completedSections",
  "credentialStatuses",
  "validations",
  "createdAt",
  "updatedAt",
]);

const SECRET_KEY_PATTERN = /(?:api.?key|authorization|credential|password|private.?key|secret|token)/i;
const SECTION_PATTERN = /^[a-z][a-z0-9_-]*$/;
const CAMPAIGN_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function assertNoSecretKeys(value: unknown, path = "setup state"): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecretKeys(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (key !== "credentialStatuses" && SECRET_KEY_PATTERN.test(key)) {
      throw new SetupStateError(`${path} cannot contain secret field '${key}'`);
    }
    assertNoSecretKeys(child, `${path}.${key}`);
  }
}

function assertStringList(value: unknown, field: string): asserts value is string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !SECTION_PATTERN.test(item))) {
    throw new SetupStateError(`${field} must contain only valid setup section names`);
  }
  if (new Set(value).size !== value.length) {
    throw new SetupStateError(`${field} cannot contain duplicates`);
  }
}

export function assertValidSetupState(value: unknown): asserts value is SetupState {
  assertNoSecretKeys(value);
  if (!isRecord(value)) throw new SetupStateError("setup state must be a JSON object");
  const unexpected = Object.keys(value).filter((key) => !ALLOWED_STATE_KEYS.has(key));
  if (unexpected.length > 0) throw new SetupStateError(`setup state contains unsupported field '${unexpected[0]}'`);
  if (value.schemaVersion !== SETUP_STATE_SCHEMA_VERSION) {
    throw new SetupStateError(
      `setup state schema version is incompatible; expected ${SETUP_STATE_SCHEMA_VERSION}`,
    );
  }
  if (value.setupStatus !== "in_progress" && value.setupStatus !== "complete") {
    throw new SetupStateError("setupStatus must be 'in_progress' or 'complete'");
  }
  if (value.activeCampaignSlug !== null
    && (typeof value.activeCampaignSlug !== "string" || !CAMPAIGN_SLUG_PATTERN.test(value.activeCampaignSlug))) {
    throw new SetupStateError("activeCampaignSlug must be null or a lowercase campaign slug");
  }
  const completedSections = value.completedSections;
  assertStringList(completedSections, "completedSections");
  if (!isRecord(value.credentialStatuses)) throw new SetupStateError("credentialStatuses must be an object");
  const credentialNames = Object.keys(value.credentialStatuses);
  if (credentialNames.length !== CREDENTIAL_PROVIDER_NAMES.length
    || credentialNames.some((name) => !(CREDENTIAL_PROVIDER_NAMES as readonly string[]).includes(name))) {
    throw new SetupStateError("credentialStatuses must contain exactly Instantly, Apify, and Inbox Insiders");
  }
  for (const name of CREDENTIAL_PROVIDER_NAMES) {
    const status = value.credentialStatuses[name];
    if (!(["missing", "available_unvalidated", "validated"] as unknown[]).includes(status)) {
      throw new SetupStateError(`credential status '${name}' is malformed`);
    }
  }
  if (!isRecord(value.validations)) throw new SetupStateError("validations must be an object");
  for (const [name, validation] of Object.entries(value.validations)) {
    if (!SECTION_PATTERN.test(name) || !isRecord(validation)) {
      throw new SetupStateError("validations contains an invalid entry");
    }
    const keys = Object.keys(validation);
    const supported = new Set(["status", "checkedAt", "outcome", "diagnosticCode", "capability"]);
    if (!keys.includes("status") || !keys.includes("checkedAt") || keys.some((key) => !supported.has(key))) {
      throw new SetupStateError(`validation '${name}' has unsupported fields`);
    }
    if (!(["pending", "passed", "failed"] as unknown[]).includes(validation.status)
      || !isIsoTimestamp(validation.checkedAt)) {
      throw new SetupStateError(`validation '${name}' is malformed`);
    }
    if (validation.outcome !== undefined
      && !(["validated", "invalid", "insufficient_permission", "unavailable_or_uncertain"] as unknown[])
        .includes(validation.outcome)) {
      throw new SetupStateError(`validation '${name}' has an unsupported outcome`);
    }
    if (validation.diagnosticCode !== undefined
      && (typeof validation.diagnosticCode !== "string" || !SECTION_PATTERN.test(validation.diagnosticCode))) {
      throw new SetupStateError(`validation '${name}' has an invalid diagnostic code`);
    }
    if (validation.capability !== undefined
      && (typeof validation.capability !== "string" || !validation.capability.trim() || validation.capability.length > 200)) {
      throw new SetupStateError(`validation '${name}' has an invalid capability description`);
    }
  }
  if (!isIsoTimestamp(value.createdAt) || !isIsoTimestamp(value.updatedAt)) {
    throw new SetupStateError("createdAt and updatedAt must be valid timestamps");
  }
}

export function createFreshSetupState(now = new Date()): SetupState {
  const timestamp = now.toISOString();
  return {
    schemaVersion: SETUP_STATE_SCHEMA_VERSION,
    setupStatus: "in_progress",
    activeCampaignSlug: null,
    completedSections: ["preflight"],
    credentialStatuses: { ...DEFAULT_CREDENTIAL_STATUSES },
    validations: { preflight: { status: "passed", checkedAt: timestamp } },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function recordCredentialStatus(
  state: SetupState,
  name: CredentialProviderName,
  status: CredentialStatus,
  now = new Date(),
): SetupState {
  assertValidSetupState(state);
  if (!SECTION_PATTERN.test(name)) throw new SetupStateError("credential name is invalid");
  const updated: SetupState = {
    ...state,
    credentialStatuses: { ...state.credentialStatuses, [name]: status },
    updatedAt: now.toISOString(),
  };
  assertValidSetupState(updated);
  return updated;
}

export function recordSuccessfulPreflight(state: SetupState, now = new Date()): SetupState {
  assertValidSetupState(state);
  const timestamp = now.toISOString();
  return {
    ...state,
    completedSections: state.completedSections.includes("preflight")
      ? [...state.completedSections]
      : [...state.completedSections, "preflight"],
    validations: { ...state.validations, preflight: { status: "passed", checkedAt: timestamp } },
    updatedAt: timestamp,
  };
}

export function recordSectionComplete(state: SetupState, section: string, now = new Date()): SetupState {
  assertValidSetupState(state);
  if (!SECTION_PATTERN.test(section)) throw new SetupStateError("setup section name is invalid");
  const updated: SetupState = {
    ...state,
    completedSections: state.completedSections.includes(section)
      ? [...state.completedSections]
      : [...state.completedSections, section],
    updatedAt: now.toISOString(),
  };
  assertValidSetupState(updated);
  return updated;
}

export function recordSectionPending(state: SetupState, section: string, now = new Date()): SetupState {
  assertValidSetupState(state);
  if (!SECTION_PATTERN.test(section)) throw new SetupStateError("setup section name is invalid");
  const updated: SetupState = {
    ...state,
    completedSections: state.completedSections.filter((entry) => entry !== section),
    updatedAt: now.toISOString(),
  };
  assertValidSetupState(updated);
  return updated;
}

export function completeSetupState(state: SetupState, campaignSlug: string, now = new Date()): SetupState {
  assertValidSetupState(state);
  if (!CAMPAIGN_SLUG_PATTERN.test(campaignSlug)) throw new SetupStateError("campaign slug is invalid");
  const updated: SetupState = {
    ...state,
    setupStatus: "complete",
    activeCampaignSlug: campaignSlug,
    updatedAt: now.toISOString(),
  };
  assertValidSetupState(updated);
  return updated;
}

function migrateLegacySetupState(value: unknown): unknown {
  if (!isRecord(value) || (value.schemaVersion !== 1 && value.schemaVersion !== 2)) return value;
  const legacyStatuses = isRecord(value.credentialStatuses) ? value.credentialStatuses : {};
  const statuses = Object.fromEntries(Object.entries(legacyStatuses).map(([name, status]) => [
    name,
    status === "deferred" ? "missing" : status,
  ]));
  const { deferredSections: _discarded, ...rest } = value;
  return {
    ...rest,
    schemaVersion: SETUP_STATE_SCHEMA_VERSION,
    credentialStatuses: { ...DEFAULT_CREDENTIAL_STATUSES, ...statuses },
  };
}

export function normalizeInboxInsidersCredentialState(
  state: SetupState,
  savedCredentialExists: boolean,
): SetupState {
  assertValidSetupState(state);
  const current = state.credentialStatuses.inbox_insiders;
  const normalizedStatus: CredentialStatus = savedCredentialExists
    ? "available_unvalidated"
    : "missing";
  const validations = { ...state.validations };
  const hadStaleValidation = Object.prototype.hasOwnProperty.call(validations, "inbox_insiders_auth");
  delete validations.inbox_insiders_auth;
  if (current === normalizedStatus && !hadStaleValidation) return state;
  const normalized: SetupState = {
    ...state,
    credentialStatuses: { ...state.credentialStatuses, inbox_insiders: normalizedStatus },
    validations,
  };
  assertValidSetupState(normalized);
  return normalized;
}

export async function inspectSetupState(root: string): Promise<SetupStateInspection> {
  const path = resolve(root, DEFAULT_SETUP_STATE_PATH);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return { kind: "fresh", path };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SetupStateError(`Existing setup state at ${DEFAULT_SETUP_STATE_PATH} is not valid JSON. It was not changed.`);
  }
  try {
    parsed = migrateLegacySetupState(parsed);
    assertValidSetupState(parsed);
    const inboxInsiders = await inspectCredential(root, "INBOX_INSIDERS_API_KEY");
    parsed = normalizeInboxInsidersCredentialState(parsed, inboxInsiders.presence !== "absent");
    assertValidSetupState(parsed);
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown validation error";
    throw new SetupStateError(`Existing setup state at ${DEFAULT_SETUP_STATE_PATH} is invalid: ${message}. It was not changed.`);
  }
  return parsed.setupStatus === "complete"
    ? { kind: "complete", path, state: parsed }
    : { kind: "incomplete", path, state: parsed };
}

export async function writeSetupState(root: string, state: SetupState): Promise<void> {
  assertValidSetupState(state);
  const path = resolve(root, DEFAULT_SETUP_STATE_PATH);
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}
