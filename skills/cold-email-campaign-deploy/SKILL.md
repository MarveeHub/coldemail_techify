---
name: cold-email-campaign-deploy
description: Compile campaign artifacts, query Convex readiness, enforce safety and deliverability gates, and—with explicit approval—create a paused Instantly campaign. Use once strategy, approved copy and variants, and connected, healthy mailboxes exist; mailboxes may still be warming up. Warmup and lead-verification gates apply at launch.
---

# Instantly Campaign Deploy

Read `references/deployment-contract.md`. Provider-side render checking is manual and its procedure is in `references/provider-render-verification.md`; Instantly exposes no endpoint that renders a sequence for a lead, and a test send is never a substitute. Load strategy, local Apify sourcing/enrichment/verification artifacts, Instantly sequence and A/B schema, campaign metadata, and the internal `reports.campaignReadiness` result through authenticated operator tooling. Produce `scripts/campaigns/<slug>/deployment/campaign-brief.md` before any Instantly API call.

Enforce all gates:

1. Every lead has a `safe` result from independent verification no older than 30 days. The upload checks this again for each lead, and the campaign keeps Instantly's bounce protection on.
2. Every mailbox satisfies the campaign's reviewed warmup duration and health policy; no provider score alone implies launch readiness.
3. SPF, DKIM, and DMARC are confirmed.
4. Open tracking is disabled.
5. Link tracking is disabled.
6. Content is plain text without attachments and passes the campaign identity, placeholder, merge-variable, and claim-policy lint.
7. Valid Instantly spintax is present.
8. The sequence and any A/B variants exactly match the campaign-configured active steps and minimums.

Gates 1 and 2 are launch gates. Mailbox warmup and the age of lead verification never block creating the paused campaign or uploading approved leads to it; they block launch, and the launch-readiness review enforces them. While mailboxes warm up, create the paused campaign with `npm run campaign:instantly:prepare -- <slug>` once the mailboxes are connected and healthy in Instantly. It creates or reconciles only the paused campaign, and never uploads a lead or sends. Gates 3–8 apply before creation as well as before launch.

Stop on any failed or unknown gate. Validate the request against current official Instantly documentation; do not invent endpoints or payload fields. Show the campaign name, external brand, sender identity, mailbox count, lead count, schedule, daily limits, sequence depth, and paused state. Obtain explicit approval immediately before the creation request.

Create paused only. Verify the returned ID and remote paused state, then record it through Convex and campaign metadata. Never activate, send tests, upload unverified leads, or expose credentials without separate direction and approval.
