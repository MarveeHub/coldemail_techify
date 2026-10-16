import { describe, expect, it } from "vitest";
import {
  APIFY_AUTH_CHECK_ENDPOINT,
  INBOX_INSIDERS_VALIDATION_NOTICE,
  INSTANTLY_AUTH_CHECK_ENDPOINT,
  recordCredentialValidation,
  validateApifyCredential,
  validateConvexDeployCredential,
  inboxInsidersValidationIsAvailable,
  validateInstantlyCredential,
  type CredentialValidationResult,
} from "../../scripts/setup/validators/index.ts";
import type { ConvexCommandTransport } from "../../scripts/setup/validators/convex.ts";
import type { CredentialHttpTransport } from "../../scripts/setup/validators/http.ts";
import { createFreshSetupState } from "../../scripts/setup/state.ts";

const FAKE_CREDENTIAL = "fake-credential-used-only-in-tests";
const FAKE_CONVEX_CREDENTIAL = "dev:synthetic-deployment-123|fake-credential-used-only-in-tests";
const CHECKED_AT = "2026-09-07T12:00:00.000Z";
const clock = () => new Date(CHECKED_AT);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function expectSecretFree(result: CredentialValidationResult): void {
  expect(JSON.stringify(result)).not.toContain(FAKE_CREDENTIAL);
  expect(result.checkedAt).toBe(CHECKED_AT);
}

describe("read-only HTTP credential validators", () => {
  it("validates Instantly through one bounded account-list read", async () => {
    const requests: Array<{ input: string; init: RequestInit }> = [];
    const transport: CredentialHttpTransport = async (input, init) => {
      requests.push({ input, init });
      return jsonResponse({ items: [], next_starting_after: null });
    };
    const result = await validateInstantlyCredential({ credential: FAKE_CREDENTIAL, transport, clock });
    expect(result).toMatchObject({ provider: "instantly", status: "validated", diagnosticCode: "authenticated" });
    expect(requests).toHaveLength(1);
    expect(requests[0].input).toBe(INSTANTLY_AUTH_CHECK_ENDPOINT);
    expect(requests[0].init.method).toBe("GET");
    expect(requests[0].init.body).toBeUndefined();
    expect(new Headers(requests[0].init.headers).get("Authorization")).toBe(`Bearer ${FAKE_CREDENTIAL}`);
    expectSecretFree(result);
  });

  it("validates Apify through the account identity read without Actor execution", async () => {
    const requests: Array<{ input: string; init: RequestInit }> = [];
    const result = await validateApifyCredential({
      credential: FAKE_CREDENTIAL,
      clock,
      transport: async (input, init) => {
        requests.push({ input, init });
        return jsonResponse({ data: { id: "synthetic-user-id", username: "synthetic-user" } });
      },
    });
    expect(result.status).toBe("validated");
    expect(requests.map((request) => [request.init.method, request.input])).toEqual([["GET", APIFY_AUTH_CHECK_ENDPOINT]]);
    expect(requests[0].input).not.toMatch(/actors|runs|datasets|storages/i);
    expectSecretFree(result);
  });

  it("exposes no Inbox Insiders network validator because a free check is not proven", () => {
    expect(inboxInsidersValidationIsAvailable()).toBe(false);
    expect(INBOX_INSIDERS_VALIDATION_NOTICE).toContain("won't test this key automatically");
    expect(INBOX_INSIDERS_VALIDATION_NOTICE).toContain("Nothing was checked, reserved, ordered, or purchased");
  });

  it("classifies explicit invalid authentication without leaking the credential", async () => {
    const result = await validateInstantlyCredential({
      credential: FAKE_CREDENTIAL,
      clock,
      transport: async () => jsonResponse({ error: { code: "INVALID_API_KEY", message: FAKE_CREDENTIAL } }, 401),
    });
    expect(result).toMatchObject({ status: "invalid", diagnosticCode: "invalid_authentication" });
    expectSecretFree(result);
  });

  it("classifies an explicit scope failure as insufficient permission", async () => {
    const result = await validateApifyCredential({
      credential: FAKE_CREDENTIAL,
      clock,
      transport: async () => jsonResponse({ error: { code: "MISSING_SCOPE", message: "Permission required" } }, 403),
    });
    expect(result).toMatchObject({ status: "insufficient_permission", diagnosticCode: "permission_denied" });
    expectSecretFree(result);
  });

  it("does not misclassify a generic edge 403 as a permission problem", async () => {
    const result = await validateInstantlyCredential({
      credential: FAKE_CREDENTIAL,
      clock,
      transport: async () => new Response("edge denied", { status: 403 }),
    });
    expect(result).toMatchObject({ status: "unavailable_or_uncertain", diagnosticCode: "provider_unavailable" });
    expectSecretFree(result);
  });

  it("maps provider 5xx, malformed success, and network failure to uncertainty", async () => {
    const malformed = await validateApifyCredential({
      credential: FAKE_CREDENTIAL, clock, transport: async () => jsonResponse({ unexpected: FAKE_CREDENTIAL }),
    });
    const network = await validateInstantlyCredential({
      credential: FAKE_CREDENTIAL, clock, transport: async () => { throw new Error(FAKE_CREDENTIAL); },
    });
    expect(malformed).toMatchObject({ status: "unavailable_or_uncertain", diagnosticCode: "malformed_response" });
    expect(network).toMatchObject({ status: "unavailable_or_uncertain", diagnosticCode: "network_error" });
    [malformed, network].forEach(expectSecretFree);
  });

  it("maps a transport timeout to uncertainty and performs no retry", async () => {
    let calls = 0;
    const result = await validateInstantlyCredential({
      credential: FAKE_CREDENTIAL,
      clock,
      timeoutMs: 5,
      transport: async (_input, init) => {
        calls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error(FAKE_CREDENTIAL)), { once: true });
        });
      },
    });
    expect(calls).toBe(1);
    expect(result).toMatchObject({ status: "unavailable_or_uncertain", diagnosticCode: "timeout" });
    expectSecretFree(result);
  });
});

