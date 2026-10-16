import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

/**
 * The campaign's operational readiness gates, computed once and read by everything that
 * needs them.
 *
 * They were previously computed inline inside the readiness report. Keeping the gates here
 * gives every readiness caller one definition of ready instead of allowing parallel checks
 * to drift.
 *
 * Infrastructure readiness comes from two real provider observations and nothing else. The
 * first vouches for the domains and depends on where they came from: for an Inbox Insiders
 * order, Inbox Insiders reports whether the order it provisioned completed; for the client's
 * own inboxes, Instantly's DNS check reports whether MX, SPF, DKIM and DMARC pass on every
 * domain. The second is Instantly's report of whether each mailbox is actually connected and
 * how its warmup is going. Neither is inferred from the other: a completed order or a clean DNS
 * check says nothing about whether a mailbox is warm, and a warm mailbox says nothing about
 * whether the domain behind it is set up.
 *
 * An earlier per-domain SPF/DKIM/DMARC gate was removed because nothing produced those
 * booleans, so no campaign could ever pass. The DNS readings here have a producer: Instantly's
 * `/accounts/test/vitals`, recorded by the same observation that records the mailboxes.
 */

const DAY = 24 * 60 * 60 * 1000;

/** Warmup's minimum: every mailbox warmed for this long *and* scoring above the floor. */
export const WARMUP_MINIMUM_DAYS = 14;
export const WARMUP_MINIMUM_SCORE = 90;

export type CampaignReadinessGates = {
  infrastructureWithinBound: boolean;
  statsConsistent: boolean;
  /**
   * The source vouches for the sending infrastructure: the Inbox Insiders order finished
   * cleanly, or, for the client's own inboxes, every domain passes Instantly's DNS check.
   */
  infrastructureProvisioned: boolean;
  /** Every observed mailbox is connected and past setup, as Instantly currently reports it. */
  mailboxesConnected: boolean;
  warmupReady: boolean;
  hasDeployableLeads: boolean;
  verificationFresh: boolean;
  verificationBounceRateBelowThreePercent: boolean;
};

/** What the provisioning order currently says, kept so a refusal can name the real reason. */
export type InfrastructureOrderFacts = {
  status: "queued" | "running" | "completed" | "completed_with_warnings" | "failed" | "cancelled";
  currentStep: string | null;
  observedAt: number;
  source: string;
} | null;

export type InfrastructureSource = "inbox-insiders" | "existing-mailboxes";

/**
 * Each of the client's own domains and the DNS records it does not pass, so a refusal can name
 * them. `failing: null` means Instantly gave no reading for the domain in the latest observation.
 * Null for an Inbox Insiders campaign, whose domains are vouched for by the order.
 */
export type DomainAuthenticationFacts = Array<{ domain: string; failing: string[] | null }> | null;

const AUTHENTICATION_FIELDS = [
  ["mx", "MX", "authenticationMx"], ["spf", "SPF", "authenticationSpf"],
  ["dkim", "DKIM", "authenticationDkim"], ["dmarc", "DMARC", "authenticationDmarc"],
] as const;

export type CampaignReadinessFacts = {
  gates: CampaignReadinessGates;
  infrastructureSource: InfrastructureSource;
  infrastructureOrder: InfrastructureOrderFacts;
  domainAuthentication: DomainAuthenticationFacts;
  domainCount: number;
  mailboxCount: number;
  stats: {
    candidateCount: number; leadCount: number; deployableLeadCount: number;
    messageCount: number; replyCount: number; positiveReplyCount: number;
  } | null;
  verification: {
    oldestDeployableVerifiedAt: number | null;
    expiresAt: number | null;
    bounceRateEstimate: number | null;
    completedAt: number | null;
  };
};

/**
 * Read every fact the gates depend on, and decide each gate.
 *
 * Every gate fails closed: an absent domain list, an absent mailbox list, a missing stats
 * row or an unreported bounce rate are all "not ready", never "no reason to say no".
 */
