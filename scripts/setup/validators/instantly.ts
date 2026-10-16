import { validateWithReadOnlyHttp, type CredentialHttpTransport } from "./http.ts";
import type { CredentialValidationResult, ValidatorClock } from "./types.ts";

export const INSTANTLY_AUTH_CHECK_ENDPOINT = "https://api.instantly.ai/api/v2/accounts?limit=1";

export async function validateInstantlyCredential(options: {
  credential: string;
  transport?: CredentialHttpTransport;
  timeoutMs?: number;
  clock?: ValidatorClock;
}): Promise<CredentialValidationResult> {
  return await validateWithReadOnlyHttp({
    ...options,
    provider: "instantly",
    endpoint: INSTANTLY_AUTH_CHECK_ENDPOINT,
    method: "GET",
    validateSuccess: (body) => typeof body === "object" && body !== null && !Array.isArray(body)
      && Array.isArray((body as Record<string, unknown>).items),
  });
}
