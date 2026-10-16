/**
 * Reading the status of an Inbox Insiders provisioning order.
 *
 * Non-charging provider reads. This client can poll one order and request priced domain
 * suggestions for a quote. It cannot create an order or reach the credential export. An order
 * costs real money the moment it is created, so that capability does not belong in the module a
 * readiness check or quote command calls.
 *
 * It talks to `GET /instant-orders/{runId}`, which the provider documents as the vendor-redacted
 * poll — it returns the order's status and never a mailbox password. The status vocabulary below
 * is the provider's own, copied from their published contract rather than invented here, and this
 * module does not decide what any of it means. A caller that wants to know whether a campaign may
 * launch asks the readiness gates, not this file.
 *
 * The response is parsed strictly. A body that does not match the documented shape is a refusal
 * rather than a default, because "we could not read the provider's answer" and "the provider said
 * everything is fine" must never collapse into the same value.
 */

/** Exactly the statuses the provider documents for the public poll. */
export const INBOX_INSIDERS_ORDER_STATUSES = [
  "queued",
  "running",
  "completed",
  "completed_with_warnings",
  "failed",
  "cancelled",
] as const;

export type InboxInsidersOrderStatus = typeof INBOX_INSIDERS_ORDER_STATUSES[number];

export type InboxInsidersOrder = {
  runId: string;
  orderId: string;
  status: InboxInsidersOrderStatus;
  currentStep: string | null;
  errorMessage: string | null;
  /** Present only once the provider reports the order finished. */
  domains: string[];
  mailboxes: string[];
};

export type InboxInsidersCreatedOrder = {
  runId: string;
  orderId: string;
  status: "queued" | "running" | "pending_setup";
};

export type InboxInsidersMailboxCredential = {
  email: string;
  password: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
};

export type InboxInsidersCredentialExport = {
  runId: string;
  orderId: string;
  status: "completed" | "completed_with_warnings";
  domains: string[];
  mailboxes: InboxInsidersMailboxCredential[];
};

export class InboxInsidersProviderError extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super(code);
    this.name = "InboxInsidersProviderError";
  }
}

export type InboxInsidersTransport = (
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; signal?: unknown },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const BASE_URL = "https://inboxinsiders.io/api/v1";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, max = 500): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
  }
  return value.trim();
}

function optionalText(value: unknown, max = 500): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > max) {
    throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function status(value: unknown): InboxInsidersOrderStatus {
  const candidate = text(value, 100).toLowerCase();
  // An unrecognised status is never treated as progress, and never as success.
  if (!(INBOX_INSIDERS_ORDER_STATUSES as readonly string[]).includes(candidate)) {
    throw new InboxInsidersProviderError("inbox_insiders_unknown_status");
  }
  return candidate as InboxInsidersOrderStatus;
}

function stringList(value: unknown, read: (entry: unknown) => string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 1000) {
    throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
  }
  return value.map(read);
}

function port(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 65_535) {
    throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
  }
  return value as number;
}

export function parseInboxInsidersCredentialExport(
  value: unknown,
  expectedRunId: string,
): InboxInsidersCredentialExport {
  const record = object(value);
  const exportStatus = status(record.status);
  if (exportStatus !== "completed" && exportStatus !== "completed_with_warnings") {
    throw new InboxInsidersProviderError("inbox_insiders_order_not_ready");
  }
  const runId = optionalText(record.run_id) ?? optionalText(record.id) ?? expectedRunId;
  if (runId !== expectedRunId) {
    throw new InboxInsidersProviderError("inbox_insiders_run_identity_mismatch");
  }
  if (!Array.isArray(record.mailboxes) || record.mailboxes.length < 1 || record.mailboxes.length > 1000) {
    throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
  }
  return {
    runId,
    orderId: text(record.order_id, 200),
    status: exportStatus,
    domains: stringList(record.domains, (entry) => {
      const domain = typeof entry === "string" ? entry : object(entry).domain;
      return text(domain, 253).toLowerCase();
    }),
    mailboxes: record.mailboxes.map((entry) => {
      const mailbox = object(entry);
      return {
        email: text(mailbox.email, 320).toLowerCase(),
        password: text(mailbox.password, 2_000),
        imapHost: text(mailbox.imap_host, 253),
        imapPort: port(mailbox.imap_port),
        smtpHost: text(mailbox.smtp_host, 253),
        smtpPort: port(mailbox.smtp_port),
      };
    }),
  };
}

