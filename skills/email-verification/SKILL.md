---
name: email-verification
description: Independently verify qualified work-email addresses through a reviewed Apify Actor, producing a safe lead artifact, provider-neutral Convex updates, and a conservative bounce gate. Use after sourcing, employment validation, and qualification or whenever verification is older than 30 days.
---

# Independent Work-Email Verification

Read `references/verification-contract.md`. Require qualified Apify candidates and validate suppression and deduplication locally before any provider call.

Missing-email enrichment belongs to the Apify sourcing/enrichment layer and is outside this skill. Route candidates without a work email to `needs_email_enrichment`; never substitute `personal_email_raw`.

Prepare a local manifest for every unique selected work email, including emails supplied by primary, employment-validation, or fallback Actors. Show the Actor/build, unique count, record cap, monetary cap, deterministic request IDs, and output policy. Obtain explicit approval immediately before any Actor run. This repository's local adapter prepares and normalizes artifacts only; it does not run the Actor.

Preserve qualification, suppression, defense-exposure evidence, CUI uncertainty, intent signals, candidate-email provenance, and Apify run/build provenance unchanged. Verification classifications describe email deployability only.

Never expose credentials or retry paid work blindly. Record deterministic environment-scoped provider request IDs before execution. Treat timeouts, connection loss, incomplete datasets, and uncertain run/cost state as billing-ambiguous; preserve the stored request/run identity and stop for review before any retry.

Classify results as `safe`, `risky`, `invalid`, or `unknown` using the contract precedence. Only `safe` may continue; catch-all, role-account, risky, unknown, disposable, invalid, malformed, and contradictory results are non-deployable. Do not claim a bounce estimate below 3% without a defensible provider-supported basis.

Write the verified artifact and counts, then—only after separate approval—use `lead-tracking-db` to upsert canonical leads, provenance, verification rows, and provider-run completion. Never mark live verification complete until capped empirical validation, provider writes, and counts are confirmed.
