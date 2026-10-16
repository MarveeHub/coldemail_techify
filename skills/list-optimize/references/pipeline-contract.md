# Pipeline contract

Store selection and phase state beneath `list_optimize` in campaign metadata and mirror confirmed lifecycle events through Convex. Required candidate/lead fields are `qualificationStatus`, `qualificationReason`, `normalizedCompanyName`, `researchSummary`, and `personalizationLine`.

Qualification statuses are:

- `qualified`: all campaign-required dimensions are satisfied
- `qualified_cui_unknown`: strong fit and evidenced defense exposure, but CUI remains unknown
- `insufficient_evidence`: a required evidence dimension is unresolved
- `disqualified`: the candidate does not meet the ICP
- `do_not_contact`: suppression, safety, or policy exclusion

For CMMC Level 2 campaigns, keep CUI status as `confirmed`, `strong_indicator`, `unknown`, or `confirmed_no`. Require evidence for meaningful defense exposure. Route each CUI state according to the campaign's authoritative configuration and never convert unresolved CUI into confirmed evidence.

Qualification consumes Apify candidates and must preserve `sourceKey`, `sourceId`, run ID, dataset ID, and artifact provenance. Personalization consumes only canonical leads classified safe by independent verification.

For campaigns with a current-employment gate, run an inexpensive screen before the capped profile-validation manifest. Track employment as `pending`, `confirmed`, `mismatch`, `unresolved`, or `error`, plus review as `not_required`, `required`, `approved`, or `rejected`. Only confirmed employment—or a mismatch whose current company has been reviewed and independently requalified—can reach email enrichment or verification. Preserve original and refreshed company/title values.

Build the work-email candidate pool only after current-company validation. Retain Actor/source provenance for each address. Reject personal/free and old-company addresses. Harvest is not an email source. Exact matches combine provenance; distinct current-domain addresses require review. When no suitable current-company address exists, route to the separate Apify `needs_email_enrichment` flow. Every selected address still requires canonical independent `safe` verification.

Personalization basis is `category`, `prospect_specific`, or `combined`. Category observations identify the applicable ICP segment, use a stable `strategy:<segment>` provenance key, and must not claim individual research or require a prospect-specific URL. Prospect-specific and combined observations retain a public source URL and numeric Unix-millisecond timestamp. Store basis, provenance key, summary, and accepted line separately through `personalization.applyBatch`.

The Instantly copy must include a fallback for personalization. A missing or rejected line must never produce a blank or malformed first sentence. External model/provider calls are optional. A no-call dry run may validate inputs, count eligible records, and estimate cost, but must not mark enrichment complete.
