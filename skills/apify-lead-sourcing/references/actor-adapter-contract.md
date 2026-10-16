# Apify Actor adapter contract

Keep two layers separate:

1. A campaign-owned canonical sourcing request describing geography, company profile, sectors, contact roles, evidence needs, and uncertainty policy.
2. An Actor-specific adapter containing only input and output field names verified against that Actor's current schema or a retained sample.

The campaign configuration names the one reviewed Actor for each stage. It remains non-runnable while any exact input field, output path, stable build/version, candidate cap, charge cap, or campaign-wide sourcing approval is unresolved. Never guess those values. Changing the search changes configuration, not the canonical ICP or downstream qualification gates, but still requires a fresh approval if the approved search program changes.

Actor filters are candidate-generation hints. Every record remains candidate-only until the qualification layer independently evaluates the campaign's applicable rules, for example:

- campaign-approved company location
- employee count and revenue evidence where available
- relevant company sector or activity
- acceptable named decision-maker title
- retained DoD or federal-defense exposure evidence, only when the campaign requires it
- CUI status as `confirmed`, `strong_indicator`, `unknown`, or `confirmed_no`, only when required
- campaign/source/company/contact duplicates

When CUI or defense exposure matters to the campaign, its authoritative configuration determines how `unknown` is routed; it must never be silently converted to confirmed. Missing defense-exposure evidence is insufficient evidence, not proof of exposure. Apify-supplied email addresses are never considered finally verified. Missing-email enrichment and independent verification use separate reviewed Actor adapters and deterministic provider requests. Existing suppression, verification, and deployment gates always apply.

For multi-source campaigns, retain one immutable source row and source key per Actor result. Merge only strong identities, keep conflict flags, and preserve all provenance even when several source candidates later resolve to one canonical lead. Do not use source priority as truth: it controls run order and deterministic display-field preference only.

If Harvest is the reviewed employment validator, run it only on inexpensive-screen survivors. Current-position company LinkedIn identity or domain can confirm a sourced employer; name-only, multiple-current-position, ended-position, or conflicting results require review. A different employer requires requalification of the current company. Employment validation uses profile-details/no-email mode. A separate, explicitly capped Harvest email-search request is allowed only for confirmed people still missing a work email; it must recheck identity and current employment before selecting an address.

The canonical output contract belongs to the sourcing skill. The Actor adapter maps raw paths into that contract and retains unmapped or ambiguous values only in the unchanged raw export. Do not silently infer normalized employee or revenue values from ambiguous text.

Fallback email enrichment must validate returned person identity and domain against the request, enforce the configured documented confidence threshold, and reject malformed existing provenance without overwriting it. `best_guess` is never selectable. A request already attempted, failed, complete, or review-required must be recovered from its stored provider-run identity or stopped for review; never submit it again blindly.

Ordinary fallback enrichment continues to exclude rows with an existing work email. The sole exception is invalid-email recovery whose durable lead state says recovery is required for the current canonical invalid email, the one slot is claimed, and the manifest identifies the same stored request and provider run. Pass all known-invalid addresses as provider exclusions. A returned known-invalid address is retained in provenance but rejected, exhausts recovery, and routes to review. Recovery continues the same deterministic request across restarts. A prepared request may resume; any evidence of provider contact blocks another attempt and requires review.

Invalid-email recovery must explicitly reject common personal/free providers with `personal_or_free_email`, while continuing to use the approved current-company domain set as the authoritative broad gate for every other domain. Any unusable result from the claimed one-time search preserves provenance, selects no email, routes to manual review, and durably exhausts the recovery slot.
