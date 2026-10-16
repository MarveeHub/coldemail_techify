# Campaign state contract

Store secret-free resume state at `scripts/campaigns/<campaign-name>/.metadata.json`.

```json
{
  "schema_version": 4,
  "campaign_name": "example-campaign",
  "stack": {
    "sequencer": "instantly",
    "mailboxes": "inbox-insiders",
    "sourcing": "apify",
    "enrichment_verification": "apify",
    "database": "convex"
  },
  "created_at": "2026-01-01T00:00:00Z",
  "orchestrator": "cold-email-quickstart",
  "confirmed_decisions": {
    "external_identity": {
      "brand": "Example Brand",
      "sender": "Example Sender",
      "voice": "first_person_singular",
      "internal_only_prohibited_external_identity": null
    }
  },
  "credential_status": {
    "convex": "pending",
    "instantly": "pending",
    "inbox_insiders": "pending",
    "apify": "pending",
    "personalization_provider": "pending"
  },
  "phases": {
    "preflight": {"status": "pending"},
    "convex": {"status": "pending"},
    "instantly_access": {"status": "pending"},
    "inboxes": {"status": "pending"},
    "warmup": {"status": "pending"},
    "strategy": {"status": "pending"},
    "apify_sourcing": {"status": "pending"},
    "qualification": {"status": "pending"},
    "apify_email_enrichment": {"status": "pending"},
    "apify_email_verification": {"status": "pending"},
    "personalization": {"status": "pending"},
    "copywriting": {"status": "pending"},
    "ab_testing": {"status": "pending"},
    "deployment": {"status": "pending"},
    "quickstart_complete": false
  },
  "external_ids": {
    "convex_campaign_id": null,
    "inbox_insiders_order_id": null,
    "apify_run_id": null,
    "apify_dataset_id": null,
    "apify_email_enrichment_run_id": null,
    "apify_email_enrichment_dataset_id": null,
    "apify_email_verification_run_id": null,
    "apify_email_verification_dataset_id": null,
    "instantly_campaign_id": null
  }
}
```

Allowed phase status values are `pending`, `in_progress`, and `complete`. Preserve unknown fields when updating. Never store keys, tokens, mailbox passwords, or raw credential exports. Write to `<metadata-path>.tmp`, validate the JSON, then rename it over the original.

Credential status values are `pending`, `available_unvalidated`, and `validated`. Availability is user-reported; validation is an authenticated external action requiring explicit approval. Keep source-derived claims as structured inputs with `confirmed` or `pending` status, and preserve claim-level restrictions when an overall category such as objections or proof is confirmed.

When resuming an older schema, map legacy verification phases to `apify_email_verification`, remove provider-specific legacy credential requirements, and preserve historical state until the migration has been validated. Do not infer that a former live-provider validation applies to the newly configured Actors.
