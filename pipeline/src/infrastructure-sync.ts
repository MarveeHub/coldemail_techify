import type { CampaignConfig, InfrastructureProvider } from "./config";
import type { InboxInsidersOrder } from "./providers/inbox-insiders";
import type { InstantlyAccount, InstantlyDomainVitals } from "./providers/instantly";

/**
 * Turning two provider readings into the one observation a launch review reads.
 *
 * Each provider answers the half it actually knows. For an Inbox Insiders order, Inbox Insiders
 * knows whether the order it provisioned finished cleanly. For the client's own inboxes there is
 * no order, so Instantly's DNS check (MX, SPF, DKIM, DMARC) is what vouches for the domains.
 * Either way, Instantly knows whether each mailbox is connected and how its warmup is going.
 * Neither is inferred from the other, and nothing here upgrades one into the other: a completed
 * order or a clean DNS check does not make a cold mailbox warm, and a warm mailbox does not make
 * a failed order complete or a missing DMARC record present.
 *
 * This module makes no readiness decision. It composes what was observed, stamps it with the
 * moment it was read, and hands it to Convex. Every threshold — how long warmup must run, what
 * score it must reach, which order status counts as provisioned — lives in the gates, so there
 * is exactly one place where "ready" is defined.
 *
 * Only the campaign's own approved mailboxes are reported. A workspace can hold accounts from
 * other campaigns, and a stranger's healthy inbox must never help this campaign look ready.
 */

export type ObservedMailbox = {
  email: string;
  displayName?: string;
  providerStatusRaw?: string;
  /** Instantly reports code 1 for a connected, working account. */
  connectionHealthy: boolean;
  setupPending: boolean;
  warmupEnabled: boolean;
  warmupScore?: number;
  warmupStartedAt?: number;
};

export type InfrastructureObservation = {
  campaignSlug: string;
  environment: CampaignConfig["environment"];
  observedAt: number;
  source: InfrastructureProvider;
  /** Present only for an Inbox Insiders order. */
  order?: {
    orderId: string;
    runId: string;
    status: InboxInsidersOrder["status"];
    currentStep?: string;
    errorMessage?: string;
  };
  domains: Array<{ domain: string; providerStatusRaw?: string; authentication?: DomainAuthentication }>;
  mailboxes: ObservedMailbox[];
  /** Approved mailboxes Instantly did not list at all. Never silently treated as healthy. */
  missingMailboxes: string[];
};

/** Instantly's DNS reading for one domain. An indeterminate record is reported, not guessed. */
export type DomainAuthentication = {
  mx: boolean;
  spf: boolean;
  dkim: boolean;
  dmarc: boolean;
  indeterminate: Array<"mx" | "spf" | "dkim" | "dmarc">;
};

/** What vouches for the domains: the order that provisioned them, or Instantly's DNS check. */
export type InfrastructureSourceReading =
  | { kind: "inbox-insiders"; order: InboxInsidersOrder }
  | { kind: "existing-mailboxes"; vitals: InstantlyDomainVitals[] };

const RECORD_LABELS = { mx: "MX", spf: "SPF", dkim: "DKIM", dmarc: "DMARC" } as const;

/** The records that did not pass, by their usual names. Indeterminate ones count as not passed. */
export function failingRecords(authentication: DomainAuthentication): string[] {
  return (Object.keys(RECORD_LABELS) as Array<keyof typeof RECORD_LABELS>)
    .filter((name) => !authentication[name] || authentication.indeterminate.includes(name))
    .map((name) => RECORD_LABELS[name]);
}

