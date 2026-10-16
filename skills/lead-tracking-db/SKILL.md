---
name: lead-tracking-db
description: Initialize and manage the Convex lead-tracking data model for cold email campaigns, including candidates, verified leads, infrastructure, provider runs, events, and analytics. Use when provisioning Convex, importing campaign data, recording provider results, or reporting readiness.
---

# Convex Lead Tracking

Read `references/data-contract.md`. Use the repository-root `/convex` directory as the only runtime and deployment source. `assets/convex/` is a pointer only and must never contain a second deployable TypeScript copy. Do not create or use a SQL database or local database fallback.

Treat Convex provisioning, deployment, queries, mutations, imports, and environment changes as external actions requiring explicit approval. Verify the target deployment before every write. Prefer a development deployment until the user explicitly approves production.

Never accept secrets in chat or print tokens. Use authenticated Convex CLI access or a locally configured `CONVEX_DEPLOY_KEY`. Check only key presence. Store no provider credentials, mailbox passwords, or credential exports in Convex.

Use the internal indexed functions defined by the contract for campaign, simple pipeline-run, provider-run, candidate, lead, verification, personalization, message, reply, metric, funnel, and audit writes. Preserve environment boundaries, qualification and employment evidence, approved-domain provenance, numeric source timestamps, suppression provenance, and explicitly unknown states. Prepare a deterministic environment-scoped provider request before a paid call, enforce hard record and cost caps, mark it attempted before provider contact, and send uncertain outcomes to review without blind retry. Import bounded batches and verify counts after each mutation. Use Convex document IDs for relationships and normalized email only for canonical lead identity.

Before any schema change, show the development deployment and planned tables or functions, run the approved read-only comparison and non-deploying dry run, then obtain explicit deployment approval. Never use production or `convex dev`. Follow deployment with `health:check`; data writes require separate approval.