export function parseInboxInsidersOrder(value: unknown, runId: string): InboxInsidersOrder {
  const record = object(value);
  const exported = record.export === undefined || record.export === null
    ? {}
    : object(record.export);
  return {
    runId: optionalText(record.id) ?? optionalText(record.run_id) ?? runId,
    orderId: text(record.order_id, 200),
    status: status(record.status),
    currentStep: optionalText(record.current_step, 200),
    errorMessage: optionalText(record.error_message),
    domains: stringList(exported.domains ?? record.domains, (entry) =>
      typeof entry === "string" ? text(entry, 253).toLowerCase() : text(object(entry).domain, 253).toLowerCase()),
    mailboxes: stringList(exported.mailboxes ?? record.mailboxes, (entry) =>
      typeof entry === "string" ? text(entry, 320).toLowerCase() : text(object(entry).email, 320).toLowerCase()),
  };
}

export class InboxInsidersReadClient {
  private readonly transport: InboxInsidersTransport;
  private readonly timeoutMs: number;

  constructor(private readonly apiKey: string, options: {
    transport?: InboxInsidersTransport;
    timeoutMs?: number;
  } = {}) {
    if (!apiKey.trim()) throw new Error("INBOX_INSIDERS_API_KEY is required");
    this.timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1_000 || this.timeoutMs > 120_000) {
      throw new Error("Inbox Insiders request timeout is invalid");
    }
    this.transport = options.transport ?? ((url, init) => fetch(url, init as RequestInit));
  }

  /** Suggest domains with live availability and prices. Never orders or charges. */
  async suggestDomains(input: {
    brandName: string;
    websiteUrl: string;
    count: number;
    domainInstructions?: string;
  }): Promise<Array<{
    domain: string;
    available: boolean;
    priceCents: number;
  }>> {
    if (!input.brandName.trim() || !input.websiteUrl.trim()
      || !Number.isSafeInteger(input.count) || input.count < 1 || input.count > 30) {
      throw new InboxInsidersProviderError("inbox_insiders_invalid_suggestion_request");
    }
    const response = await this.transport(`${BASE_URL}/domains/suggest`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        brand_name: input.brandName.trim(),
        website_url: input.websiteUrl.trim(),
        count: input.count,
        ...(input.domainInstructions?.trim()
          ? { domain_instructions: input.domainInstructions.trim() }
          : {}),
      }),
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new InboxInsidersProviderError("inbox_insiders_unauthorized", response.status);
      }
      if (response.status === 429) {
        throw new InboxInsidersProviderError("inbox_insiders_rate_limited", response.status);
      }
      throw new InboxInsidersProviderError("inbox_insiders_provider_unavailable", response.status);
    }
    const record = object(await response.json());
    if (!Array.isArray(record.suggestions)) {
      throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
    }
    return record.suggestions.map((entry) => {
      const suggestion = object(entry);
      if (typeof suggestion.available !== "boolean") {
        throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
      }
      const priceCents = suggestion.price_cents;
      if (!Number.isSafeInteger(priceCents) || (priceCents as number) < 0) {
        throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
      }
      return {
        domain: text(suggestion.domain, 253).toLowerCase(),
        available: suggestion.available,
        priceCents: priceCents as number,
      };
    });
  }

  /** Recheck exact domains and their current registration prices. Never orders or charges. */
  async checkDomains(domains: string[]): Promise<Array<{ domain: string; available: boolean; priceCents: number }>> {
    if (domains.length < 1 || domains.length > 50) {
      throw new InboxInsidersProviderError("inbox_insiders_invalid_domain_check");
    }
    const response = await this.transport(`${BASE_URL}/domains/check`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ domains }),
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new InboxInsidersProviderError("inbox_insiders_unauthorized", response.status);
      }
      if (response.status === 429) {
        throw new InboxInsidersProviderError("inbox_insiders_rate_limited", response.status);
      }
      throw new InboxInsidersProviderError("inbox_insiders_provider_unavailable", response.status);
    }
    const record = object(await response.json());
    if (!Array.isArray(record.results) || record.results.length !== domains.length) {
      throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
    }
    return record.results.map((entry) => {
      const result = object(entry);
      if (typeof result.available !== "boolean" || !Number.isSafeInteger(result.price_cents)) {
        throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
      }
      return {
        domain: text(result.domain, 253).toLowerCase(),
        available: result.available,
        priceCents: result.price_cents as number,
      };
    });
  }

  /** Poll one order. Reads status only; this endpoint never returns mailbox passwords. */
  async getOrder(runId: string): Promise<InboxInsidersOrder> {
    const id = runId.trim();
    if (!/^[A-Za-z0-9-]{1,100}$/.test(id)) {
      throw new InboxInsidersProviderError("inbox_insiders_invalid_run_id");
    }
    const response = await this.transport(`${BASE_URL}/instant-orders/${encodeURIComponent(id)}`, {
      method: "GET",
      headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json" },
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new InboxInsidersProviderError("inbox_insiders_unauthorized", response.status);
      }
      if (response.status === 404) {
        throw new InboxInsidersProviderError("inbox_insiders_order_not_found", response.status);
      }
      if (response.status === 429) {
        throw new InboxInsidersProviderError("inbox_insiders_rate_limited", response.status);
      }
      throw new InboxInsidersProviderError("inbox_insiders_provider_unavailable", response.status);
    }
    return parseInboxInsidersOrder(await response.json(), id);
  }
}