export function buildInfrastructureObservation(input: {
  config: CampaignConfig;
  source: InfrastructureSourceReading;
  accounts: InstantlyAccount[];
  observedAt: number;
}): InfrastructureObservation {
  const { config, source, accounts, observedAt } = input;
  if (config.infrastructure.provider !== source.kind) {
    throw new Error("The campaign configuration names a different sending infrastructure source.");
  }
  const byEmail = new Map(accounts.map((account) => [account.email, account]));

  const mailboxes: ObservedMailbox[] = [];
  const missingMailboxes: string[] = [];
  for (const email of config.infrastructure.sending_mailboxes) {
    const account = byEmail.get(email);
    if (!account) {
      // Recorded as absent rather than written with defaults. A mailbox Instantly does not
      // list is not a mailbox with a zero score; it is one nothing is known about.
      missingMailboxes.push(email);
      continue;
    }
    const startedAt = account.timestampWarmupStart === null
      ? undefined
      : Date.parse(account.timestampWarmupStart);
    mailboxes.push({
      email: account.email,
      providerStatusRaw: account.status.label,
      connectionHealthy: account.status.code === 1,
      setupPending: account.setupPending,
      warmupEnabled: account.warmupStatus.code === 1,
      ...(account.statWarmupScore === null ? {} : { warmupScore: account.statWarmupScore }),
      ...(startedAt === undefined || Number.isNaN(startedAt) ? {} : { warmupStartedAt: startedAt }),
    });
  }

  // Sorted so the same observation produces the same payload, which keeps a re-sync a no-op
  // rather than a diff that looks like something changed.
  const sortedDomains = [...new Set(config.infrastructure.sending_domains.map((value) => value.toLowerCase()))].sort();

  if (source.kind === "existing-mailboxes") {
    const vitalsByDomain = new Map(source.vitals.map((entry) => [entry.domain, entry]));
    return {
      campaignSlug: config.campaign_slug,
      environment: config.environment,
      observedAt,
      source: source.kind,
      // A domain Instantly did not report on is recorded without a reading. It is not a pass.
      domains: sortedDomains.map((domain) => {
        const vitals = vitalsByDomain.get(domain);
        return vitals === undefined ? { domain } : {
          domain,
          authentication: {
            mx: vitals.mx, spf: vitals.spf, dkim: vitals.dkim, dmarc: vitals.dmarc,
            indeterminate: [...vitals.indeterminate].sort(),
          },
        };
      }),
      mailboxes: mailboxes.sort((left, right) => left.email.localeCompare(right.email)),
      missingMailboxes: missingMailboxes.sort(),
    };
  }

  const { order } = source;
  const domains = sortedDomains.map((domain) => {
    const provisioned = order.domains.includes(domain);
    return provisioned ? { domain, providerStatusRaw: "provisioned" } : { domain };
  });

  return {
    campaignSlug: config.campaign_slug,
    environment: config.environment,
    observedAt,
    source: source.kind,
    order: {
      orderId: order.orderId,
      runId: order.runId,
      status: order.status,
      ...(order.currentStep === null ? {} : { currentStep: order.currentStep }),
      ...(order.errorMessage === null ? {} : { errorMessage: order.errorMessage }),
    },
    domains,
    mailboxes: mailboxes.sort((left, right) => left.email.localeCompare(right.email)),
    missingMailboxes: missingMailboxes.sort(),
  };
}

/**
 * A short, plain summary of what was observed, for the assistant to read to the client.
 *
 * It states what the providers said and never what it implies. Whether the campaign may launch
 * is the readiness verdict's answer, and saying it twice in two voices is how the two come to
 * disagree.
 */
export function describeObservation(observation: InfrastructureObservation): string[] {
  const lines: string[] = [];
  if (observation.order) {
    lines.push(`Sending infrastructure order: ${observation.order.status.replace(/_/g, " ")}.`);
  } else {
    lines.push("Sending inboxes: the client's own, already connected to the sending tool.");
    const passing = observation.domains.filter((row) => row.authentication && failingRecords(row.authentication).length === 0);
    lines.push(`Domains passing the sending tool's MX, SPF, DKIM and DMARC check: ${passing.length} of ${observation.domains.length}.`);
    for (const row of observation.domains) {
      if (!row.authentication) lines.push(`${row.domain}: the sending tool did not report a DNS check.`);
      else if (failingRecords(row.authentication).length > 0) {
        lines.push(`${row.domain}: not passing ${failingRecords(row.authentication).join(", ")}.`);
      }
    }
  }
  lines.push(`Mailboxes checked with the sending tool: ${observation.mailboxes.length}.`);
  const connected = observation.mailboxes.filter((row) => row.connectionHealthy && !row.setupPending).length;
  lines.push(`Connected and past setup: ${connected}.`);
  const warming = observation.mailboxes.filter((row) => row.warmupEnabled).length;
  lines.push(`Warming up: ${warming}.`);
  if (observation.missingMailboxes.length > 0) {
    lines.push(`Approved mailboxes the sending tool did not list: ${observation.missingMailboxes.length}.`);
  }
  return lines;
}
