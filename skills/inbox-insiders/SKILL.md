---
name: inbox-insiders
description: Plan and, only after explicit cost approval, coordinate Inbox Insiders domain and mailbox provisioning for Instantly, including ordering, polling, idempotency, and credential-safe result capture. Use when ordering or tracking cold email infrastructure for this repository's fixed stack.
---

# Inbox Insiders

Read `references/order-contract.md`. Collect sender name, brand name, website, and mailbox quantity for Instantly. Inbox Insiders requires three mailboxes per domain on this API path. Never promise a one-mailbox order, invent capacity, or infer a safe contact volume. Run `npm run campaign:infra -- quote --campaign <slug> --quantity <count>` to get available domains and the current non-charging pre-tax API price before asking for purchase approval.

Before any quote, use the campaign's existing-infrastructure answer. When the user already owns sending domains or mailboxes, run `npm run campaign:infra -- discover --campaign <slug>` and reuse matching Instantly accounts. If an existing Inbox Insiders order is not connected to Instantly, the agent locates that order in the authenticated provider account and runs `npm run campaign:infra -- connect --campaign <slug> --run-id <run-id>`. This streams the provider's credential export directly into Instantly, creates only missing accounts, verifies them, and persists no password. Do not ask the user to connect mailboxes or buy them again. Ask only for an unavoidable provider login or authorization.

Inboxes from any other provider (domains from any registrar, inboxes on cPanel, Google Workspace, Microsoft 365 or similar) that are already in Instantly need no Inbox Insiders order. Run `npm run campaign:infra -- adopt --campaign <slug> --domains <domain1,domain2>`. It adopts every inbox Instantly lists on those domains, runs Instantly's MX, SPF, DKIM and DMARC check, and buys nothing. Tell the user plainly about any record that does not pass and that their DNS host must add it. Never steer them to buy new domains instead.

The CLI and the repository client use the same REST API. Do not install the provider CLI as a second architecture or require it from the user.

Run the non-charging price check automatically after the approved copy is saved. It is not an approval gate. Do not ask the user to request it or provide a technical prompt.

The quote command owns domain discovery. It requests a broad provider-generated candidate pool, keeps available domains, deduplicates results, and automatically asks the provider for different alternatives when necessary. Do not stop at the first unavailable set, repeat the same narrow search, or ask the user whether to look for different domains.

Domain requests express intent, not literal URL formatting. Use `--domain-seed "<seed>"` when the campaign's saved brand is a poor provider search seed, without changing the campaign brand itself. The agent chooses the sensible seed: it may remove spaces, use the meaningful brand word, or follow the user's requested concept. Add `--domain-instructions "<preference>"` for freeform guidance. Use `--domains <domain1,domain2>` when the user selects exact provider-verified domains. All routes produce the same saved quote consumed by the order command; never use an ad hoc search whose result cannot enter the real quote.

Do not invent API URLs or payload fields. Obtain current provider documentation from the user or authenticated account. Before any order request:

1. Fetch or calculate the provider-backed recurring and one-time price without purchasing.
2. Show requested quantity, rounded quantity, domain count, recurring charge, one-time charge, pre-tax first invoice, and the warning that tax may be added.
3. Ask one explicit question stating that approval will charge the saved card immediately. A short reply such as “yes” or “go ahead” counts only when it directly answers this question after the amounts and possible tax were shown; earlier permission to continue, save, commit, push, or check pricing never counts.
4. Use an idempotency key derived from the campaign and a stable request identifier.

After explicit approval of the displayed pre-tax price and possible added tax, run `npm run campaign:infra -- order --campaign <slug>` with the quote token and the user's approval wording through standard input. Never reconstruct the order request by hand.

Poll only after an approved or recovered real order exists. Use the saved order directly; checking provisioning must not depend on a campaign configuration that still needs the resulting mailbox facts. Never print SMTP passwords or API keys. Return the run ID, order ID, sender name, domains, mailbox addresses, and Instantly upload status. Persist confirmed non-secret results through the `lead-tracking-db` Convex mutations; record no campaign state before confirmation.

Provisioning completion does not mean warmup started. After every ordered mailbox is visible, active, and past setup in Instantly, inspect its warmup status. If any campaign mailbox is paused, show the exact mailbox count and ask separately whether to enable Instantly warmup. Explain that approval starts automated warmup email traffic but does not activate a cold-email campaign, upload leads, or make another purchase. After explicit approval, use the fresh activation token from `campaign:infra -- check`, run `campaign:infra -- warmup` once, and verify that every ordered mailbox reports warmup active. Never tell the user to wait for warmup before Instantly accepted the activation request.
