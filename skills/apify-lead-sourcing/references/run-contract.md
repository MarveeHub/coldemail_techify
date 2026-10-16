# Apify run contract

## Filter-only input contract for new campaigns

Read the confirmed offer, ICP, strategy and exclusions. Prepare a reviewed `sourcing-criteria.json` using only the pinned Actor's accepted fields and values. Explain the mapping from each company/person filter to the ICP, plus any expected false positives and evidence gaps. Do not require a researched company list. A version 2 envelope must omit `company_shortlist` and contain `source_criteria_sha256`, the SHA-256 of the canonical, validated criteria object. Approval covers that digest; changing the criteria requires a new envelope and approval. New verification plans use Million Verifier's reviewed build and a provider per-run hard charge cap of at least `$0.50`; the actual expected five-address usage is much smaller. `fetch_count` comes only from the approved candidate allowance. A filter-only search without a `partitions` plan runs only once. With a reviewed plan, each disjoint slice runs once as its own durably named batch; see the skill's slice rules.

## Legacy company-first input contract

Existing version 1 searches retain their reviewed company list and approval meaning. Do not use this as the default for a new campaign. A legacy list has this shape:

```json
{
  "company_shortlist": {
    "research_method": "The niche-specific company source and how it was cross-checked",
    "companies": [
      {
        "company_name": "Example Company",
        "company_domain": "example.com",
        "fit_summary": "Why the available company evidence matches the approved ICP",
        "evidence": [
          {
            "source_name": "Named company-proof source",
            "source_url": "https://example.com/company-record",
            "observed_at": "2026-09-22T10:00:00.000Z"
          }
        ]
      }
    ]
  }
}
```

The legacy list contains 1-200 unique canonical company domains. Every company needs at least one named HTTP or HTTPS source, an observation timestamp, and a concise fit explanation. The coding assistant may compare and summarize sources, but its own statement is not evidence. Do not store `company_domain` in `sourcing-criteria.json`; the version 1 runtime derives that provider filter from the approved shortlist.

Approved input:

```json
{
  "environment": "staging",
  "campaign_slug": "example-campaign",
  "actor_id": "owner~actor-name",
  "task_id": null,
  "build_or_version": "stable-version",
  "actor_input": {},
  "candidate_cap": 500,
  "max_total_charge_usd": 10,
  "request_id": "example-campaign-sourcing-v1"
}
```

Successful result:

```json
{
  "status": "complete",
  "provider": "apify",
  "actor_id": "owner~actor-name",
  "task_id": null,
  "run_id": "<RUN_ID>",
  "dataset_id": "<DATASET_ID>",
  "input_sha256": "<SHA256>",
  "candidate_count": 487,
  "actual_cost_usd": 4.25,
  "raw_file": "scripts/campaigns/<slug>/leads/apify-<actor-label>-raw.jsonl",
  "normalized_file": "scripts/campaigns/<slug>/leads/apify-<actor-label>-candidates.csv"
}
```

Treat failed, aborted, timed-out, and malformed runs as incomplete. Record terminal status and a non-secret error code through Convex. Do not retry a paid run without a new approval unless the approved request explicitly included bounded retries.

Each Actor stage requires its own run contract, candidate cap, charge cap, and request ID within the approved campaign-wide envelope. A new Actor, build, search scope, or ceiling needs fresh user approval; a scheduled request inside the approved envelope does not need a new user decision. Company-domain history must not merge distinct people unless the campaign explicitly configures a one-contact-per-company policy. A Harvest validation run requires a locally reviewed candidate manifest and its own call/cost cap. Never use one Actor's stage allowance for another Actor.

Environment is part of the deterministic provider request identity. Never reuse a staging request or result in production. An approved company-domain set must come from explicit approved-domain evidence or the canonical validated current-company domain; a raw sourced `company_domain` is not approval evidence.
