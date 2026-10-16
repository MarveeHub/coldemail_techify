# Phase prompts

Adapt placeholders, but preserve these boundaries.

- Resume: “I found `<name>` at `<last runnable phase>`. Resume it, or start a new campaign?”
- New: ask for a valid slug. State that the fixed stack is Instantly, Apify, and Convex, with new inboxes from Inbox Insiders. The user's own inboxes already in Instantly can be used instead.
- Convex: explain the target development deployment and required access. If access is reported available but unvalidated, say so and approval-gate validation and every write separately. Do not request secrets in chat or offer a local database fallback.
- Instantly: distinguish reported access from validated access; approval-gate any authenticated smoke test.
- Inboxes: if the user already has outreach domains and inboxes, run `discover`, confirm their domains, and adopt them with `campaign:infra -- adopt`; never quote or ask them to buy replacements. Only for new inboxes, collect sender name, brand, website, and quantity. Quote the provider-confirmed recurring and one-time charges immediately before requesting purchase approval.
- Warmup: if the ordered mailboxes are paused in Instantly, show the exact mailbox count and ask whether to enable automated warmup traffic. After approval, enable only those campaign mailboxes and verify active status before recording the start date and available health evidence. Allow independent campaign work to continue while the campaign's reviewed warmup policy matures.
- Strategy: ask for transcripts, documents, decks, existing copy, or permission to run discovery without materials. Record external brand, sender voice, prohibited identities, proof restrictions, and pending claims before drafting.
- Apify: show the Actor or task, exact input, candidate cap, USD charge cap, and expected artifact before requesting approval.
- Qualification: summarize local candidate counts and exclusion rules before Convex writes.
- Apify email pipeline: report missing work emails and show separate Actor/build, unique record counts, operation keys, record caps, and USD caps for fallback enrichment and independent verification immediately before approval.
- Personalization: collect an explicit policy and cap paid research calls. Permit truthful segment-level observations without pretending they were individually researched; require retained sources for prospect-specific claims.
- Deployment: list upstream artifacts and all eight gates; require approval immediately before creating a paused Instantly campaign.
- Final: require the campaign's reviewed warmup duration and health policy, manual dashboard review, a separately approved test email where applicable, manual activation, and re-verification when leads exceed the campaign's freshness limit.
