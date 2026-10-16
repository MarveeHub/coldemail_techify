import { describe, expect, it } from "vitest";
import {
  InboxInsidersCredentialClient,
  InboxInsidersProviderError,
  InboxInsidersReadClient,
  parseInboxInsidersCredentialExport,
  parseInboxInsidersOrder,
} from "../../pipeline/src/providers/inbox-insiders";
import {
  buildInfrastructureObservation,
  describeObservation,
} from "../../pipeline/src/infrastructure-sync";
import type { CampaignConfig } from "../../pipeline/src/config";
import type { InstantlyAccount } from "../../pipeline/src/providers/instantly";

/**
 * Reading the two providers, and composing what they said into one observation.
 *
 * No request leaves the machine in this file. The Inbox Insiders client takes an injected
 * transport, so the shapes asserted here are the ones the provider publishes rather than ones
 * recorded from a live call — which matters, because polling an order is the only thing this
 * client can do and creating one charges a card.
 *
 * The composition is held to one rule above all: it never upgrades one provider's answer using
 * the other's. A completed order does not make a mailbox warm, and a warm mailbox does not
 * excuse an order that failed.
 */

const DAY = 24 * 60 * 60 * 1000;

/**
 * One reading of the clock for the whole file.
 *
 * Read per call instead, two fixtures built a millisecond apart carry different warmup start
 * times, and the test that two identical readings produce an identical payload fails for a
 * reason that has nothing to do with the code it is testing.
 */
const WARMUP_STARTED = new Date(Date.now() - 15 * DAY).toISOString();

function config(overrides: Partial<CampaignConfig["infrastructure"]> = {}): CampaignConfig {
  return {
    campaign_slug: "acme-outreach",
    environment: "production",
    infrastructure: {
      provider: "inbox-insiders",
      state: "warmup_in_progress",
      sending_domains: ["send-acme.com"],
      sending_mailboxes: ["alex@send-acme.com", "sam@send-acme.com"],
      order_id: "order-1",
      request_run_id: "11111111-2222-3333-4444-555555555555",
      ...overrides,
    },
  } as unknown as CampaignConfig;
}

function account(overrides: Partial<InstantlyAccount> = {}): InstantlyAccount {
  return {
    email: "alex@send-acme.com",
    status: { code: 1, label: "active" },
    warmupStatus: { code: 1, label: "active" },
    setupPending: false,
    timestampWarmupStart: WARMUP_STARTED,
    statWarmupScore: 96,
    statusMessage: null,
    ...overrides,
  } as InstantlyAccount;
}

/** The provider's documented poll body, as published in their API reference. */
function orderBody(overrides: Record<string, unknown> = {}) {
  return {
    id: "11111111-2222-3333-4444-555555555555",
    order_id: "order-1",
    status: "completed",
    current_step: "connect_domains_smtp",
    error_message: null,
    export: { domains: ["send-acme.com"], mailboxes: [{ email: "alex@send-acme.com" }] },
    ...overrides,
  };
}

