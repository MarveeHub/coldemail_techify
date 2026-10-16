# Provider-neutral work-email verification contract

Input is a qualified Apify candidate artifact. Allow only `qualified` or `qualified_cui_unknown`, unsuppressed candidates. Deduplicate normalized work emails before estimating credits. Route missing or invalid work emails to `needs_email_enrichment` for the separate Apify sourcing/enrichment layer. Never read `personal_email_raw` as a work-email fallback.

Current configured Apify adapter:

- Operation: `email_verification`
- Actor: `account56/email-verifier` (Million Verifier)
- Reviewed public build: `0.0.25` / `65hd7pro94QewYDPa`
- Input: unique `emails` array only
- Apify requires a per-run charge cap of at least `$0.50`, even when the expected charge for a small sample is much less. The Actor requires one-time full-permission approval in Apify Console.
- The Actor remains blocked pending a capped real sample, cost reconciliation, human validation, credentials, caps, and explicit execution approval

Captured public output fields:

```json
{
  "email": "work@example.invalid",
  "quality": "good",
  "result": "ok",
  "resultcode": 1,
  "subresult": "ok",
  "free": false,
  "role": false,
  "didyoumean": "",
  "error": ""
}
```

Apply canonical classification in order:

1. `invalid` or `disposable` with its matching result code → `invalid`.
2. `catch_all` with its matching result code, or a role/free address → `risky`.
3. `unknown` or `error` with its matching result code → `unknown`.
4. `ok` with code 1, `good` quality, `ok` subresult, explicit false role/free flags, and no correction/error → `safe`.
5. Missing, contradictory, malformed, or unrecognized fields → `unknown` and stop for schema review.

Only `safe` is data-deployable; it does not authorize sending. Preserve raw status, bounded evidence flags, normalized work email, numeric verification timestamp, Actor/build/run provenance, qualification, and suppression.

Store the normalized address on every new verification record. Existing records without an email remain valid and unchanged. During one-time invalid-email recovery, a non-safe result is recorded against the attempted replacement while the invalid canonical email remains unchanged and routes to review. Only a different, canonical `safe` result may replace the invalid canonical email; an address already present in known-invalid history must never be promoted.

Before an approved run, create a local manifest containing unique eligible emails, excluded candidates, duplicates, deterministic request IDs, Actor/build, requested count, record cap, and maximum USD charge. Obtain approval immediately before the Actor run and reconcile its dataset and cost afterward.

Include environment in the manifest and deterministic request ID. Staging work is never reusable in production. Approved email domains must come from `approved_company_domains_json` or the canonical `validated_company_domain`, never an unvalidated raw company domain. A non-empty `didyoumean` forces `unknown`; never substitute a suggested address.

Same-email rows may share one verification result only when existing canonical identity evidence and conflict fields establish they are the same person. Unresolved identity, merge review, or person-name/person-identity conflict blocks reuse. Malformed provenance blocks execution without replacing audit history. A request already attempted, failed, complete, or review-required must be recovered from its stored provider-run identity or stopped for review; never submit it again blindly.

Never retry automatically. Convex `providerRuns` is the sole durable request ledger; uncertain work becomes `needs_review` until its Actor run, dataset, and cost are reconciled by the operator.

Keep raw responses and real verified artifacts local and out of Git. Re-verify before activation when verification is older than 30 days. A below-3% bounce gate remains pending unless a defensible provider-supported estimate is available.

After separate Convex write approval, associate the artifact with a completed same-campaign Apify provider run whose operation is `email_verification`, then ingest through `verifications.ingestBatch`. Verification must never modify ICP, qualification, defense evidence, CUI status, or suppression.
