import {
  inspectCredential,
  loadCredential,
} from "./environment.ts";
import {
  recordCredentialStatus,
  recordSectionComplete,
  recordSectionPending,
  writeSetupState,
  type SetupState,
} from "./state.ts";
import {
  recordCredentialValidation,
  validateApifyCredential,
  validateConvexDeployCredential,
  validateInstantlyCredential,
  type CredentialProvider,
  type CredentialValidationResult,
} from "./validators/index.ts";

export type CredentialValidators = {
  instantly(credential: string): Promise<CredentialValidationResult>;
  apify(credential: string): Promise<CredentialValidationResult>;
  convex(credential: string, repositoryRoot: string): Promise<CredentialValidationResult>;
};

export const CREDENTIAL_DEFINITIONS = [
  {
    provider: "instantly",
    label: "Instantly",
    environmentVariable: "INSTANTLY_API_KEY",
    explanation: "Instantly is the service used to prepare and run your cold-email campaigns. You need an active Instantly subscription before continuing.",
    instructions: [
      "In Instantly, create an API V2 key with only: Accounts Read, Create, and Update; Campaigns Read, Create, and Update; Leads Read and Create.",
      "Do not enable All permissions, Email permissions, Delete permissions, billing or order permissions, workspace administration, or unrelated account-management permissions.",
      "These permissions let this project check sending addresses, enable mailbox warmup after your approval, prepare a paused campaign, and add approved leads later.",
      "Creating this key does not give this project permission to launch a campaign or send email. Those actions require separate approval.",
    ],
    validationAvailable: true,
    required: true,
  },
  {
    provider: "apify",
    label: "Apify",
    environmentVariable: "APIFY_API_TOKEN",
    explanation: "Apify is used later to find and check potential business contacts.",
    instructions: [
      "Open Apify, go to Settings, then Integrations, and copy your API token.",
      "This setup check reads only your account identity. It does not run an Actor or spend credits.",
    ],
    validationAvailable: true,
    required: true,
  },
  {
    provider: "inbox_insiders",
    label: "Inbox Insiders",
    environmentVariable: "INBOX_INSIDERS_API_KEY",
    explanation: "Inbox Insiders can supply new sending domains and email addresses later, after a separate quote and purchase approval. It is not needed for your own inboxes already connected to Instantly.",
    instructions: [
      "Copy the API key from your Inbox Insiders account.",
      "Setup saves it locally but does not test it, check a domain, reserve anything, place an order, or make a purchase.",
    ],
    validationAvailable: false,
    // Only new inboxes need it. Setup asks for it after the questionnaire if the user has none.
    required: false,
  },
] as const;

/**
 * Convex is deliberately absent from the list above.
 *
 * Its deploy key, its deployment address and the pipeline's service token are all created by
 * the agent database operation, which signs the client in, provisions their own database and
 * writes all three for them. Asking for any of them here would be asking a client to produce
 * by hand something the product already makes, and the two paths could disagree.
 *
 * The Convex validator itself is kept and still exported: the guided setup and the recovery
 * paths use it to confirm a deployment is genuinely reachable.
 */

export type CredentialDefinition = (typeof CREDENTIAL_DEFINITIONS)[number];

const defaultValidators: CredentialValidators = {
  instantly: async (credential) => validateInstantlyCredential({ credential }),
  apify: async (credential) => validateApifyCredential({ credential }),
  convex: async (credential, repositoryRoot) => validateConvexDeployCredential({ credential, repositoryRoot }),
};

function sectionName(provider: CredentialProvider): string {
  return `credential_${provider}`;
}

async function validateSaved(
  definition: CredentialDefinition,
  credential: string,
  validators: CredentialValidators,
): Promise<CredentialValidationResult> {
  if (definition.provider === "instantly") return validators.instantly(credential);
  if (definition.provider === "apify") return validators.apify(credential);
  // Convex is not offered here; the guided database step owns it and its validator.
  throw new Error("Inbox Insiders validation is deliberately unavailable during setup.");
}

export type PreparedCredentialCheck = {
  provider: CredentialDefinition["provider"];
  label: string;
  status: "validated" | "saved_unchecked" | "not_saved_optional" | "missing" | "duplicate"
    | "invalid" | "insufficient_permission" | "unavailable_or_uncertain";
};

export type PreparedCredentialValidation = {
  status: "credentials_validated" | "credentials_correction_required";
  state: SetupState;
  checks: PreparedCredentialCheck[];
};

/** Validate credentials already saved in .env without a menu or secret input. */
export async function validatePreparedCredentials(options: {
  repositoryRoot: string;
  state: SetupState;
  validators?: CredentialValidators;
  now?: () => Date;
}): Promise<PreparedCredentialValidation> {
  const validators = options.validators ?? defaultValidators;
  const now = options.now ?? (() => new Date());
  let state = options.state;
  const checks: PreparedCredentialCheck[] = [];

  for (const definition of CREDENTIAL_DEFINITIONS) {
    const section = sectionName(definition.provider);
    const inspection = await inspectCredential(options.repositoryRoot, definition.environmentVariable);
    if (inspection.presence === "absent" && !definition.required) {
      state = recordCredentialStatus(state, definition.provider, "missing", now());
      state = recordSectionComplete(state, section, now());
      await writeSetupState(options.repositoryRoot, state);
      checks.push({ provider: definition.provider, label: definition.label, status: "not_saved_optional" });
      continue;
    }

    if (inspection.presence === "absent" || inspection.presence === "duplicate") {
      state = recordCredentialStatus(
        state,
        definition.provider,
        inspection.presence === "absent" ? "missing" : "available_unvalidated",
        now(),
      );
      state = recordSectionPending(state, section, now());
      await writeSetupState(options.repositoryRoot, state);
      checks.push({
        provider: definition.provider,
        label: definition.label,
        status: inspection.presence === "absent" ? "missing" : "duplicate",
      });
      continue;
    }

    if (!definition.validationAvailable) {
      state = recordCredentialStatus(state, definition.provider, "available_unvalidated", now());
      state = recordSectionComplete(state, section, now());
      await writeSetupState(options.repositoryRoot, state);
      checks.push({ provider: definition.provider, label: definition.label, status: "saved_unchecked" });
      continue;
    }

    const loaded = await loadCredential(options.repositoryRoot, definition.environmentVariable);
    if (loaded.presence !== "present") throw new Error(`${definition.label} key is not saved.`);
    const result = await validateSaved(definition, loaded.value, validators);
    state = recordCredentialValidation(state, result);
    state = result.status === "validated" || result.status === "unavailable_or_uncertain"
      ? recordSectionComplete(state, section, now())
      : recordSectionPending(state, section, now());
    await writeSetupState(options.repositoryRoot, state);
    checks.push({ provider: definition.provider, label: definition.label, status: result.status });
  }

  const needsCorrection = checks.some(({ status }) => [
    "missing", "duplicate", "invalid", "insufficient_permission",
  ].includes(status));
  return {
    status: needsCorrection ? "credentials_correction_required" : "credentials_validated",
    state,
    checks,
  };
}
