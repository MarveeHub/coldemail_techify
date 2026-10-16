import {
  validationResult,
  type CredentialProvider,
  type CredentialValidationResult,
  type ValidatorClock,
} from "./types.ts";

export type CredentialHttpTransport = (input: string, init: RequestInit) => Promise<Response>;

export type ReadOnlyHttpValidationOptions = {
  provider: CredentialProvider;
  credential: string;
  endpoint: string;
  method: "GET" | "POST";
  body?: Record<string, unknown>;
  validateSuccess(body: unknown): boolean;
  transport?: CredentialHttpTransport;
  timeoutMs?: number;
  clock?: ValidatorClock;
};

type ProviderErrorShape = {
  code: string;
  message: string;
  permissionExplicit: boolean;
  authenticationExplicit: boolean;
};

const defaultClock: ValidatorClock = () => new Date();

function providerLabel(provider: CredentialProvider): string {
  if (provider === "inbox_insiders") return "Inbox Insiders";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

function errorShape(value: unknown): ProviderErrorShape {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { code: "", message: "", permissionExplicit: false, authenticationExplicit: false };
  }
  const root = value as Record<string, unknown>;
  const nested = typeof root.error === "object" && root.error !== null && !Array.isArray(root.error)
    ? root.error as Record<string, unknown>
    : root;
  const code = typeof nested.code === "string" ? nested.code.toLowerCase()
    : typeof root.error_code === "string" ? root.error_code.toLowerCase()
      : "";
  const message = typeof nested.message === "string" ? nested.message.toLowerCase()
    : typeof root.message === "string" ? root.message.toLowerCase()
      : "";
  return {
    code,
    message,
    permissionExplicit: /scope|permission|missing_scope|permission_denied|insufficient_scope/.test(`${code} ${message}`),
    authenticationExplicit: /invalid_api_key|api_key_expired|invalid_token|unauthorized|authentication/.test(`${code} ${message}`),
  };
}

function classifyHttpFailure(
  provider: CredentialProvider,
  status: number,
  body: unknown,
  clock: ValidatorClock,
): CredentialValidationResult {
  const label = providerLabel(provider);
  const shape = errorShape(body);
  if (status === 401 || shape.authenticationExplicit) {
    return validationResult(
      provider,
      "invalid",
      `${label} rejected the credential. Check it and try again.`,
      "invalid_authentication",
      clock,
    );
  }
  if (status === 403 && shape.permissionExplicit) {
    return validationResult(
      provider,
      "insufficient_permission",
      `${label} accepted the request but the credential does not have the required read permission.`,
      "permission_denied",
      clock,
    );
  }
  if (status === 429) {
    return validationResult(
      provider,
      "unavailable_or_uncertain",
      `${label} temporarily rate-limited the read-only check. The credential was not marked invalid.`,
      "rate_limited",
      clock,
    );
  }
  return validationResult(
    provider,
    "unavailable_or_uncertain",
    `${label} could not confirm the credential right now. No credential status was downgraded.`,
    "provider_unavailable",
    clock,
  );
}

export async function validateWithReadOnlyHttp(
  options: ReadOnlyHttpValidationOptions,
): Promise<CredentialValidationResult> {
  const clock = options.clock ?? defaultClock;
  const label = providerLabel(options.provider);
  if (!options.credential.trim()) {
    return validationResult(
      options.provider,
      "invalid",
      `${label} credential is missing.`,
      "invalid_authentication",
      clock,
    );
  }
  const timeoutMs = options.timeoutMs ?? 10_000;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const transport = options.transport ?? ((input, init) => fetch(input, init));
  let response: Response;
  try {
    response = await transport(options.endpoint, {
      method: options.method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${options.credential}`,
        ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
  } catch {
    return validationResult(
      options.provider,
      "unavailable_or_uncertain",
      controller.signal.aborted
        ? `${label} validation timed out. The credential was not marked invalid.`
        : `${label} could not be reached. The credential was not marked invalid.`,
      controller.signal.aborted ? "timeout" : "network_error",
      clock,
    );
  } finally {
    clearTimeout(timeout);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    if (!response.ok) body = null;
    else {
      return validationResult(
        options.provider,
        "unavailable_or_uncertain",
        `${label} returned an unexpected response. The credential was not marked invalid.`,
        "malformed_response",
        clock,
      );
    }
  }
  if (!response.ok) return classifyHttpFailure(options.provider, response.status, body, clock);
  let valid = false;
  try {
    valid = options.validateSuccess(body);
  } catch {
    valid = false;
  }
  if (!valid) {
    return validationResult(
      options.provider,
      "unavailable_or_uncertain",
      `${label} returned an unexpected response. The credential was not marked invalid.`,
      "malformed_response",
      clock,
    );
  }
  return validationResult(
    options.provider,
    "validated",
    `${label} read-only authentication succeeded.`,
    "authenticated",
    clock,
  );
}
