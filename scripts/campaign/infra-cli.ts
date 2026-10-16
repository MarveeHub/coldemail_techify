import { createHash, randomUUID } from "node:crypto";
import { access, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadCampaignConfig } from "../../dist/pipeline/config.js";
import {
  buildInfrastructureObservation,
  describeObservation,
  failingRecords,
  type InfrastructureSourceReading,
} from "../../dist/pipeline/infrastructure-sync.js";
import { ConvexPipelineClient } from "../../dist/pipeline/convex-client.js";
import {
  InboxInsidersCredentialClient,
  InboxInsidersPurchaseClient,
  InboxInsidersReadClient,
} from "../../dist/pipeline/providers/inbox-insiders.js";
import {
  InstantlyAccountClient,
  InstantlyReadClient,
  InstantlyWarmupClient,
  type InstantlyAccount,
  type InstantlyDomainVitals,
} from "../../dist/pipeline/providers/instantly.js";

/**
 * Reading the campaign's sending infrastructure from the providers and recording what they said.
 *
 * This is the path that populates the state a launch review reads. It is deliberately a command a
 * person runs, not something the background worker does: it needs the Instantly key, and the
 * Railway sourcing deployment must never hold one. Sourcing and readiness are separate concerns
 * with separate credentials, and keeping them apart is what stops a scheduled job from ever being
 * one configuration change away from the sequencer.
 *
 * `discover`, `check` and `sync` are read-only. Polling an order does not create or change one, and listing
 * accounts does not alter a mailbox. `warmup` is the one deliberate mutation here: after the
 * user's explicit approval it enables Instantly warmup only for the mailboxes from this campaign's
 * completed Inbox Insiders order. It never activates a campaign or sends cold email.
 *
 * `discover` finds mailboxes already present in Instantly. `connect` recovers a real completed
 * Inbox Insiders order, exports its credentials directly into memory, creates only the missing
 * Instantly accounts, verifies them, and saves the real order identifiers. It never prints or
 * stores mailbox passwords. `quote` requests priced available domains without charging. `order` accepts only a fresh saved
 * quote plus the user's explicit approval and places one idempotent paid order. `check` reads the
 * providers and prints what they said without writing. `warmup` requires the fresh token returned
 * by `check` plus the user's approval. `sync` records a read-only observation after config exists.
 */

type Operation = "discover" | "connect" | "adopt" | "quote" | "order" | "check" | "warmup" | "sync";

/** The client's own inboxes, chosen by domain from what Instantly lists. Holds no secret. */
type SavedExistingMailboxes = {
  campaignSlug: string;
  source: "existing-mailboxes";
  domains: string[];
  mailboxes: string[];
  adoptedAt: string;
};

/** The campaign's sending infrastructure: an Inbox Insiders order, or the client's own inboxes. */
type SavedInfrastructure =
  | { kind: "inbox-insiders"; order: SavedOrder }
  | { kind: "existing-mailboxes"; existing: SavedExistingMailboxes };

type SavedQuote = {
  quoteToken: string;
  quotedAt: string;
  campaignSlug: string;
  requestedMailboxes: number;
  quotedMailboxes: number;
  domains: string[];
  senderName: string;
  brandName: string;
  websiteUrl: string;
  recurringMonthlyUsd: number;
  oneTimeDomainUsd: number;
  setupFeeUsd: number;
  firstInvoiceUsd: number;
  taxIncluded: false;
  priceBasis: "inbox_insiders_api";
  domainSelection: "provider_search" | "exact_domains";
  domainSeed?: string;
  domainInstructions?: string;
};

type SavedOrder = {
  campaignSlug: string;
  runId: string;
  orderId: string;
};

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

function campaignSlug(): string {
  const slug = flag("campaign");
  if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    throw new Error("Pass --campaign <slug> naming the campaign directory.");
  }
  return slug;
}

function required(name: string): string {
  const value = process.env[name];
  // A value still as copied from .env.example (`<YOUR_..._KEY>`) holds no key.
  if (!value?.trim() || /^<[^<>]*>$/.test(value.trim())) {
    if (name === "INBOX_INSIDERS_API_KEY") {
      // Setup lets users with their own inboxes skip this key, so its absence is expected.
      throw new Error("No Inbox Insiders key is saved. It is needed only to buy new inboxes or connect an Inbox Insiders order. Ask the user to follow Steps 22-28 in Part 3 of the SOP and save the key in .env. Nothing was ordered.");
    }
    // Named rather than described, because the person running this is the one who can fix it.
    throw new Error(`${name} is not set. Add it to .env and run this again.`);
  }
  return value;
}

