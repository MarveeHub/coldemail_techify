export type CredentialProvider = "instantly" | "apify" | "inbox_insiders" | "convex";

export type CredentialValidationStatus =
  | "validated"
  | "invalid"
  | "insufficient_permission"
  | "unavailable_or_uncertain";

export type CredentialDiagnosticCode =
  | "authenticated"
  | "invalid_authentication"
  | "permission_denied"
  | "rate_limited"
  | "provider_unavailable"
  | "network_error"
  | "timeout"
  | "malformed_response"
  | "validator_unavailable";

export type CredentialValidationResult = {
  provider: CredentialProvider;
  status: CredentialValidationStatus;
  message: string;
  diagnosticCode?: CredentialDiagnosticCode;
  checkedAt: string;
};

export type ValidatorClock = () => Date;

export function validationResult(
  provider: CredentialProvider,
  status: CredentialValidationStatus,
  message: string,
  diagnosticCode: CredentialDiagnosticCode,
  clock: ValidatorClock,
): CredentialValidationResult {
  return { provider, status, message, diagnosticCode, checkedAt: clock().toISOString() };
}
