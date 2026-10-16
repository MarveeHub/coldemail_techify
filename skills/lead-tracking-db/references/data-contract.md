# Convex data contract

Repository-root `/convex` is the only runtime source. Keep the V1 tables for campaigns, the simple pipeline lock/status, provider runs, candidates, leads, provenance, verifications, events, infrastructure, messages, replies, daily and campaign statistics, and lightweight funnel results. Skill assets must not contain a second deployable copy.

Campaign identity is `(environment, slug)`. Apify candidates are idempotent on campaign plus `sourceKey`; canonical leads are idempotent on campaign plus normalized work email. Preserve source evidence, explicit unknowns, field provenance, numeric Unix-millisecond timestamps, and one canonical-lead mapping per candidate. Store secrets nowhere.

Effective data deployability requires eligible qualification, confirmed current employment, no pending current-company requalification, no suppression, a selected non-personal work email on an evidenced approved company domain, and unexpired canonical `safe` verification. Data deployability never authorizes sending.

An invalid canonical email may receive one fallback-enrichment recovery. Claim it atomically against one deterministic fallback `providerRun` request ID. Keep the invalid address and verification history. A known-invalid, personal/free, non-approved-domain, or otherwise unusable replacement exhausts the slot and routes to review. Only a different address that later receives `safe` verification may replace the canonical email.

Suppression is append-only and auditable. Any unsubscribe, manual, legal, or policy entry blocks contact. Verification and re-import never clear suppression.

Provider requests use `providerRuns.prepare` with an environment-scoped request ID, request SHA-256, reviewed provider/build identity, and hard record and micro-USD caps. Mark the run attempted immediately before provider contact. Record actual observed count and cost truthfully. A cap breach or uncertain outcome becomes `needs_review`; an attempted, failed, or review-required request is never automatically retried. Deterministic prepare may return the existing run so the caller can recover or stop based on its state.

Keep all domain functions internal. The only public V1 boundary is the service-token-authenticated simple pipeline start/finish/fail/status API. It contains no provider call, purchase, activation, or sending function.

Internal function families:

- `health.check`
- `campaigns.upsert`
- `pipelineRuns` through the narrow `pipeline` boundary
- `providerRuns.prepare`, `markAttempted`, `complete`, `fail`, `markNeedsReview`, and `byRequest`
- infrastructure domain/mailbox upserts
- candidate import, qualification, employment/domain validation, suppression, and one-time invalid-email recovery
- verification and personalization ingestion
- constrained events, messages, replies, daily metrics, and bounded reports
- lightweight funnel recording and summary

Cap batch mutations at 500 records. Reject empty normalized emails, cross-campaign/environment references, conflicting identities, and unbounded readiness scans. Provider identifiers are secondary collision checks; deterministic campaign request identity is primary. Store no message bodies, credentials, or raw provider payloads in audit events.