describe("read-only Convex deploy-key validator", () => {
  it("uses function-spec, lets the deployment-scoped key select the target, and validates JSON", async () => {
    const calls: Parameters<ConvexCommandTransport>[0][] = [];
    const transport: ConvexCommandTransport = async (request) => {
      calls.push(request);
      return { exitCode: 0, stdout: JSON.stringify({ url: "https://synthetic.convex.cloud", functions: {} }), stderr: "" };
    };
    const result = await validateConvexDeployCredential({
      credential: FAKE_CONVEX_CREDENTIAL, repositoryRoot: "/synthetic/repository", transport, clock,
    });
    expect(result.status).toBe("validated");
    expect(calls).toHaveLength(1);
    expect(calls[0].args.at(-1)).toBe("function-spec");
    expect(calls[0].args).not.toContain("--deployment");
    expect(calls[0].args).not.toContain("--prod");
    expect(calls[0].env).toEqual({ PATH: process.env.PATH, CONVEX_DEPLOY_KEY: FAKE_CONVEX_CREDENTIAL });
    expect(JSON.stringify(result)).not.toContain(FAKE_CONVEX_CREDENTIAL);
    expect(result.checkedAt).toBe(CHECKED_AT);
  });

  it.each([
    [{ exitCode: 1, stdout: "", stderr: `401 AccessTokenInvalid ${FAKE_CREDENTIAL}` }, "invalid", "invalid_authentication"],
    [{ exitCode: 1, stdout: "", stderr: `403 missing scope ${FAKE_CREDENTIAL}` }, "insufficient_permission", "permission_denied"],
    [{ exitCode: 1, stdout: "", stderr: `service unavailable ${FAKE_CREDENTIAL}` }, "unavailable_or_uncertain", "provider_unavailable"],
    [{ exitCode: null, stdout: "", stderr: FAKE_CREDENTIAL, timedOut: true }, "unavailable_or_uncertain", "timeout"],
    [{ exitCode: null, stdout: "", stderr: FAKE_CREDENTIAL, launchFailed: true }, "unavailable_or_uncertain", "validator_unavailable"],
    [{ exitCode: 0, stdout: `not-json-${FAKE_CREDENTIAL}`, stderr: "" }, "unavailable_or_uncertain", "malformed_response"],
  ] as const)("classifies sanitized CLI result %#", async (commandResult, status, diagnosticCode) => {
    const result = await validateConvexDeployCredential({
      credential: FAKE_CONVEX_CREDENTIAL,
      repositoryRoot: "/synthetic/repository",
      clock,
      transport: async () => commandResult,
    });
    expect(result).toMatchObject({ status, diagnosticCode });
    expect(JSON.stringify(result)).not.toContain(FAKE_CONVEX_CREDENTIAL);
    expect(JSON.stringify(result)).not.toContain(FAKE_CREDENTIAL);
    expect(result.checkedAt).toBe(CHECKED_AT);
  });

  it("refuses a key that authorizes more than one deployment", async () => {
    // A client's campaign runs on their own production deployment, so a production key is
    // now the ordinary case. What is still refused is a key whose scope is a whole project
    // or a preview: a read made with one proves nothing about which deployment the campaign
    // is actually pointed at.
    for (const wide of [
      "project:synthetic-team:synthetic-project|fake-project-credential",
      "preview:synthetic-deployment-123|fake-preview-credential",
    ]) {
      let calls = 0;
      const result = await validateConvexDeployCredential({
        credential: wide,
        repositoryRoot: "/synthetic/repository",
        clock,
        transport: async () => { calls += 1; return { exitCode: 0, stdout: "{}", stderr: "" }; },
      });
      expect(calls, wide).toBe(0);
      expect(result, wide).toMatchObject({
        status: "unavailable_or_uncertain", diagnosticCode: "validator_unavailable",
      });
    }
  });

  it("inspects a deployment-scoped production key, which is what a client now has", async () => {
    let calls = 0;
    const result = await validateConvexDeployCredential({
      credential: "prod:synthetic-deployment-123|fake-production-credential",
      repositoryRoot: "/synthetic/repository",
      clock,
      transport: async () => {
        calls += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ url: "https://synthetic-deployment-123.convex.cloud", functions: [] }),
          stderr: "",
        };
      },
    });
    expect(calls).toBe(1);
    expect(result).toMatchObject({ status: "validated" });
  });
});

