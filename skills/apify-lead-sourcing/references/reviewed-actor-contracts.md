# Reviewed Apify Actor contracts

Reviewed against Apify's public Actor and immutable-build metadata on 2026-09-23; Harvest re-pinned and all prices re-reviewed on 2026-12-28. The machine-readable fingerprints are in `pipeline/src/reviewed-apify-contracts.json`. The complete CodeCrafter enum snapshot is in `pipeline/src/reviewed-code-crafter-enums.json`.

Run `npm run apify:contracts` before approving paid sourcing. It reads public metadata only. It does not use a client token, start an Actor, or spend money. It checks every Actor in this file. Any change to the pinned build, its input or output schema, the permission level, or the price stops paid runs until the agent reviews it. So does a pinned build that no longer exists. Run `npm run apify:contracts -- --print` to see the current contract, adapt the code if needed, explain the change to the client, and save it with `npm run apify:contracts -- --accept`. A price change needs the client's agreement and a new search approval. A newer build from the Actor's author is only a note: runs always use the pinned build, so it changes nothing until the agent moves the pin. It also lists any Actor a campaign names that is not reviewed here; the pipeline will not run those. It never updates a pin automatically.

## CodeCrafter Leads Finder

- Actor: `code_crafter/leads-finder`
- Pinned and reviewed build: `0.0.56` / `0FRSVh6S4FR2DmRcR`
- Permission: full permissions. The client must approve this once in Apify Console. Apify does not allow API, CLI, or agent approval.
- Pricing: minimum `maxTotalChargeUsd` is `$0.50`; start event `$0.02`; lead event is `$0.002` on Free and Bronze, `$0.0018` on Silver, and `$0.0015` on Gold and above.
- Runtime input: every field is explicit. `fetch_count` always comes from the approved bound. Enum-backed values are accepted only when present in the reviewed pinned schema.
- Declared output: person identity/contact fields and company firmographics listed by the pinned build's dataset view. Missing employee size routes to review. A size bucket that overlaps the approved approximate target passes that gate. Missing revenue is neutral; known revenue wholly outside the approved range can fail.
- API versus Console: both use the same Actor input JSON. API execution additionally supplies the immutable reviewed build and provider-enforced charge cap.

## Harvest LinkedIn Profile Scraper

- Actor: `harvestapi/linkedin-profile-scraper`
- Pinned and reviewed build: `0.0.148` / `mnQFNrR3EhRO4CR0T` (moved from `0.0.135`, which Apify deleted; input and output schemas are identical)
- Permission: limited permissions.
- Pricing: in `Profile details no email ($4 per 1k)` mode, the price per profile depends on the Apify plan since 2026-10-27: `$0.004` on Free and Bronze, `$0.0036` on Silver, `$0.0032` on Gold. Since 2026-12 the Actor no longer lists separate Platinum or Diamond prices. Cost limits use `$0.004`, the highest. Each run reports one flat price for the account's plan, which the bill check reads. In `Profile details + email search ($10 per 1k)` mode it is `$0.01` per profile in `Profile details + email search ($10 per 1k)` mode. The email-search stage has its own approval and cost cap; the cheaper mode never silently changes to the expensive one.
- Runtime input: `urls` plus the exact `profileScraperMode` literal for the selected stage. Other accepted input methods are not used.
- Output policy: this build publishes no machine-readable dataset schema. The local processor fails closed around person identity, LinkedIn URL, current positions, company identity, and company websites. The email-search stage rechecks current employment, accepts only one valid, deliverable, non-free, non-catch-all address on the confirmed company domain, and routes ambiguity to review. The Actor's email verdict is never final verification.
- API versus Console: both accept the same input schema. The product sends a bounded URL list through the API and separately verifies the returned run identity.

## Million Verifier

- Actor: `account56/email-verifier`.
- Pinned and reviewed build: `0.0.25` / `65hd7pro94QewYDPa`.
- Permission: full permissions; the client must approve this once in Apify Console. The agent cannot grant it through the API.
- Pricing: `$0.001` per decisive result (`ok`, `disposable`, or `invalid`) plus a `$0.0001` start event. Catch-all, unknown, and error rows are not primary billable events. The Actor's live metadata requires `maxTotalChargeUsd >= $0.50`, even for a five-address sample whose expected charge is much smaller.
- Runtime input: `{ emails }` with unique work-email addresses.
- Declared output: `email`, `quality`, `result`, `resultcode`, `subresult`, `free`, `role`, `didyoumean`, and `error`. Only a matching `ok`/1, `good`/`ok` result with explicit false role/free flags and no correction or error is locally classified safe. No email is promoted from a score alone.
- The published output declaration is not a live sample. A separately approved, capped sample must confirm actual output and billing before this adapter is used for a campaign.

## Human and agent responsibilities

- The agent reviews drift, adapts the code if needed, and updates the snapshots with `--accept` and this file.
- The coding agent runs the read-only audit before paid runs. A newer-build note is not drift.
- The client approves CodeCrafter's and Million Verifier's full permissions in Apify Console and separately approves each paid proof or sourcing envelope.
- No contract review authorizes lead upload, campaign activation, or email sending.

Official references:

- <https://docs.apify.com/actors/running/permissions>
- <https://docs.apify.com/api/v2/act-get>
- <https://apify.com/code_crafter/leads-finder>
- <https://apify.com/harvestapi/linkedin-profile-scraper>
- <https://apify.com/account56/email-verifier>