async function stdinJson(purpose: "purchase" | "warmup"): Promise<Record<string, unknown>> {
  process.stdin.setEncoding("utf8");
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  if (!raw.trim()) {
    throw new Error(purpose === "purchase"
      ? "The purchase needs the approved quote token and approval statement on standard input."
      : "Warmup activation needs the current activation token and the user's approval statement on standard input.");
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${purpose === "purchase" ? "The purchase" : "The warmup"} approval is not valid JSON.`);
  }
  return parsed as Record<string, unknown>;
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

function quotePath(slug: string): string {
  return resolve(".techify", `infrastructure-quote-${slug}.json`);
}

function orderPath(slug: string): string {
  return resolve(".techify", `infrastructure-order-${slug}.json`);
}

async function savedOrder(slug: string): Promise<SavedOrder> {
  const parsed = JSON.parse(await readFile(orderPath(slug), "utf8")) as Partial<SavedOrder>;
  if (parsed.campaignSlug !== slug || typeof parsed.runId !== "string" || !parsed.runId.trim() ||
      typeof parsed.orderId !== "string" || !parsed.orderId.trim()) {
    throw new Error("The saved mailbox order does not match this campaign.");
  }
  return parsed as SavedOrder;
}

function existingPath(slug: string): string {
  return resolve(".techify", `infrastructure-source-${slug}.json`);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function savedExisting(slug: string): Promise<SavedExistingMailboxes> {
  const parsed = JSON.parse(await readFile(existingPath(slug), "utf8")) as Partial<SavedExistingMailboxes>;
  if (parsed.campaignSlug !== slug || parsed.source !== "existing-mailboxes"
    || !Array.isArray(parsed.domains) || parsed.domains.length === 0
    || !Array.isArray(parsed.mailboxes) || parsed.mailboxes.length === 0) {
    throw new Error("The saved existing inboxes do not match this campaign.");
  }
  return parsed as SavedExistingMailboxes;
}

/** Exactly one source per campaign. Two would leave the launch check guessing which one counts. */
async function savedInfrastructure(slug: string): Promise<SavedInfrastructure> {
  const [hasOrder, hasExisting] = await Promise.all([fileExists(orderPath(slug)), fileExists(existingPath(slug))]);
  if (hasOrder && hasExisting) {
    throw new Error("This campaign has both an Inbox Insiders order and adopted existing inboxes saved. Keep only the one the campaign sends from.");
  }
  if (hasExisting) return { kind: "existing-mailboxes", existing: await savedExisting(slug) };
  if (hasOrder) return { kind: "inbox-insiders", order: await savedOrder(slug) };
  throw new Error("No sending inboxes are saved for this campaign. Adopt the client's existing inboxes or place an approved order first.");
}

function domainsFlag(): string[] {
  const raw = flag("domains");
  const domains = [...new Set((raw ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean))].sort();
  if (domains.length === 0) throw new Error("Pass the client's sending domains with --domains <domain1,domain2>.");
  if (domains.some((domain) => !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))) {
    throw new Error("Every sending domain must be a plain domain name, such as example.com.");
  }
  return domains;
}

/** Instantly's DNS check, read in plain words per domain. */
function authenticationStatus(domains: string[], vitals: InstantlyDomainVitals[]): Array<Record<string, unknown>> {
  const byDomain = new Map(vitals.map((entry) => [entry.domain, entry]));
  return domains.map((domain) => {
    const entry = byDomain.get(domain);
    if (!entry) return { domain, checked: false, failingRecords: null };
    const failing = failingRecords(entry);
    return { domain, checked: true, allPass: failing.length === 0, failingRecords: failing };
  });
}

function campaignAccounts(mailboxes: string[], accounts: InstantlyAccount[]): {
  matched: InstantlyAccount[];
  missing: string[];
} {
  const expected = [...new Set(mailboxes.map((email) => email.trim().toLowerCase()))].sort();
  const byEmail = new Map(accounts.map((account) => [account.email, account]));
  return {
    matched: expected.flatMap((email) => byEmail.has(email) ? [byEmail.get(email)!] : []),
    missing: expected.filter((email) => !byEmail.has(email)),
  };
}

/** What the warmup approval is tied to: the order's run, or the adopted inboxes themselves. */
function infrastructureIdentity(saved: SavedInfrastructure): string {
  return saved.kind === "inbox-insiders"
    ? saved.order.runId
    : `existing-mailboxes:${[...saved.existing.mailboxes].sort().join(",")}`;
}

function warmupActivationToken(slug: string, runId: string, accounts: InstantlyAccount[]): string {
  const state = accounts
    .map((account) => ({
      email: account.email,
      status: account.status.code,
      setupPending: account.setupPending,
      warmupStatus: account.warmupStatus.code,
    }))
    .sort((left, right) => left.email.localeCompare(right.email));
  return createHash("sha256").update(JSON.stringify({ slug, runId, state })).digest("hex");
}

/** `orderStatus` is null for the client's own inboxes, which have no order to wait for. */
function assertWarmupEligible(orderStatus: string | null, expectedCount: number, matched: InstantlyAccount[], missing: string[]): void {
  if (orderStatus !== null && orderStatus !== "completed") throw new Error("Inbox Insiders has not completed this mailbox order. Warmup was not changed.");
  if (expectedCount < 1 || missing.length > 0 || matched.length !== expectedCount) {
    throw new Error("Not every ordered mailbox is visible in Instantly. Warmup was not changed.");
  }
  if (matched.some((account) => account.status.code !== 1 || account.setupPending || account.statusMessage !== null)) {
    throw new Error("At least one ordered mailbox is not healthy and past setup in Instantly. Warmup was not changed.");
  }
  if (matched.some((account) => account.warmupStatus.code !== 0 && account.warmupStatus.code !== 1)) {
    throw new Error("At least one ordered mailbox has a warmup error that needs review. Warmup was not changed.");
  }
}

function mailboxStatus(accounts: InstantlyAccount[]): Array<Record<string, unknown>> {
  return accounts.map((account) => ({
    email: account.email,
    accountStatus: account.status.label,
    setupPending: account.setupPending,
    warmupStatus: account.warmupStatus.label,
    warmupStartedAt: account.timestampWarmupStart,
    warmupScore: account.statWarmupScore,
  }));
}

async function waitForWarmup(
  client: InstantlyReadClient,
  expectedEmails: string[],
): Promise<{ accounts: InstantlyAccount[]; allActive: boolean }> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const accounts = await client.listAccounts();
    const selected = campaignAccounts(expectedEmails, accounts);
    if (selected.missing.length === 0 && selected.matched.every((account) => account.warmupStatus.code === 1)) {
      return { accounts: selected.matched, allActive: true };
    }
    if (attempt < 9) await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_000));
  }
  const selected = campaignAccounts(expectedEmails, await client.listAccounts());
  return { accounts: selected.matched, allActive: false };
}

async function findAvailableDomains(
  client: InboxInsidersReadClient,
  input: { brandName: string; websiteUrl: string; requiredCount: number; domainInstructions?: string },
): Promise<Array<{ domain: string; priceCents: number }>> {
  const available = new Map<string, { domain: string; priceCents: number }>();
  const checked = new Set<string>();
  const compactSeed = input.brandName.replace(/[^a-z0-9]/gi, "");
  const searchSeeds = [input.brandName, compactSeed || input.brandName, compactSeed || input.brandName];
  const searchDirections = [
    input.domainInstructions,
    `${input.domainInstructions ? `${input.domainInstructions}. ` : ""}Return a different set of suitable .com alternatives without repeating the previous set.`,
    `${input.domainInstructions ? `${input.domainInstructions}. ` : ""}Try another distinct set that preserves the user's intent without repeating earlier candidates.`,
  ] as const;

  for (const [index, domainInstructions] of searchDirections.entries()) {
    const avoid = checked.size > 0
      ? ` Do not suggest these already checked domains: ${[...checked].slice(-30).join(", ")}.`
      : "";
    const suggestions = await client.suggestDomains({
      brandName: searchSeeds[index],
      websiteUrl: input.websiteUrl,
      count: 30,
      domainInstructions: domainInstructions ? `${domainInstructions}${avoid}` : undefined,
    });
    for (const suggestion of suggestions) {
      checked.add(suggestion.domain);
      if (suggestion.available) available.set(suggestion.domain, {
        domain: suggestion.domain,
        priceCents: suggestion.priceCents,
      });
    }
    if (available.size >= input.requiredCount) {
      return [...available.values()].slice(0, input.requiredCount);
    }
  }

  throw new Error(
    `Inbox Insiders did not return ${input.requiredCount} available domain${input.requiredCount === 1 ? "" : "s"} after three broadened searches. No order was placed.`,
  );
}