export async function readCampaignReadiness(
  ctx: QueryCtx,
  campaignId: Id<"campaigns">,
  now: number,
): Promise<CampaignReadinessFacts> {
  const [campaign, domains, mailboxes, stats, storedDeployable, freshDeployable, latestVerificationRun, order] = await Promise.all([
    ctx.db.get(campaignId),
    ctx.db.query("domains").withIndex("by_campaign_domain", (q) => q.eq("campaignId", campaignId)).take(501),
    ctx.db.query("mailboxes").withIndex("by_campaign_email", (q) => q.eq("campaignId", campaignId)).take(501),
    ctx.db.query("campaignStats").withIndex("by_campaign", (q) => q.eq("campaignId", campaignId)).unique(),
    ctx.db.query("leads").withIndex("by_campaign_data_deployable_expires_at", (q) =>
      q.eq("campaignId", campaignId).eq("dataDeployable", true)).first(),
    ctx.db.query("leads").withIndex("by_campaign_data_deployable_expires_at", (q) =>
      q.eq("campaignId", campaignId).eq("dataDeployable", true).gt("verificationExpiresAt", now)).order("asc").first(),
    ctx.db.query("providerRuns").withIndex("by_campaign_provider_operation_status_completed_at", (q) =>
      q.eq("campaignId", campaignId).eq("provider", "apify")
        .eq("operation", "email_verification").eq("status", "complete")).order("desc").first(),
    // The most recently observed provisioning order. There is one per campaign in practice,
    // because a campaign config names exactly one order.
    ctx.db.query("infrastructureOrders").withIndex("by_campaign_observed_at", (q) =>
      q.eq("campaignId", campaignId)).order("desc").first(),
  ]);

  const infrastructureWithinBound = domains.length <= 500 && mailboxes.length <= 500;

  /**
   * Only mailboxes seen in the most recent observation count.
   *
   * A mailbox that has since disappeared from Instantly leaves a row behind with an older
   * timestamp. Without this, that stale row would keep reporting the healthy warmup it had on
   * the day it vanished, and a campaign could pass on inboxes that no longer exist.
   *
   * The most recent observation is not just the newest mailbox row. `recordInfrastructureState`
   * stamps the campaign (and, for an order, the order row) with the same `observedAt` as every
   * mailbox in that call, so those stamps record the observation itself, including one in which
   * Instantly listed no mailboxes at all. Taking the newest timestamp among mailbox rows alone
   * would let an empty reading change nothing, and the rows from the last healthy reading would
   * carry on counting as current — which is the one case this filter exists for.
   */
  const source: InfrastructureSource = campaign?.infrastructureSource ?? "inbox-insiders";
  const latestObservation = mailboxes.reduce(
    (latest, row) => Math.max(latest, row.observedAt ?? 0),
    Math.max(campaign?.infrastructureObservedAt ?? 0, source === "inbox-insiders" ? order?.observedAt ?? 0 : 0));
  const currentMailboxes = latestObservation > 0
    ? mailboxes.filter((row) => row.observedAt === latestObservation)
    : [];
  const mailboxesObserved = currentMailboxes.length > 0
    && currentMailboxes.length === mailboxes.length;

  // The client's own domains, each with the records Instantly did not pass in the latest
  // observation. A reading from an earlier observation is no reading at all, and a record whose
  // lookup was indeterminate does not pass: Instantly itself says to run the check again.
  const domainAuthentication: DomainAuthenticationFacts = source === "existing-mailboxes"
    ? domains.slice(0, 500).map((row) => ({
      domain: row.domain,
      failing: latestObservation > 0 && row.authenticationObservedAt === latestObservation
        ? AUTHENTICATION_FIELDS
          .filter(([name, , field]) => row[field] !== true || (row.authenticationIndeterminate ?? []).includes(name))
          .map(([, label]) => label)
        : null,
    }))
    : null;
  const infrastructureProvisioned = source === "existing-mailboxes"
    ? infrastructureWithinBound && domainAuthentication !== null && domainAuthentication.length > 0
      && domainAuthentication.every((row) => row.failing !== null && row.failing.length === 0)
    // The provider's own word that what it provisioned was set up correctly. `completed` and
    // nothing else: an order still running has not finished, and one that completed with
    // warnings is a thing a person looks at rather than something a launch check waves past.
    : order !== null && order.status === "completed";

  return {
    gates: {
      infrastructureWithinBound,
      statsConsistent: stats !== null && stats.statsVersion === 1
        && (stats.deployableLeadCount > 0) === (storedDeployable !== null),
      infrastructureProvisioned,
      // Connected and past setup, as Instantly reports it right now.
      mailboxesConnected: infrastructureWithinBound && mailboxesObserved
        && currentMailboxes.every((row) => row.connectionHealthy === true && row.setupPending === false),
      // Time alone is never enough. Every mailbox must have warmed for the minimum period
      // *and* be scoring above the floor, so a campaign cannot become "ready" by waiting.
      warmupReady: infrastructureWithinBound && mailboxesObserved
        && currentMailboxes.every((row) => row.warmupEnabled
          && row.warmupStartedAt !== undefined
          && now - row.warmupStartedAt >= WARMUP_MINIMUM_DAYS * DAY
          && (row.warmupScore ?? 0) > WARMUP_MINIMUM_SCORE),
      hasDeployableLeads: freshDeployable !== null,
      verificationFresh: freshDeployable !== null,
      verificationBounceRateBelowThreePercent: latestVerificationRun?.bounceRateEstimate !== undefined
        && latestVerificationRun.bounceRateEstimate < 0.03,
    },
    infrastructureSource: source,
    // An order says nothing about the client's own inboxes, even one left from an earlier setup.
    infrastructureOrder: order === null || source !== "inbox-insiders" ? null : {
      status: order.status,
      currentStep: order.currentStep ?? null,
      observedAt: order.observedAt,
      source: order.source,
    },
    domainAuthentication,
    domainCount: Math.min(domains.length, 500),
    mailboxCount: Math.min(mailboxes.length, 500),
    stats: stats === null ? null : {
      candidateCount: stats.candidateCount, leadCount: stats.leadCount,
      deployableLeadCount: stats.deployableLeadCount, messageCount: stats.messageCount,
      replyCount: stats.replyCount, positiveReplyCount: stats.positiveReplyCount,
    },
    verification: {
      oldestDeployableVerifiedAt: freshDeployable?.verifiedAt ?? null,
      expiresAt: freshDeployable?.verificationExpiresAt ?? null,
      bounceRateEstimate: latestVerificationRun?.bounceRateEstimate ?? null,
      completedAt: latestVerificationRun?.completedAt ?? null,
    },
  };
}
