# Convex runtime

Repository-root `/convex` is the only authoritative Convex source. The skills describe how to use it; they do not carry a second deployable copy.

## Simple V1 model

Convex stores the durable state for one linear cold-email pipeline:

`source → normalize/dedupe → qualify → validate employment → enrich → verify → personalize → paused Instantly sync → replies/results`

The runtime contains:

- campaigns and one simple `pipelineRuns` lock/status;
- bounded provider-run identity, caps, observed cost, and outcome state;
- candidates, canonical leads, provenance, approved domains, employment validation, verification, routing, and suppression;
- domains, mailboxes, messages, replies, daily metrics, and campaign statistics;
- lightweight funnel events, outcomes, and funnel statistics through Gap Scan, proposal, won/lost, and revenue.

The old generalized approvals/jobs/operations/leases/reservations/reconciliation/artifact framework is not part of V1. There is no second workflow database and no multi-worker runner.

## Boundaries and safety

Domain functions are internal. `pipeline.ts` is the deliberately narrow, token-authenticated public boundary for starting, finishing, failing, and reading a simple pipeline run. It contains no Apify or Instantly client, sending, purchasing, or campaign-activation function.

Campaign identity is `(environment, slug)`. Provider requests use a deterministic environment-scoped request ID plus request SHA-256. `providerRuns.prepare` enforces record and micro-USD caps before a provider attempt. The pipeline must mark a run attempted before provider contact, record actual observed usage truthfully, and route uncertain or over-cap outcomes to `needs_review`. It must never blindly repeat an attempted, failed, or uncertain paid request.

Only a current, safely verified work email on an approved current-company domain can be data-deployable. Data deployability never authorizes sending. Invalid-email recovery gets one durable request/provider-run identity; known-invalid addresses remain history and may not be selected again.

Personalization is provider-neutral. A configured model provider may be added later, but no model vendor is embedded in the core schema.

Provider credentials belong in ignored local environment files or deployment secrets. Never store them in tables, source files, campaign config, audit events, or logs. Keep raw provider responses outside Git and retain only required canonical data and references in Convex.

## Deployment safety

Use the target selected by the environment-specific deploy key and never combine a deployment-scoped `CONVEX_DEPLOY_KEY` with `--deployment`. Confirm the intended development deployment through a non-secret local setting or the provider dashboard. Never target production, initialize another deployment, or deploy without separate explicit approval.

Before any remote command, silently verify the deploy-key selector and environment. Use local tests/typechecking, a guarded development dry run, human review, explicit deployment approval, then read-only post-deployment validation. No remote command is authorized by this document.

The checked-in `_generated` directory is official output from the last approved Convex code generation. Do not hand-edit it; replace it only through a separately approved official codegen step.