/**
 * Secret-bearing export capability, intentionally separate from the read-only status client.
 * Callers must keep the returned passwords in memory and must never log or persist them.
 */
export class InboxInsidersCredentialClient {
  private readonly transport: InboxInsidersTransport;

  constructor(private readonly apiKey: string, options: { transport?: InboxInsidersTransport } = {}) {
    if (!apiKey.trim()) throw new Error("INBOX_INSIDERS_API_KEY is required");
    this.transport = options.transport ?? ((url, init) => fetch(url, init as RequestInit));
  }

  async exportCredentials(runId: string): Promise<InboxInsidersCredentialExport> {
    const id = runId.trim();
    if (!/^[A-Za-z0-9-]{1,100}$/.test(id)) {
      throw new InboxInsidersProviderError("inbox_insiders_invalid_run_id");
    }
    const response = await this.transport(
      `${BASE_URL}/instant-orders/export?run_id=${encodeURIComponent(id)}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json" },
      },
    );
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new InboxInsidersProviderError("inbox_insiders_unauthorized", response.status);
      }
      if (response.status === 404) {
        throw new InboxInsidersProviderError("inbox_insiders_order_not_found", response.status);
      }
      if (response.status === 409) {
        throw new InboxInsidersProviderError("inbox_insiders_order_not_ready", response.status);
      }
      if (response.status === 429) {
        throw new InboxInsidersProviderError("inbox_insiders_rate_limited", response.status);
      }
      throw new InboxInsidersProviderError("inbox_insiders_provider_unavailable", response.status);
    }
    return parseInboxInsidersCredentialExport(await response.json(), id);
  }
}

export class InboxInsidersPurchaseClient {
  private readonly transport: InboxInsidersTransport;

  constructor(private readonly apiKey: string, options: { transport?: InboxInsidersTransport } = {}) {
    if (!apiKey.trim()) throw new Error("INBOX_INSIDERS_API_KEY is required");
    this.transport = options.transport ?? ((url, init) => fetch(url, init as RequestInit));
  }

  async createOrder(input: {
    domains: string[];
    senderName: string;
    brandName: string;
    websiteUrl: string;
    instantlyApiKey: string;
    idempotencyKey: string;
  }): Promise<InboxInsidersCreatedOrder> {
    if (input.domains.length < 1 || input.domains.length > 30
      || !input.senderName.trim().includes(" ") || !input.brandName.trim() || !input.websiteUrl.trim()
      || !input.instantlyApiKey.trim() || !/^[a-f0-9]{32,64}$/.test(input.idempotencyKey)) {
      throw new InboxInsidersProviderError("inbox_insiders_invalid_order_request");
    }
    const response = await this.transport(`${BASE_URL}/instant-orders`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mode: "easy",
        infrastructure_type: "private_smtp",
        domains: input.domains,
        sender_name: input.senderName.trim(),
        brand_name: input.brandName.trim(),
        website_url: input.websiteUrl.trim(),
        idempotency_key: input.idempotencyKey,
        cold_email: { provider: "instantly", api_key: input.instantlyApiKey },
      }),
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new InboxInsidersProviderError("inbox_insiders_unauthorized", response.status);
      }
      if (response.status === 402) {
        throw new InboxInsidersProviderError("inbox_insiders_payment_failed", response.status);
      }
      if (response.status === 409) {
        throw new InboxInsidersProviderError("inbox_insiders_order_in_progress", response.status);
      }
      if (response.status === 422) {
        throw new InboxInsidersProviderError("inbox_insiders_order_rejected", response.status);
      }
      if (response.status === 429) {
        throw new InboxInsidersProviderError("inbox_insiders_rate_limited", response.status);
      }
      throw new InboxInsidersProviderError("inbox_insiders_provider_unavailable", response.status);
    }
    const record = object(await response.json());
    const createdStatus = text(record.status, 100).toLowerCase();
    if (!new Set(["queued", "running", "pending_setup"]).has(createdStatus)) {
      throw new InboxInsidersProviderError("inbox_insiders_invalid_response");
    }
    return {
      runId: text(record.run_id, 100),
      orderId: text(record.order_id, 200),
      status: createdStatus as InboxInsidersCreatedOrder["status"],
    };
  }
}