function exactDomains(requiredCount: number): string[] | undefined {
  const raw = flag("domains");
  if (!raw) return undefined;
  const domains = [...new Set(raw.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean))];
  if (domains.length !== requiredCount) {
    throw new Error(`Pass exactly ${requiredCount} comma-separated .com domain${requiredCount === 1 ? "" : "s"} with --domains.`);
  }
  if (domains.some((domain) => !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+com$/.test(domain))) {
    throw new Error("Every selected sending domain must be a valid .com name.");
  }
  return domains;
}

async function main(): Promise<void> {
  const operation = process.argv[2] as Operation | undefined;
  if (operation !== "discover" && operation !== "connect" && operation !== "adopt" && operation !== "quote"
    && operation !== "order" && operation !== "check" && operation !== "warmup" && operation !== "sync") {
    throw new Error("Use one infrastructure operation: discover, connect, adopt, quote, order, check, warmup, or sync.");
  }

  const slug = campaignSlug();
  if (operation === "discover") {
    const intake = JSON.parse(await readFile(resolve("scripts", "campaigns", slug, "intake.json"), "utf8"));
    const mainDomain = new URL(String(intake.business_identity?.website ?? "")).hostname.toLowerCase();
    const requestedDomain = flag("domain")?.trim().toLowerCase();
    const accounts = await new InstantlyReadClient(required("INSTANTLY_API_KEY")).listAccounts();
    const eligible = accounts.filter((account) => {
      const domain = account.email.slice(account.email.lastIndexOf("@") + 1);
      return domain !== mainDomain && (!requestedDomain || domain === requestedDomain);
    });
    const groups = new Map<string, InstantlyAccount[]>();
    for (const account of eligible) {
      const domain = account.email.slice(account.email.lastIndexOf("@") + 1);
      groups.set(domain, [...(groups.get(domain) ?? []), account]);
    }
    process.stdout.write(`${JSON.stringify({
      status: "discovered",
      campaignSlug: slug,
      candidates: [...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([domain, rows]) => ({
        domain,
        mailboxes: mailboxStatus(rows.sort((left, right) => left.email.localeCompare(right.email))),
      })),
      message: eligible.length > 0
        ? "Existing Instantly mailboxes were found. If they came from an Inbox Insiders order, recover that order with connect. Otherwise adopt the user's domains with adopt. Do not buy anything."
        : "No matching existing mailboxes are visible in Instantly. Inbox Insiders mailboxes can be connected with connect; mailboxes from any other provider must first be added to Instantly. Do not place another order.",
    }, null, 2)}\n`);
    return;
  }

  if (operation === "adopt") {
    const domains = domainsFlag();
    const intake = JSON.parse(await readFile(resolve("scripts", "campaigns", slug, "intake.json"), "utf8"));
    const mainDomain = new URL(String(intake.business_identity?.website ?? "")).hostname.toLowerCase();
    if (domains.includes(mainDomain)) {
      throw new Error(`${mainDomain} is the main website domain. Cold email must never be sent from it. Nothing was adopted.`);
    }
    if (await fileExists(orderPath(slug))) {
      throw new Error("This campaign already sends from an Inbox Insiders order. Nothing was adopted.");
    }
    const instantly = new InstantlyReadClient(required("INSTANTLY_API_KEY"));
    const accounts = (await instantly.listAccounts())
      .filter((account) => domains.includes(account.email.slice(account.email.lastIndexOf("@") + 1)))
      .sort((left, right) => left.email.localeCompare(right.email));
    const withoutInboxes = domains.filter((domain) => !accounts.some((account) => account.email.endsWith(`@${domain}`)));
    if (withoutInboxes.length > 0) {
      throw new Error(`Instantly lists no inboxes on ${withoutInboxes.join(", ")}. Add them to Instantly first. Nothing was adopted.`);
    }
    if (accounts.length > 100) throw new Error("More than 100 inboxes were selected. Choose fewer domains. Nothing was adopted.");
    // Instantly's own reading of the domains' DNS. Recorded later by sync; shown now so a missing
    // record reaches the client before warmup, not at launch.
    const vitals = await instantly.testAccountVitals(accounts.map((account) => account.email));
    const saved: SavedExistingMailboxes = {
      campaignSlug: slug,
      source: "existing-mailboxes",
      domains,
      mailboxes: accounts.map((account) => account.email),
      adoptedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(existingPath(slug), saved);
    const authentication = authenticationStatus(domains, vitals);
    const dnsPassing = authentication.every((row) => row.allPass === true);
    process.stdout.write(`${JSON.stringify({
      status: "adopted",
      campaignSlug: slug,
      source: "existing-mailboxes",
      domains,
      mailboxes: mailboxStatus(accounts),
      domainAuthentication: authentication,
      purchasePlaced: false,
      message: dnsPassing
        ? "The user's own inboxes were adopted for this campaign. Every domain passes Instantly's MX, SPF, DKIM and DMARC check. No purchase was made."
        : "The user's own inboxes were adopted for this campaign. At least one domain does not pass Instantly's MX, SPF, DKIM and DMARC check; the campaign cannot launch until the domain's DNS host fixes the named records. No purchase was made.",
    }, null, 2)}\n`);
    return;
  }

  if (operation === "connect") {
    const runId = flag("run-id")?.trim();
    if (!runId) throw new Error("Locate the existing Inbox Insiders order and pass its real run ID with --run-id.");
    const inboxKey = required("INBOX_INSIDERS_API_KEY");
    const instantlyKey = required("INSTANTLY_API_KEY");
    const read = new InboxInsidersReadClient(inboxKey);
    const instantly = new InstantlyReadClient(instantlyKey);
    const [order, before] = await Promise.all([read.getOrder(runId), instantly.listAccounts()]);
    if (order.status !== "completed" && order.status !== "completed_with_warnings") {
      throw new Error("The existing Inbox Insiders order is not complete, so its mailboxes cannot be connected yet.");
    }
    let selected = campaignAccounts(order.mailboxes, before);
    let created = 0;
    if (selected.missing.length > 0) {
      const intake = JSON.parse(await readFile(resolve("scripts", "campaigns", slug, "intake.json"), "utf8"));
      const senderName = String(intake.business_identity?.sender_full_name ?? "").trim().split(/\s+/);
      if (senderName.length < 2) throw new Error("The approved campaign brief needs the sender's first and last name.");
      const exported = await new InboxInsidersCredentialClient(inboxKey).exportCredentials(runId);
      if (exported.orderId !== order.orderId) throw new Error("The Inbox Insiders credential export does not match the selected order.");
      const credentials = new Map(exported.mailboxes.map((mailbox) => [mailbox.email, mailbox]));
      const accountClient = new InstantlyAccountClient(instantlyKey);
      for (const email of selected.missing) {
        const mailbox = credentials.get(email);
        if (!mailbox) throw new Error("Inbox Insiders did not export every mailbox that needs to be connected.");
        await accountClient.createSmtpAccount({
          email: mailbox.email,
          firstName: senderName[0]!,
          lastName: senderName.slice(1).join(" "),
          password: mailbox.password,
          imapHost: mailbox.imapHost,
          imapPort: mailbox.imapPort,
          smtpHost: mailbox.smtpHost,
          smtpPort: mailbox.smtpPort,
        });
        created += 1;
      }
      selected = campaignAccounts(order.mailboxes, await instantly.listAccounts());
    }
    if (selected.missing.length > 0) {
      throw new Error("Instantly still does not show every existing mailbox. No new mailbox order was placed.");
    }
    await writeJsonAtomic(orderPath(slug), {
      campaignSlug: slug,
      runId: order.runId,
      orderId: order.orderId,
      status: order.status,
      recoveredAt: new Date().toISOString(),
      source: "existing_inbox_insiders_order",
    });
    process.stdout.write(`${JSON.stringify({
      status: "connected",
      campaignSlug: slug,
      runId: order.runId,
      orderId: order.orderId,
      orderStatus: order.status,
      domains: order.domains,
      mailboxes: mailboxStatus(selected.matched),
      createdAccountCount: created,
      purchasePlaced: false,
      message: created > 0
        ? "The existing mailboxes were connected to Instantly and verified. No purchase was made."
        : "Every existing mailbox was already connected to Instantly. The real order was recovered locally; no purchase was made.",
    }, null, 2)}\n`);
    return;
  }

  if (operation === "quote") {
    const requested = Number(flag("quantity"));
    if (!Number.isSafeInteger(requested) || requested < 1 || requested > 90) {
      throw new Error("Pass --quantity <1-90> with the number of sending addresses requested.");
    }
    const quantity = Math.max(3, Math.ceil(requested / 3) * 3);
    const domainCount = quantity / 3;
    const intake = JSON.parse(await readFile(resolve("scripts", "campaigns", slug, "intake.json"), "utf8"));
    const brandName = String(intake.business_identity?.public_brand_name ?? "").trim();
    const websiteUrl = String(intake.business_identity?.website ?? "").trim();
    const senderName = String(intake.business_identity?.sender_full_name ?? "").trim();
    if (!brandName || !websiteUrl || !senderName) {
      throw new Error("The approved campaign brief is missing its brand, website, or sender name.");
    }
    const inboxInsiders = new InboxInsidersReadClient(required("INBOX_INSIDERS_API_KEY"));
    const requestedDomains = exactDomains(domainCount);
    const domainSeed = flag("domain-seed")?.trim();
    const domainInstructions = flag("domain-instructions")?.trim();
    if (requestedDomains && (domainSeed || domainInstructions)) {
      throw new Error("Use either --domains for exact choices or --domain-seed/--domain-instructions for a guided search, not both.");
    }
    let domains: Array<{ domain: string; priceCents: number }>;
    if (requestedDomains) {
      const checked = await inboxInsiders.checkDomains(requestedDomains);
      const unavailable = checked.filter((entry) => !entry.available).map((entry) => entry.domain);
      if (unavailable.length > 0) {
        throw new Error(`These selected domains are no longer available: ${unavailable.join(", ")}. No order was placed.`);
      }
      domains = checked.map(({ domain, priceCents }) => ({ domain, priceCents }));
    } else {
      domains = await findAvailableDomains(inboxInsiders, {
        brandName: domainSeed || brandName,
        websiteUrl,
        requiredCount: domainCount,
        domainInstructions,
      });
    }
    const monthlyCents = quantity * 350;
    // The authenticated Instant Order API documents $3.50/mailbox/month plus
    // the live domain price. Its API order path does not list a mailbox setup
    // fee, even though other Inbox Insiders sales channels can have one.
    const setupCents = 0;
    const domainCents = domains.reduce((sum, entry) => sum + entry.priceCents, 0);
    const quoted = {
      quotedAt: new Date().toISOString(),
      campaignSlug: slug,
      requestedMailboxes: requested,
      quotedMailboxes: quantity,
      domains: domains.map((entry) => entry.domain),
      senderName,
      brandName,
      websiteUrl,
      recurringMonthlyUsd: monthlyCents / 100,
      oneTimeDomainUsd: domainCents / 100,
      setupFeeUsd: setupCents / 100,
      firstInvoiceUsd: (monthlyCents + setupCents + domainCents) / 100,
      taxIncluded: false as const,
      priceBasis: "inbox_insiders_api" as const,
      domainSelection: requestedDomains ? "exact_domains" as const : "provider_search" as const,
      ...(domainSeed && !requestedDomains ? { domainSeed } : {}),
      ...(domainInstructions ? { domainInstructions } : {}),
    };
    const quoteToken = createHash("sha256").update(JSON.stringify(quoted)).digest("hex");
    const saved: SavedQuote = { quoteToken, ...quoted };
    await writeJsonAtomic(quotePath(slug), saved);
    process.stdout.write(`${JSON.stringify({
      status: "quoted",
      quoteToken,
      ...quoted,
      mailboxesPerDomain: 3,
      selectedDomains: domains.map((entry) => entry.domain),
      purchaseAuthorized: false,
      message: `${requested === quantity
        ? "This is a non-charging API price check."
        : `Inbox Insiders requires three mailboxes per domain, so ${requested} was rounded to ${quantity}.`} No order was placed. The first-invoice amount is before any tax the provider may add.`,
    }, null, 2)}\n`);
    return;
  }

  if (operation === "order") {
    const request = await stdinJson("purchase");
    const approvalStatement = String(request.approvalStatement ?? "").trim();
    const suppliedToken = String(request.quoteToken ?? "").trim();
    if (!approvalStatement || !/^[a-f0-9]{64}$/.test(suppliedToken)) {
      throw new Error("The exact displayed quote needs the user's clear purchase approval. Nothing was ordered.");
    }
    const quote = JSON.parse(await readFile(quotePath(slug), "utf8")) as SavedQuote;
    if (quote.campaignSlug !== slug || quote.quoteToken !== suppliedToken) {
      throw new Error("The approved quote does not match the current saved quote. Nothing was ordered.");
    }
    if (quote.priceBasis !== "inbox_insiders_api" || quote.taxIncluded !== false || quote.setupFeeUsd !== 0) {
      throw new Error("The saved price uses an obsolete Inbox Insiders pricing basis. Request a fresh price before approving a purchase.");
    }
    if (!Number.isFinite(Date.parse(quote.quotedAt)) || Date.now() - Date.parse(quote.quotedAt) > 10 * 60_000) {
      throw new Error("The quote is more than ten minutes old. Request a fresh quote before approving a purchase.");
    }
    const apiKey = required("INBOX_INSIDERS_API_KEY");
    const checked = await new InboxInsidersReadClient(apiKey).checkDomains(quote.domains);
    const currentDomainUsd = checked.reduce((sum, entry) => sum + entry.priceCents, 0) / 100;
    if (checked.some((entry) => !entry.available) || currentDomainUsd !== quote.oneTimeDomainUsd) {
      throw new Error("Domain availability or pricing changed after the quote. Nothing was ordered. Request a fresh quote.");
    }
    const idempotencyKey = createHash("sha256").update(`inbox-order:${slug}:${quote.quoteToken}`).digest("hex");
    const client = new InboxInsidersPurchaseClient(apiKey);
    const order = await client.createOrder({
      domains: quote.domains,
      senderName: quote.senderName,
      brandName: quote.brandName,
      websiteUrl: quote.websiteUrl,
      instantlyApiKey: required("INSTANTLY_API_KEY"),
      idempotencyKey,
    });
    await writeJsonAtomic(orderPath(slug), {
      campaignSlug: slug,
      quoteToken: quote.quoteToken,
      approvalStatement,
      approvedAt: new Date().toISOString(),
      ...order,
    });
    process.stdout.write(`${JSON.stringify({
      status: "ordered",
      campaignSlug: slug,
      runId: order.runId,
      orderId: order.orderId,
      orderStatus: order.status,
      quotedMailboxes: quote.quotedMailboxes,
      domains: quote.domains,
      message: "The approved order was placed once. Use the run ID to check provisioning.",
    }, null, 2)}\n`);
    return;
  }

  const saved = await savedInfrastructure(slug);
  const instantlyApiKey = required("INSTANTLY_API_KEY");
  const instantly = new InstantlyReadClient(instantlyApiKey);
  const identity = infrastructureIdentity(saved);

  // The order says which mailboxes and domains belong to the campaign; for the client's own
  // inboxes, the adopted list does. Everything after this reads the same either way.
  const [order, accounts] = await Promise.all([
    saved.kind === "inbox-insiders"
      ? new InboxInsidersReadClient(required("INBOX_INSIDERS_API_KEY")).getOrder(saved.order.runId)
      : Promise.resolve(null),
    instantly.listAccounts(),
  ]);
  const expectedMailboxes = order ? order.mailboxes : saved.kind === "existing-mailboxes" ? saved.existing.mailboxes : [];
  const expectedDomains = order ? order.domains : saved.kind === "existing-mailboxes" ? saved.existing.domains : [];
  const selected = campaignAccounts(expectedMailboxes, accounts);
  // Instantly's DNS check vouches for the client's own domains, so it is read on every check.
  const vitals = saved.kind === "existing-mailboxes" && selected.matched.length > 0
    ? await instantly.testAccountVitals(selected.matched.map((account) => account.email))
    : null;
  const sourceFacts = order
    ? { source: "inbox-insiders", runId: order.runId, orderId: order.orderId, orderStatus: order.status }
    : { source: "existing-mailboxes", domainAuthentication: authenticationStatus(expectedDomains, vitals ?? []) };

  if (operation === "check") {
    const eligible = (() => {
      try {
        assertWarmupEligible(order?.status ?? null, expectedMailboxes.length, selected.matched, selected.missing);
        return true;
      } catch {
        return false;
      }
    })();
    const paused = selected.matched.filter((account) => account.warmupStatus.code === 0);
    process.stdout.write(`${JSON.stringify({
      status: "checked",
      campaignSlug: slug,
      ...sourceFacts,
      domains: expectedDomains,
      mailboxes: mailboxStatus(selected.matched),
      missingMailboxes: selected.missing,
      warmupActivationRequired: paused.length > 0,
      warmupActivationEligible: eligible,
      ...(eligible && paused.length > 0
        ? { warmupActivationToken: warmupActivationToken(slug, identity, selected.matched) }
        : {}),
      message: paused.length > 0
        ? "Warmup is paused. Ask for explicit approval before enabling Instantly warmup for these campaign mailboxes."
        : "No warmup activation is required for the campaign mailboxes currently visible in Instantly.",
    }, null, 2)}\n`);
    return;
  }

  if (operation === "warmup") {
    assertWarmupEligible(order?.status ?? null, expectedMailboxes.length, selected.matched, selected.missing);
    const paused = selected.matched.filter((account) => account.warmupStatus.code === 0);
    if (paused.length === 0) {
      process.stdout.write(`${JSON.stringify({
        status: "already_active",
        campaignSlug: slug,
        mailboxes: mailboxStatus(selected.matched),
        message: "Warmup was already active for every campaign mailbox. No change was made.",
      }, null, 2)}\n`);
      return;
    }
    const request = await stdinJson("warmup");
    const approvalStatement = String(request.approvalStatement ?? "").trim();
    const suppliedToken = String(request.activationToken ?? "").trim();
    const currentToken = warmupActivationToken(slug, identity, selected.matched);
    if (!approvalStatement || suppliedToken !== currentToken) {
      throw new Error("Warmup activation needs the user's approval of the currently observed campaign mailboxes. Nothing was changed.");
    }
    const warmup = new InstantlyWarmupClient(instantlyApiKey);
    const job = await warmup.enableWarmup(paused.map((account) => account.email));
    const verified = await waitForWarmup(warmup, expectedMailboxes);
    process.stdout.write(`${JSON.stringify({
      status: verified.allActive ? "activated" : "activation_pending",
      campaignSlug: slug,
      activatedMailboxCount: paused.length,
      job: { id: job.id, status: job.status, progress: job.progress },
      mailboxes: mailboxStatus(verified.accounts),
      message: verified.allActive
        ? "Instantly confirms warmup is active for every campaign mailbox. The cold-email campaign remains paused."
        : "Instantly accepted the warmup request, but not every mailbox reports active yet. Re-run the read-only check shortly; do not submit another activation request.",
    }, null, 2)}\n`);
    return;
  }

  const config = await loadCampaignConfig(slug);
  if (config.infrastructure.provider !== saved.kind) {
    throw new Error("The campaign configuration names a different sending infrastructure source than the saved one.");
  }
  if (saved.kind === "inbox-insiders" && config.infrastructure.request_run_id !== saved.order.runId) {
    throw new Error("The campaign configuration does not match the saved mailbox order.");
  }
  if (saved.kind === "existing-mailboxes"
    && [...config.infrastructure.sending_mailboxes].sort().join(",") !== [...saved.existing.mailboxes].sort().join(",")) {
    throw new Error("The campaign configuration does not list the same inboxes that were adopted.");
  }

  const source: InfrastructureSourceReading = order
    ? { kind: "inbox-insiders", order }
    : { kind: "existing-mailboxes", vitals: vitals ?? [] };
  const observation = buildInfrastructureObservation({
    config, source, accounts, observedAt: Date.now(),
  });

  let recorded: unknown = null;
  if (operation === "sync") {
    const client = new ConvexPipelineClient(required("CONVEX_URL"), required("PIPELINE_SERVICE_TOKEN"));
    recorded = await client.recordInfrastructureState({
      campaignSlug: observation.campaignSlug,
      environment: observation.environment,
      observedAt: observation.observedAt,
      source: observation.source,
      ...(observation.order === undefined ? {} : { order: observation.order }),
      domains: observation.domains,
      mailboxes: observation.mailboxes,
    });
  }

  process.stdout.write(`${JSON.stringify({
    status: operation === "sync" ? "recorded" : "checked",
    campaignSlug: observation.campaignSlug,
    environment: observation.environment,
    // The provider's own words, so the assistant reads a fact rather than a conclusion.
    source: observation.source,
    ...(observation.order === undefined ? {} : { orderStatus: observation.order.status }),
    summary: describeObservation(observation),
    missingMailboxes: observation.missingMailboxes,
    recorded,
  }, null, 2)}\n`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Unknown infrastructure error"}\n`);
  process.exitCode = 1;
});