describe("reading an Inbox Insiders order", () => {
  it("parses the documented poll response", () => {
    const order = parseInboxInsidersOrder(orderBody(), "run-1");
    expect(order).toMatchObject({
      orderId: "order-1",
      status: "completed",
      currentStep: "connect_domains_smtp",
      errorMessage: null,
      domains: ["send-acme.com"],
      mailboxes: ["alex@send-acme.com"],
    });
  });

  it("accepts every status the provider documents, and nothing else", () => {
    for (const status of ["queued", "running", "completed", "completed_with_warnings", "failed", "cancelled"]) {
      expect(parseInboxInsidersOrder(orderBody({ status }), "run-1").status).toBe(status);
    }
    // An unrecognised status is a refusal. Treating it as progress, or as success, would be
    // inventing a meaning the provider never published.
    for (const status of ["done", "ok", "provisioned", "", "COMPLETED_MAYBE"]) {
      expect(() => parseInboxInsidersOrder(orderBody({ status }), "run-1")).toThrow();
    }
  });

  it("refuses a body that does not match the documented shape", () => {
    for (const body of [null, "nope", {}, { status: "completed" }, { order_id: "order-1" }]) {
      expect(() => parseInboxInsidersOrder(body, "run-1")).toThrow(InboxInsidersProviderError);
    }
  });

  it("asks only for the vendor-redacted poll, and sends the key as a bearer token", async () => {
    const calls: Array<{ url: string; init: { method: string; headers: Record<string, string> } }> = [];
    const client = new InboxInsidersReadClient("ii_live_example", {
      transport: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, json: async () => orderBody() };
      },
    });
    await client.getOrder("11111111-2222-3333-4444-555555555555");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url)
      .toBe("https://inboxinsiders.io/api/v1/instant-orders/11111111-2222-3333-4444-555555555555");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.headers.authorization).toBe("Bearer ii_live_example");
  });

  it("cannot reach any endpoint that costs money or returns a password", () => {
    const surface = Object.getOwnPropertyNames(InboxInsidersReadClient.prototype)
      .filter((name) => name !== "constructor");
    // Ordering charges a card and the export returns plaintext passwords. Neither belongs in
    // the module a readiness check calls.
    expect(surface).toEqual(["suggestDomains", "checkDomains", "getOrder"]);
  });

  it("turns provider failures into codes rather than messages", async () => {
    for (const [status, code] of [
      [401, "inbox_insiders_unauthorized"],
      [404, "inbox_insiders_order_not_found"],
      [429, "inbox_insiders_rate_limited"],
      [500, "inbox_insiders_provider_unavailable"],
    ] as Array<[number, string]>) {
      const client = new InboxInsidersReadClient("ii_live_example", {
        transport: async () => ({ ok: false, status, json: async () => ({}) }),
      });
      await expect(client.getOrder("run-1")).rejects.toMatchObject({ code });
    }
  });
});

describe("exporting an existing Inbox Insiders order", () => {
  const exportBody = {
    run_id: "11111111-2222-3333-4444-555555555555",
    order_id: "order-1",
    status: "completed",
    mailboxes: [{
      email: "Alex@send-acme.com",
      password: "mailbox-password",
      imap_host: "imap.example.test",
      imap_port: 993,
      smtp_host: "smtp.example.test",
      smtp_port: 465,
    }],
    domains: [{ domain: "send-acme.com", status: "active" }],
  };

  it("parses the documented credential export without changing its secret", () => {
    expect(parseInboxInsidersCredentialExport(
      exportBody,
      "11111111-2222-3333-4444-555555555555",
    )).toEqual({
      runId: "11111111-2222-3333-4444-555555555555",
      orderId: "order-1",
      status: "completed",
      domains: ["send-acme.com"],
      mailboxes: [{
        email: "alex@send-acme.com",
        password: "mailbox-password",
        imapHost: "imap.example.test",
        imapPort: 993,
        smtpHost: "smtp.example.test",
        smtpPort: 465,
      }],
    });
  });

  it("uses the documented export endpoint and keeps it off the read-only client", async () => {
    const calls: Array<{ url: string; init: { method: string; headers: Record<string, string> } }> = [];
    const client = new InboxInsidersCredentialClient("ii_live_example", {
      transport: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, json: async () => exportBody };
      },
    });
    await client.exportCredentials("11111111-2222-3333-4444-555555555555");
    expect(calls[0]!.url).toBe(
      "https://inboxinsiders.io/api/v1/instant-orders/export?run_id=11111111-2222-3333-4444-555555555555",
    );
    expect(calls[0]!.init.headers.authorization).toBe("Bearer ii_live_example");
    expect(Object.getOwnPropertyNames(InboxInsidersReadClient.prototype)).not.toContain("exportCredentials");
  });

  it("refuses a mismatched run instead of attaching the wrong credentials", () => {
    expect(() => parseInboxInsidersCredentialExport(exportBody, "another-run"))
      .toThrow("inbox_insiders_run_identity_mismatch");
  });
});

