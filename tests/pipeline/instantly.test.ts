import { describe, expect, it } from "vitest";
import { reconcileInstantlyMailboxes } from "../../pipeline/src/instantly-reconciliation";
import {
  InstantlyAccountClient,
  InstantlyProviderError,
  InstantlyReadClient,
  InstantlyWarmupClient,
  mapAccountStatus,
  mapWarmupStatus,
  type InstantlyAccount,
  type InstantlyTransport,
} from "../../pipeline/src/providers/instantly";
import { loadTestCampaign } from "../fixtures/campaign";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function rawAccount(email: string, overrides: Record<string, unknown> = {}) {
  return {
    email,
    status: 1,
    warmup_status: 1,
    setup_pending: false,
    timestamp_warmup_start: "2026-08-25T19:33:35.156Z",
    stat_warmup_score: 100,
    status_message: null,
    ...overrides,
  };
}

function account(email: string, overrides: Partial<InstantlyAccount> = {}): InstantlyAccount {
  return {
    email,
    status: { code: 1, label: "active" },
    warmupStatus: { code: 1, label: "active" },
    setupPending: false,
    timestampWarmupStart: "2026-08-25T19:33:35.156Z",
    statWarmupScore: 100,
    statusMessage: null,
    ...overrides,
  };
}

describe("Instantly V2 read client", () => {
  it("uses Bearer auth, direct workspace mode, and typed account fields", async () => {
    const requests: Array<{ input: string; init: RequestInit }> = [];
    const transport: InstantlyTransport = async (input, init) => {
      requests.push({ input, init });
      return jsonResponse({ items: [rawAccount("Alex@Send-Example-One.test")] });
    };
    const result = await new InstantlyReadClient("fake-key", { transport }).listAccounts();
    expect(result).toEqual([expect.objectContaining({
      email: "alex@send-example-one.test",
      status: { code: 1, label: "active" },
      warmupStatus: { code: 1, label: "active" },
      setupPending: false,
      statWarmupScore: 100,
    })]);
    expect(requests).toHaveLength(1);
    expect(requests[0].input).toBe("https://api.instantly.ai/api/v2/accounts?limit=100");
    const headers = new Headers(requests[0].init.headers);
    expect(headers.get("Authorization")).toBe("Bearer fake-key");
    expect(headers.has("x-as-workspace")).toBe(false);
  });

  it("adds x-as-workspace only for an explicit admin sub-workspace context", async () => {
    let headers = new Headers();
    const transport: InstantlyTransport = async (_input, init) => {
      headers = new Headers(init.headers);
      return jsonResponse({ items: [] });
    };
    await new InstantlyReadClient("fake-key", {
      workspace: { mode: "admin_subworkspace", workspaceId: "d963f458-5715-4fed-a120-7db142cce16e" },
      transport,
    }).listAccounts();
    expect(headers.get("x-as-workspace")).toBe("d963f458-5715-4fed-a120-7db142cce16e");
  });

  it("follows opaque pagination cursors without treating pages as retries", async () => {
    const inputs: string[] = [];
    const transport: InstantlyTransport = async (input) => {
      inputs.push(input);
      if (inputs.length === 1) return jsonResponse({ items: [rawAccount("one@example.com")], next_starting_after: "opaque&cursor" });
      return jsonResponse({ items: [rawAccount("two@example.com")] });
    };
    const accounts = await new InstantlyReadClient("fake-key", { transport }).listAccounts();
    expect(accounts.map((row) => row.email)).toEqual(["one@example.com", "two@example.com"]);
    expect(inputs).toEqual([
      "https://api.instantly.ai/api/v2/accounts?limit=100",
      "https://api.instantly.ai/api/v2/accounts?limit=100&starting_after=opaque%26cursor",
    ]);
  });

  it("parses warmup analytics through the documented read-only POST contract", async () => {
    let request: { input: string; init: RequestInit } | undefined;
    const transport: InstantlyTransport = async (input, init) => {
      request = { input, init };
      return jsonResponse({
        email_date_data: { "alex@example.com": { "2026-08-28": { sent: 5, landed_inbox: 4, landed_spam: 1, received: 5 } } },
        aggregate_data: { "alex@example.com": { sent: 5, landed_inbox: 4, landed_spam: 1, received: 5, health_score: 80, health_score_label: "80%" } },
      });
    };
    const analytics = await new InstantlyReadClient("fake-key", { transport }).getWarmupAnalytics(["ALEX@example.com"]);
    expect(request?.input).toBe("https://api.instantly.ai/api/v2/accounts/warmup-analytics");
    expect(request?.init.method).toBe("POST");
    expect(JSON.parse(String(request?.init.body))).toEqual({ emails: ["alex@example.com"] });
    expect(analytics.emailDateData["alex@example.com"]["2026-08-28"]).toEqual({ sent: 5, landedInbox: 4, landedSpam: 1, received: 5 });
    expect(analytics.aggregateData["alex@example.com"]).toEqual({
      sent: 5, landedInbox: 4, landedSpam: 1, received: 5, healthScore: 80, healthScoreLabel: "80%",
    });
  });

  it("enables warmup only for the explicit normalized account list", async () => {
    let request: { input: string; init: RequestInit } | undefined;
    const transport: InstantlyTransport = async (input, init) => {
      request = { input, init };
      return jsonResponse({
        id: "warmup-job-1",
        type: "update-warmup-accounts",
        status: "pending",
        progress: 0,
      });
    };
    const job = await new InstantlyWarmupClient("fake-key", { transport })
      .enableWarmup(["ALEX@example.com", "sam@example.com"]);
    expect(request?.input).toBe("https://api.instantly.ai/api/v2/accounts/warmup/enable");
    expect(request?.init.method).toBe("POST");
    expect(JSON.parse(String(request?.init.body))).toEqual({ emails: ["alex@example.com", "sam@example.com"] });
    expect(job).toEqual({ id: "warmup-job-1", type: "update-warmup-accounts", status: "pending", progress: 0 });
  });

  it("connects an existing custom SMTP mailbox without printing or changing its credentials", async () => {
    let request: { input: string; init: RequestInit } | undefined;
    const transport: InstantlyTransport = async (input, init) => {
      request = { input, init };
      return jsonResponse(rawAccount("alex@send-example.test", { warmup_status: 0 }));
    };
    const account = await new InstantlyAccountClient("fake-key", { transport }).createSmtpAccount({
      email: "Alex@Send-Example.test",
      firstName: "Alex",
      lastName: "Morgan",
      password: "mailbox-password",
      imapHost: "imap.example.test",
      imapPort: 993,
      smtpHost: "smtp.example.test",
      smtpPort: 465,
    });
    expect(request?.input).toBe("https://api.instantly.ai/api/v2/accounts");
    expect(request?.init.method).toBe("POST");
    expect(JSON.parse(String(request?.init.body))).toEqual({
      email: "alex@send-example.test",
      first_name: "Alex",
      last_name: "Morgan",
      provider_code: 1,
      imap_username: "alex@send-example.test",
      imap_password: "mailbox-password",
      imap_host: "imap.example.test",
      imap_port: 993,
      smtp_username: "alex@send-example.test",
      smtp_password: "mailbox-password",
      smtp_host: "smtp.example.test",
      smtp_port: 465,
    });
    expect(account.email).toBe("alex@send-example.test");
    expect(account.warmupStatus.label).toBe("paused");
  });

  it("refuses ambiguous or malformed warmup activation input", async () => {
    const client = new InstantlyWarmupClient("fake-key", {
      transport: async () => jsonResponse({ id: "wrong-job", type: "move-leads", status: "pending", progress: 0 }),
    });
    await expect(client.enableWarmup(["same@example.com", "same@example.com"]))
      .rejects.toThrow("1-100 unique email addresses");
    await expect(client.enableWarmup(["one@example.com"]))
      .rejects.toMatchObject({ code: "instantly_response_invalid" });
  });

  it("maps every documented account and warmup status", () => {
    expect([-3, -2, -1, 1, 2, 3].map((value) => mapAccountStatus(value).label)).toEqual([
      "sending_error", "soft_bounce_error", "connection_error", "active", "paused", "maintenance",
    ]);
    expect([-3, -2, -1, 0, 1].map((value) => mapWarmupStatus(value).label)).toEqual([
      "permanently_suspended", "spam_folder_unknown", "banned", "paused", "active",
    ]);
  });

  it("sanitizes provider and edge errors and never retries them", async () => {
    const fakeSecret = "FAKE_INSTANTLY_SECRET";
    for (const [status, body, expectedCode] of [
      [401, { message: `invalid ${fakeSecret}` }, "instantly_unauthorized"],
      [402, { message: fakeSecret }, "instantly_plan_required"],
      [403, { message: fakeSecret }, "instantly_forbidden"],
      [403, { cloudflare_error: true, error_code: 1010, detail: fakeSecret }, "instantly_edge_forbidden"],
      [429, { message: fakeSecret }, "instantly_rate_limited"],
      [500, { message: fakeSecret }, "instantly_provider_unavailable"],
    ] as const) {
      let calls = 0;
      const transport: InstantlyTransport = async () => { calls += 1; return jsonResponse(body, status); };
      let caught: unknown;
      try { await new InstantlyReadClient(fakeSecret, { transport }).listAccounts(); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(InstantlyProviderError);
      expect(caught).toMatchObject({ code: expectedCode, status });
      expect(String(caught)).not.toContain(fakeSecret);
      expect(JSON.stringify(caught)).not.toContain(fakeSecret);
      expect(calls).toBe(1);
    }
  });

  it("fails closed on malformed responses and repeated cursors", async () => {
    const malformed: InstantlyTransport = async () => jsonResponse({ items: [rawAccount("alex@example.com", { status: 99 })] });
    await expect(new InstantlyReadClient("fake-key", { transport: malformed }).listAccounts())
      .rejects.toMatchObject({ code: "instantly_response_invalid" });

    let calls = 0;
    const repeated: InstantlyTransport = async () => {
      calls += 1;
      return jsonResponse({ items: [rawAccount(`${calls}@example.com`)], next_starting_after: "same-cursor" });
    };
    await expect(new InstantlyReadClient("fake-key", { transport: repeated }).listAccounts())
      .rejects.toMatchObject({ code: "instantly_response_invalid" });
    expect(calls).toBe(2);
  });
});

describe("campaign-configured Instantly mailbox reconciliation", () => {
  it("passes the exact configured mailbox set and ignores unrelated workspace accounts", async () => {
    const config = await loadTestCampaign();
    const accounts = config.infrastructure.sending_mailboxes.map((email) => account(email));
    accounts.push(account("sender@another-brand.example"));
    const result = reconcileInstantlyMailboxes(config, accounts);
    expect(result).toMatchObject({
      setMatches: true,
      healthMatches: true,
      expectedCount: 4,
      observedApprovedCount: 4,
      ignoredWorkspaceAccountCount: 1,
      missing: [],
      unexpectedOnApprovedDomains: [],
      duplicates: [],
      mainDomainSenders: [],
      inactive: [],
      setupPending: [],
      connectionErrors: [],
      warmupInactive: [],
    });
    expect(Object.values(result.byDomain).every((row) => row.expected === 2 && row.observed === 2)).toBe(true);
  });

  it("reports missing, unexpected, duplicate, and main-domain mailbox identities", async () => {
    const config = await loadTestCampaign();
    const expected = config.infrastructure.sending_mailboxes.map((email) => account(email));
    const missingEmail = expected.shift()!.email;
    const duplicate = expected[0];
    const accounts = [
      ...expected,
      duplicate,
      account("unexpected@send-example-one.test"),
      account("alex@example-client.test"),
    ];
    const result = reconcileInstantlyMailboxes(config, accounts);
    expect(result.setMatches).toBe(false);
    expect(result.missing).toEqual([missingEmail]);
    expect(result.unexpectedOnApprovedDomains).toEqual(["unexpected@send-example-one.test"]);
    expect(result.duplicates).toEqual([duplicate.email]);
    expect(result.mainDomainSenders).toEqual(["alex@example-client.test"]);
  });

  it("reports inactive, setup-pending, connection-error, warmup, and status-message findings separately", async () => {
    const config = await loadTestCampaign();
    const accounts = config.infrastructure.sending_mailboxes.map((email) => account(email));
    accounts[0] = account(accounts[0].email, {
      status: { code: 2, label: "paused" }, statusMessage: { code: "EENVELOPE" },
    });
    accounts[1] = account(accounts[1].email, { setupPending: true });
    accounts[2] = account(accounts[2].email, { status: { code: -1, label: "connection_error" } });
    accounts[3] = account(accounts[3].email, { warmupStatus: { code: 0, label: "paused" } });
    const result = reconcileInstantlyMailboxes(config, accounts);
    expect(result.setMatches).toBe(true);
    expect(result.healthMatches).toBe(false);
    expect(result.inactive).toEqual([accounts[0].email, accounts[2].email].sort());
    expect(result.setupPending).toEqual([accounts[1].email]);
    expect(result.connectionErrors).toEqual([accounts[2].email]);
    expect(result.warmupInactive).toEqual([accounts[3].email]);
    expect(result.statusMessages).toEqual([{ email: accounts[0].email, statusMessage: { code: "EENVELOPE" } }]);
  });
});
