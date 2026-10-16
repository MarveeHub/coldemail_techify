---
name: list-optimize
description: Qualify Apify candidates against a campaign ICP, normalize company names, research independently verified safe survivors, and produce sourced personalization with resumable Convex state. Use between Apify sourcing/email verification and Instantly copywriting.
---

# List Optimize

Read `references/pipeline-contract.md`. Require `strategy.md`, an Apify candidate artifact, and a healthy Convex deployment. Offer `both`, `qualification only`, `personalization only`, or `skip`; persist the selection in campaign metadata so resume does not reprompt.

## Phases

1. Apply inexpensive qualification and person deduplication before any paid profile validation. Reject reliably proven failures of the campaign's configured checks (company country, company fit, size, revenue, title, suppression, duplicates, and any specialist evidence the campaign requires) without spending validation calls. Missing, vague, conflicting, or incomplete source-title evidence may continue provisionally to current-role validation. A shared company domain does not merge distinct people unless the campaign explicitly defines such a policy.
2. Where campaign policy requires it, validate current employment before final qualification. Keep employment and review states separate from qualification. A company mismatch requires full requalification of the current company; unresolved employment cannot proceed. Preserve sourced and validated company/title values and all provenance.
3. Select only a non-personal current-company candidate work email. Harvest is not an email source. Conflicts require review; no suitable work email routes to the separate Apify `needs_email_enrichment` flow only after employment and current-company requalification pass.
4. Finalize qualification against explicit ICP, evidence, uncertainty, and exclusion rules. Keep a reason and use `qualified`, `qualified_cui_unknown`, `insufficient_evidence`, `disqualified`, or `do_not_contact`. A `do_not_contact` decision requires retained suppression reason/source provenance; use `leads.applyQualification` or the append-only `leads.applySuppression` operation. Never clear suppression through verification.
5. Normalize company names without losing original or multi-Actor provenance.
6. After independent verification, research only canonical-safe approved survivors. Obtain explicit approval before paid model or research calls.
7. Write one relevant personalization line with basis `category`, `prospect_specific`, or `combined`. Category observations must identify the segment they truthfully describe. Prospect-specific and combined observations require a source URL and timestamp. Reject false research implications, fabricated familiarity or compliments, sensitive claims, invented facts, and inferred personal traits; persist accepted lines through `personalization.applyBatch`.

Before phases 6-7, validate that the Instantly sequence supports a personalization value plus fallback. Use `scripts/validate-campaign-vars.sh`. Never write Convex changes until validation passes. Batch external calls with a hard cap and show estimated cost before requesting approval. Never print API keys.
