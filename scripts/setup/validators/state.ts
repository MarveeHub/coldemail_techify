import {
  assertValidSetupState,
  recordCredentialStatus,
  CREDENTIAL_PROVIDER_NAMES,
  type CredentialProviderName,
  type SetupState,
  type SetupValidationStatus,
} from "../state.ts";
import type { CredentialValidationResult } from "./types.ts";

function setupValidationStatus(result: CredentialValidationResult): SetupValidationStatus {
  if (result.status === "validated") return "passed";
  if (result.status === "unavailable_or_uncertain") return "pending";
  return "failed";
}

export function recordCredentialValidation(
  state: SetupState,
  result: CredentialValidationResult,
): SetupState {
  assertValidSetupState(state);
  // Convex has a validator but is not a credential the client enters, so its result is
  // recorded as a validation without inventing a credential status the prompt never sets.
  const isPromptCredential = (CREDENTIAL_PROVIDER_NAMES as readonly string[]).includes(result.provider);
  const withCredentialStatus = isPromptCredential
    ? recordCredentialStatus(
      state,
      result.provider as CredentialProviderName,
      result.status === "validated"
        ? "validated"
        : result.status === "unavailable_or_uncertain"
          ? (state.credentialStatuses?.[result.provider as CredentialProviderName] ?? "available_unvalidated")
          : "available_unvalidated",
      new Date(result.checkedAt),
    )
    : state;
  const updated: SetupState = {
    ...withCredentialStatus,
    validations: {
      ...withCredentialStatus.validations,
      [`${result.provider}_auth`]: {
        status: setupValidationStatus(result),
        checkedAt: result.checkedAt,
        outcome: result.status,
        ...(result.diagnosticCode ? { diagnosticCode: result.diagnosticCode } : {}),
        capability: result.provider === "instantly"
          ? "Credential authentication and Accounts: Read only"
          : result.provider === "apify"
            ? "Account identity read only"
            : result.provider === "convex"
              ? "Development contract inspection only"
              : "Not safely validated",
      },
    },
  };
  assertValidSetupState(updated);
  return updated;
}
