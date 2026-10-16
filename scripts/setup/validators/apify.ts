import { validateWithReadOnlyHttp, type CredentialHttpTransport } from "./http.ts";
import type { CredentialValidationResult, ValidatorClock } from "./types.ts";

export const APIFY_AUTH_CHECK_ENDPOINT = "https://api.apify.com/v2/users/me";

export async function validateApifyCredential(options: {
  credential: string;
  transport?: CredentialHttpTransport;
  timeoutMs?: number;
  clock?: ValidatorClock;
}): Promise<CredentialValidationResult> {
  return await validateWithReadOnlyHttp({
    ...options,
    provider: "apify",
    endpoint: APIFY_AUTH_CHECK_ENDPOINT,
    method: "GET",
    validateSuccess: (body) => {
      if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
      const data = (body as Record<string, unknown>).data;
      if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
      return typeof (data as Record<string, unknown>).id === "string"
        && Boolean(((data as Record<string, unknown>).id as string).trim());
    },
  });
}
