---
name: cold-email-quickstart
description: Guide a user from zero to a paused Instantly cold email campaign by coordinating Inbox Insiders, Convex, Apify sourcing/enrichment/verification, copywriting, testing, and deployment with resumable state and explicit approval gates. Use for campaign quickstarts, onboarding, or resuming an incomplete campaign on this repository's fixed stack.
---

# Cold Email Quickstart

Coordinate the sibling skills in this repository. Read `references/phase-prompts.md` before showing a phase gate and `references/state-contract.md` before creating or updating state.

## Safety contract

- Never ask the user to paste a secret into chat. Direct them to copy `.env.example` to `.env` and set values locally.
- Never print secret values. Check only whether a required key exists and is not a documented placeholder.
- Treat account creation, provider calls, scraping, enrichment, verification, AI generation, purchases, Convex provisioning or writes, browser authentication, and Instantly deployment as external actions. Explain the exact action and cost or risk, then obtain explicit approval immediately before it.
- Do not execute external or paid actions during planning or setup.
- Fix the stack to Instantly, Apify, and Convex, with new inboxes from Inbox Insiders. The user's own inboxes already in Instantly, from any provider, are adopted instead of replaced. Provider-specific Apify Actors remain configuration-driven and gated by reviewed contracts.
- Create Instantly campaigns in paused state only. Never activate them.
- Keep campaign files under `scripts/campaigns/<slug>/`. Validate the slug against `^[a-z0-9][a-z0-9-]*$`.
- Update metadata atomically with an explicit temporary path; never use `$_`.
- Keep `.metadata.json` as a secret-free resume checkpoint. Treat Convex as authoritative for operational records after it is configured.
- Distinguish credential availability from credential validation. `available_unvalidated` never authorizes an authenticated check or provider action.
- Carry campaign-level external identity, claim approval, sender voice, and prohibited-term rules through strategy, copy, testing, and deployment.

## Phase graph

1. Preflight: choose new or resume; initialize `.metadata.json` from the state contract.
2. Convex: use `lead-tracking-db`; validate the selected deployment without exposing credentials.
3. Instantly access: verify configuration; approval-gate any smoke test.
4. Inboxes: use `inbox-insiders`. Adopt the user's own inboxes already in Instantly with `campaign:infra -- adopt`, or order new ones; record confirmed domains and mailboxes through Convex.
5. Warmup: inspect the ordered mailboxes in Instantly. If warmup is paused, obtain separate approval, enable it only for those campaign mailboxes, and verify that Instantly reports it active before recording the start. Then track the campaign's reviewed warmup duration and health requirements. Treat provider scores as evidence, not universal launch thresholds. Run this phase in parallel with phases 6-12 after activation.
6. Strategy: use `cold-email-strategy`; require `strategy.md`.
7. Apify sourcing: use `apify-lead-sourcing`; for hybrid campaigns honor configured primary/fill ordering and require per-run inputs, candidate caps, USD charge caps, and approval.
8. Qualification and employment: use `list-optimize` for inexpensive screening, multi-source deduplication, approved current-employment validation, current-company requalification, and candidate-email selection before final qualification or Convex writes.
9. Apify email pipeline: use `apify-lead-sourcing` for capped fallback work-email enrichment only when sourcing plus employment validation provide no suitable work email; then use `email-verification` to independently verify every selected current-company work email. Require a defensible estimated bounce rate below 3%.
10. Personalization: if selected, use `list-optimize` phases 6-7 on canonical-safe survivors.
11. Copy: use `cold-email-copywriting`; require `copy/sequence.md`.
12. Variants: use `cold-email-ab-testing`; require `ab-testing/variants.md` and `ab-testing/ab-schema.json`.
13. Deployment: use `cold-email-campaign-deploy`; require all gates and explicit approval; create paused only.
14. Finalize: set `quickstart_complete` true and explain manual review, test sending, activation, monitoring, and re-verification after 30 days.

On resume, choose the first runnable incomplete phase, not merely the first pending phase. Warmup may remain in progress while strategy, sourcing, and content work continue. Skip a phase only when both its state and required artifact or Convex record are valid.

Keep proof-heavy copy blocked when the strategy identifies pending credentials, attribution, case studies, metrics, pricing, or guarantees. A strategy may still be approved with an honest limited-proof posture.
