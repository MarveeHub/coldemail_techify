# Instantly deployment contract

The campaign brief must include source artifact paths, all Apify sourcing/enrichment/verification run and dataset IDs, Convex campaign ID, external brand and sender allowlist, prohibited-identity lint result, sender/mailbox pool, verified lead count and age, sequence and variant counts, intended sequence depth, schedule and rate limits, tracking settings, DNS/warmup evidence, gate results, and rollback/removal notes.

Reject a deployment when sender data, copy, proof, CTA, personalization, or merge-field fallbacks contain a prohibited external identity or an unapproved campaign claim. The deployed sequence must exactly match the campaign-configured active steps; never assume that Instantly supports step-level activation without validating current documentation.

Successful metadata shape:

```json
{
  "status": "complete",
  "provider": "instantly",
  "campaign_id": "<CAMPAIGN_ID>",
  "state": "paused",
  "deployed_at": "<ISO-8601>"
}
```

Any remote state other than paused is a hard failure requiring immediate reporting. Activation always remains a manual user action in the Instantly dashboard.