describe("composing one observation from both providers", () => {
  it("reports each approved mailbox with what Instantly said about it", () => {
    const observation = buildInfrastructureObservation({
      config: config(),
      source: { kind: "inbox-insiders", order: parseInboxInsidersOrder(orderBody(), "run-1") },
      accounts: [account(), account({ email: "sam@send-acme.com", statWarmupScore: 40 })],
      observedAt: 1_800_000_000_000,
    });
    expect(observation.mailboxes.map((row) => row.email))
      .toEqual(["alex@send-acme.com", "sam@send-acme.com"]);
    expect(observation.mailboxes[0]).toMatchObject({
      connectionHealthy: true, setupPending: false, warmupEnabled: true, warmupScore: 96,
    });
    expect(observation.mailboxes[1]!.warmupScore).toBe(40);
    expect(observation.missingMailboxes).toEqual([]);
  });

  it("never invents a reading for a mailbox Instantly did not list", () => {
    const observation = buildInfrastructureObservation({
      config: config(),
      source: { kind: "inbox-insiders", order: parseInboxInsidersOrder(orderBody(), "run-1") },
      accounts: [account()],
      observedAt: 1_800_000_000_000,
    });
    // Absent is recorded as absent. A mailbox with no reading is not one scoring zero, and it
    // is certainly not one that is fine.
    expect(observation.mailboxes).toHaveLength(1);
    expect(observation.missingMailboxes).toEqual(["sam@send-acme.com"]);
  });

  it("ignores accounts belonging to other campaigns in the same workspace", () => {
    const observation = buildInfrastructureObservation({
      config: config(),
      source: { kind: "inbox-insiders", order: parseInboxInsidersOrder(orderBody(), "run-1") },
      accounts: [account(), account({ email: "someone@other-client.com" })],
      observedAt: 1_800_000_000_000,
    });
    expect(observation.mailboxes.map((row) => row.email)).toEqual(["alex@send-acme.com"]);
  });

  it("carries the order status through untouched, whatever the mailboxes look like", () => {
    for (const status of ["queued", "running", "completed_with_warnings", "failed", "cancelled"]) {
      const observation = buildInfrastructureObservation({
        config: config(),
        source: { kind: "inbox-insiders", order: parseInboxInsidersOrder(orderBody({ status }), "run-1") },
        accounts: [account(), account({ email: "sam@send-acme.com" })],
        observedAt: 1_800_000_000_000,
      });
      // Perfectly healthy mailboxes never promote the order's own status.
      expect(observation.order?.status).toBe(status);
    }
  });

  it("reads an unhealthy or half-configured account honestly", () => {
    const observation = buildInfrastructureObservation({
      config: config(),
      source: { kind: "inbox-insiders", order: parseInboxInsidersOrder(orderBody(), "run-1") },
      accounts: [
        account({ status: { code: -1, label: "connection_error" } as InstantlyAccount["status"] }),
        account({ email: "sam@send-acme.com", setupPending: true }),
      ],
      observedAt: 1_800_000_000_000,
    });
    expect(observation.mailboxes[0]!.connectionHealthy).toBe(false);
    expect(observation.mailboxes[1]!.setupPending).toBe(true);
  });

  it("omits a warmup start it cannot read rather than guessing one", () => {
    const observation = buildInfrastructureObservation({
      config: config(),
      source: { kind: "inbox-insiders", order: parseInboxInsidersOrder(orderBody(), "run-1") },
      accounts: [account({ timestampWarmupStart: null, statWarmupScore: null })],
      observedAt: 1_800_000_000_000,
    });
    expect(observation.mailboxes[0]!.warmupStartedAt).toBeUndefined();
    expect(observation.mailboxes[0]!.warmupScore).toBeUndefined();
  });

  it("produces the same payload for the same reading, so a re-sync changes nothing", () => {
    const build = () => buildInfrastructureObservation({
      config: config(),
      source: { kind: "inbox-insiders", order: parseInboxInsidersOrder(orderBody(), "run-1") },
      accounts: [account({ email: "sam@send-acme.com" }), account()],
      observedAt: 1_800_000_000_000,
    });
    expect(JSON.stringify(build())).toBe(JSON.stringify(build()));
  });

  it("summarises what was seen without claiming the campaign is ready", () => {
    const summary = describeObservation(buildInfrastructureObservation({
      config: config(),
      source: { kind: "inbox-insiders", order: parseInboxInsidersOrder(orderBody(), "run-1") },
      accounts: [account()],
      observedAt: 1_800_000_000_000,
    })).join(" ");
    expect(summary).toContain("order: completed");
    // The verdict belongs to the readiness evaluator, and saying it twice is how two voices
    // come to disagree.
    expect(summary).not.toMatch(/ready|pass|launch/i);
  });
});