describe("credential validation setup state", () => {
  it("stores only status metadata and preserves validated state during an outage", () => {
    const base = createFreshSetupState(new Date(CHECKED_AT));
    const validated = recordCredentialValidation(base, {
      provider: "instantly",
      status: "validated",
      message: "safe message",
      diagnosticCode: "authenticated",
      checkedAt: CHECKED_AT,
    });
    const uncertain = recordCredentialValidation(validated, {
      provider: "instantly",
      status: "unavailable_or_uncertain",
      message: FAKE_CREDENTIAL,
      diagnosticCode: "network_error",
      checkedAt: "2026-09-07T12:05:00.000Z",
    });
    expect(uncertain.credentialStatuses?.instantly).toBe("validated");
    expect(uncertain.validations.instantly_auth).toEqual({
      status: "pending",
      checkedAt: "2026-09-07T12:05:00.000Z",
      outcome: "unavailable_or_uncertain",
      diagnosticCode: "network_error",
      capability: "Credential authentication and Accounts: Read only",
    });
    expect(JSON.stringify(uncertain)).not.toContain(FAKE_CREDENTIAL);
  });

  it("keeps an explicitly rejected credential available but unvalidated", () => {
    const state = recordCredentialValidation(createFreshSetupState(), {
      provider: "apify",
      status: "invalid",
      message: "safe message",
      diagnosticCode: "invalid_authentication",
      checkedAt: CHECKED_AT,
    });
    expect(state.credentialStatuses?.apify).toBe("available_unvalidated");
    expect(state.validations.apify_auth.status).toBe("failed");
  });
});

describe("validator API safety surface", () => {
  it("exposes only proven-safe checks and no Inbox Insiders network validator", async () => {
    const api = await import("../../scripts/setup/validators/index.ts");
    expect(Object.keys(api).sort()).toEqual([
      "APIFY_AUTH_CHECK_ENDPOINT",
      "INBOX_INSIDERS_VALIDATION_NOTICE",
      "INSTANTLY_AUTH_CHECK_ENDPOINT",
      "inboxInsidersValidationIsAvailable",
      "recordCredentialValidation",
      "validateApifyCredential",
      "validateConvexDeployCredential",
      "validateInstantlyCredential",
    ]);
    expect(Object.keys(api).join(" ")).not.toMatch(/actor|campaign|lead|order|purchase|resume|send|write/i);
  });
});
