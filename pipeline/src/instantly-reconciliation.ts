import type { CampaignConfig } from "./config";
import type { InstantlyAccount, InstantlyStatusMessage } from "./providers/instantly";

export type InstantlyMailboxReconciliation = {
  setMatches: boolean;
  healthMatches: boolean;
  expectedCount: number;
  observedApprovedCount: number;
  ignoredWorkspaceAccountCount: number;
  missing: string[];
  unexpectedOnApprovedDomains: string[];
  duplicates: string[];
  mainDomainSenders: string[];
  inactive: string[];
  setupPending: string[];
  connectionErrors: string[];
  warmupInactive: string[];
  statusMessages: Array<{ email: string; statusMessage: InstantlyStatusMessage }>;
  byDomain: Record<string, { expected: number; observed: number }>;
};

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1);
}

export function reconcileInstantlyMailboxes(
  config: CampaignConfig,
  accounts: InstantlyAccount[],
): InstantlyMailboxReconciliation {
  const expected = new Set(config.infrastructure.sending_mailboxes);
  const approvedDomains = new Set(config.infrastructure.sending_domains);
  const mainDomain = config.client.main_website_domain;
  const counts = new Map<string, number>();
  const relevantAccounts: InstantlyAccount[] = [];
  let ignoredWorkspaceAccountCount = 0;

  for (const account of accounts) {
    const domain = domainOf(account.email);
    if (!approvedDomains.has(domain) && domain !== mainDomain) {
      ignoredWorkspaceAccountCount += 1;
      continue;
    }
    relevantAccounts.push(account);
    counts.set(account.email, (counts.get(account.email) ?? 0) + 1);
  }

  const observedApproved = relevantAccounts.filter((account) => approvedDomains.has(domainOf(account.email)));
  const observedEmails = new Set(observedApproved.map((account) => account.email));
  const expectedAccounts = observedApproved.filter((account) => expected.has(account.email));
  const missing = [...expected].filter((email) => !observedEmails.has(email)).sort();
  const unexpectedOnApprovedDomains = [...observedEmails].filter((email) => !expected.has(email)).sort();
  const duplicates = [...counts.entries()].filter(([, count]) => count > 1).map(([email]) => email).sort();
  const mainDomainSenders = relevantAccounts.filter((account) => domainOf(account.email) === mainDomain).map((account) => account.email).sort();
  const inactive = expectedAccounts.filter((account) => account.status.code !== 1).map((account) => account.email).sort();
  const setupPending = expectedAccounts.filter((account) => account.setupPending).map((account) => account.email).sort();
  const connectionErrors = expectedAccounts.filter((account) => account.status.code < 0).map((account) => account.email).sort();
  const warmupInactive = expectedAccounts.filter((account) => account.warmupStatus.code !== 1).map((account) => account.email).sort();
  const statusMessages = expectedAccounts
    .filter((account): account is InstantlyAccount & { statusMessage: InstantlyStatusMessage } => account.statusMessage !== null)
    .map((account) => ({ email: account.email, statusMessage: account.statusMessage }))
    .sort((left, right) => left.email.localeCompare(right.email));
  const byDomain: Record<string, { expected: number; observed: number }> = {};
  for (const domain of config.infrastructure.sending_domains) {
    byDomain[domain] = {
      expected: config.infrastructure.sending_mailboxes.filter((email) => domainOf(email) === domain).length,
      observed: observedApproved.filter((account) => domainOf(account.email) === domain).length,
    };
  }
  const setMatches = missing.length === 0 && unexpectedOnApprovedDomains.length === 0 &&
    duplicates.length === 0 && mainDomainSenders.length === 0 && observedApproved.length === expected.size;
  const healthMatches = setMatches && inactive.length === 0 && setupPending.length === 0 &&
    connectionErrors.length === 0 && warmupInactive.length === 0 && statusMessages.length === 0;

  return {
    setMatches,
    healthMatches,
    expectedCount: expected.size,
    observedApprovedCount: observedApproved.length,
    ignoredWorkspaceAccountCount,
    missing,
    unexpectedOnApprovedDomains,
    duplicates,
    mainDomainSenders,
    inactive,
    setupPending,
    connectionErrors,
    warmupInactive,
    statusMessages,
    byDomain,
  };
}
