# Railway background lead sourcing

Railway runs one bounded lead-sourcing iteration on a schedule. It is a scheduled task, not a web server, queue, or workflow engine: the container starts, does one safe piece of work, prints one line, and exits. Railway starts it again at the next scheduled time.

## Setup-time connection

Part 3 connects the coding agent to the client's existing empty Railway project. It does not deploy anything.

Before the CLI connection, the client sets up billing in **Workspace Settings → Billing**. A new Railway account receives one $5 trial credit that expires after 30 days. The Hobby plan has a $5 monthly minimum, includes the first $5 of monthly usage, and charges additional usage above that amount. The client clicks **Unlock Hobby plan**, enters their own card details, and clicks **Subscribe to Hobby Plan** only after the guide states that Railway will charge $5 immediately and renew the subscription monthly. Billing is a separate paid decision. It does not approve a deployment, provider spend, lead sourcing, or email sending.

1. Confirm the official Railway CLI is available. Install it only when it is missing.
2. Start Railway's browser authorization. The client reviews the access scope and clicks **Authorize**. If the authorization page expires or reports a refused connection, start a fresh login; never reuse an old activation code.
3. List the projects visible to the authenticated account. Link the empty project the client created and its `production` environment.
4. Verify the linked project and environment with a read-only status check.
5. Stop. Do not create a service, initialize or apply infrastructure, deploy, or add Railway variables during Part 3. Those actions belong to the reviewed deployment plan in Part 4.

Convex is the source of truth between firings. Nothing about a campaign's progress lives in the container, so a container that is killed mid-run loses no work and, more importantly, cannot pay for the same work twice.

## What the scheduled job does

One firing runs the same bounded lead search the campaign build runs interactively. It:

1. reads the campaign named by `TECHIFY_CAMPAIGN_SLUG` and its approved search limits;
2. refuses immediately unless the client's lead search is approved, the campaign permits calls to outside services, and the campaign is in its paused, non-sending state;
3. asks Convex which batch still has work in it, and returns to an unfinished one before opening a new one;
4. searches for leads, then checks the people it found, finds work emails where they are missing, and verifies those emails — each step sized by whatever is left of the approved budget, lead count and call count;
5. saves the verified leads;
6. if the client separately approved paused-campaign lead upload and `PIPELINE_UPLOAD_ENABLED=true`, uploads one bounded slice of eligible leads to the approved paused Instantly campaign;
7. exits.

Sourcing and approved paused-campaign lead upload are the job. The scheduled process cannot activate a campaign or send email. Search approval does not approve upload; the separate upload approval binds the exact paused campaign, source envelope, and contact cap.

## What it will not do

- It will not upload without a separate exact upload approval, activate a campaign, or send any email.
- It will not spend beyond the client's approved total, whatever the schedule does.
- It will not start a second provider job when an unfinished one already exists.
- It will not retry a paid step because the schedule fired again. A step whose outcome is unknown is left for a person, never repeated.
- It will not purchase infrastructure, deploy anything, or change email copy.

## Service configuration

1. Create one Railway service from this repository. The IaC program derives the GitHub source from the clone's `origin` remote, so each client deploys their own private repository rather than the Techify template. Do not add a public domain.
2. The agent previews `.railway/railway.ts`, then applies it only after deployment approval. The IaC file creates the GitHub service with **Cron Schedule** `0 * * * *`, **Restart Policy** **Never**, one replica, and the repository `Dockerfile`. It leaves the start command empty, so the image's `CMD` runs the one-shot job. Railway's old Config as Code file (`railway.json`) is deprecated and is not used. Verify the applied settings in the dashboard after the first deploy.
3. After the campaign config exists and the client approves the deployment plan, the coding agent sets the runtime variables with `npm run railway:variables -- --campaign <slug> --service lead-sourcing`. The command reads the required values from the local credential file, sends each value to Railway CLI through standard input, uses `--skip-deploys`, and prints no value. It verifies variable names and presence only. Do not ask the client to copy variables into Railway manually.
4. Keep `PIPELINE_SCHEDULE_ENABLED=false` until the selected campaign and its safety gates have been reviewed. Keep `PIPELINE_UPLOAD_ENABLED=false` until the separate upload approval and paused Instantly campaign have been verified.

The variable command does not deploy or redeploy the service. After it succeeds, redeploy the existing GitHub-backed service once with separate approval, so all variables become available together. Do not run `railway config apply` again after adding variables: the IaC file does not own them, and a new plan proposes deleting them. Review any later IaC plan for destructive changes before applying it. Saving credentials grants technical capability only; it does not approve provider calls, spending, lead upload, activation, or sending.

Required runtime variables:

- `TECHIFY_CAMPAIGN_SLUG`: the generated campaign folder slug. This is the only thing that selects a client; no campaign is hard-coded into the image, and a firing with a missing or unsafe slug refuses rather than guessing.
- `PIPELINE_SCHEDULE_ENABLED`: `false` by default; set to `true` only when scheduled execution itself is deliberately enabled.
- `PIPELINE_UPLOAD_ENABLED`: `false` by default; set to `true` only after the separate upload approval is saved and the paused Instantly campaign is prepared and reconciled.
- `PIPELINE_ENVIRONMENT`: `production` for a real client campaign, matching both the campaign config and their production Convex deployment. Internal QA uses `development`. A mismatch between any of the three stops the firing before anything is contacted.
- `CONVEX_URL`: the campaign's Convex deployment URL. Guided setup writes this into the client's local environment file along with the matching deploy key and service token; copy those values across rather than typing a deployment name here. It is the client's own **production** deployment, which is the one built to serve live traffic.
- `PIPELINE_SERVICE_TOKEN`: the matching pipeline service token configured in Convex.
- `CONVEX_DEPLOY_KEY`: the deploy key guided setup issued for that same deployment. It is read for its **scope**, not to deploy anything: the key's prefix states whether it belongs to a production or a development deployment, and that is compared against the campaign's own environment before any sourcing begins. A firing without it refuses with `convex_deploy_key_unreadable`, because a campaign whose database cannot be identified is exactly the case where a run would quietly write a client's leads into the wrong place. It is a credential and belongs in the dashboard, never in the repository.
- `APIFY_API_TOKEN`: required only once the campaign's lead search is approved and due to run. It is read after every safety gate has passed, so an unapproved campaign never touches it.
- `INSTANTLY_API_KEY`: conditional. Add only after the separate paused-lead-upload approval and only when `PIPELINE_UPLOAD_ENABLED=true` will be used. The agent transfers it with `--include-instantly`; the default variable setup omits it.

`INSTANTLY_API_KEY` is not transferred by default. After separate upload approval, the agent may add it with `npm run railway:variables -- --campaign <slug> --service lead-sourcing --include-instantly`; this sends the key via standard input without printing it or enabling uploads. Use an Instantly key limited to the needed campaign-read and lead-read/create scopes when available. `INBOX_INSIDERS_API_KEY` is never needed by this scheduled service.

Provider credentials are added as Railway environment variables only when that provider is configured and separately approved. Add only the variables required by the selected provider contract. Do not upload the local `.env` file.

## How the campaign is selected

`TECHIFY_CAMPAIGN_SLUG` names the campaign directory. The scheduled runtime accepts only a lowercase slug and refuses anything else before any campaign state is loaded. Everything else — the search limits, the money ceiling, the lead ceiling, the approved providers and the sending safety state — comes from that campaign's own approved files and from Convex, never from the deployment.

To run sourcing for a different campaign, change the variable. To stop sourcing entirely, set `PIPELINE_SCHEDULE_ENABLED=false`.

## How Convex persistence works

Convex holds the approved search limits, everything spent against them, each provider job and its outcome, each batch and how far it got, and the leads themselves.

Two records make repeated firings safe:

- **The provider request.** Each provider job has a deterministic identity derived from the campaign, the batch, the stage and the exact input. A job is recorded as attempted *before* it is started, and no later firing will start a job for a request that is already attempted. A container killed mid-job therefore cannot cause a second charge: the next firing finds the recorded job and collects its result.
- **The batch.** Each batch has a deterministic name containing no timestamp, so a duplicate firing lands on the same batch and continues it. A firing returns to a batch that is still in progress before it opens a new one, and steps over batches that already finished.

If a job's outcome genuinely cannot be established — for example the process died between starting a job and recording its identity — it is marked for review and left alone. It is never retried automatically.

## How often it should run

The schedule is hourly, `0 * * * *` UTC, entered as the service's **Cron Schedule** in the dashboard.

Do not schedule it more often than the campaign's own lock timeout. While a firing is working, it holds a lock on the campaign so two containers cannot source at once. A firing that finds the lock held does nothing and exits successfully, which is normal and not an error — but a schedule tighter than the lock timeout would spend most of its firings doing exactly that. Hourly is comfortably above the lock timeout and also paces spending against the approved budget.

Sourcing finishes on its own. The lead finder has no pagination, so repeating a query only re-buys its first page. A campaign whose criteria carry a reviewed slice plan searches one new slice per firing — for example, owners in one state, then the next state — and re-searches a slice that came back full by its refine axis. Each slice is named by what it searches, so neither a repeated firing nor a later envelope with a raised budget buys the same slice again. A fresh slice opens only when the remaining approved budget covers a whole batch; after that the firing reports `stopped` with `sourcing_envelope_exhausted`. When every slice has been searched it reports `sourcing_query_space_exhausted`. A campaign without a slice plan has one reviewed query and never reruns it. An approved upload keeps draining saved eligible leads after sourcing stops. Setting `PIPELINE_SCHEDULE_ENABLED=false` stops both sourcing and upload early.

Change the approved envelope only between batches. A batch still `in_progress` belongs to the envelope that opened it, and a new envelope refuses to reattach to it.

## Reading the result

Each firing prints one JSON line and sets an exit status.

Exit `0` is the normal lifecycle: `disabled`, `complete`, `in_progress` (an Actor is still running and the next firing will collect it), `stopped` (an approved limit was reached), or `overlapping` (another firing holds the campaign).

Exit `1` needs a person: `blocked` carries the internal reason a gate refused — an unapproved search, a campaign that is not set up, a missing variable, a provider failure — and `failed` means an unexpected fault. The line carries fixed internal codes and counts only. It never carries a credential, a file path, or lead data.

## Dashboard steps

The agent applies the service source and safe runtime settings from `.railway/railway.ts` only after explicit deployment approval. Check each item in the dashboard after the first deploy:

- Confirm the service is connected to this repository.
- Confirm **Cron Schedule** is `0 * * * *`.
- Confirm **Restart Policy** is **Never**. Railway's default is On Failure with up to ten retries, which would re-run a firing that exited `1`, and a `blocked` or `failed` firing is exactly the one a person should look at before anything runs again.
- Confirm there is one replica, so two containers never source the same campaign at once.
- Confirm the start command is empty, so the image's own command runs.
- Set the runtime variables above, including the credentials.
- Confirm no public domain is attached.

## The image

The image is built from the repository's `Dockerfile` on a Node base, with Python added.

Python is not optional. The sourcing run shells out to reviewed Python processors for normalization, qualification, current-employment validation, work-email enrichment and email verification, so the same rules apply in the container as on a laptop. Those scripts use only the Python standard library, so there is nothing to install beyond the interpreter. The build checks both runtimes and compiles the processors, so a missing one fails the build rather than a scheduled firing that has already spent money.

## Safety boundaries

Railway deployment or scheduling does not authorize provider calls, spending, purchases, lead upload, tracking, campaign activation, sending, or automatic paid retries. Billing being connected is not permission to spend. The scheduled runtime enforces the campaign configuration and the client's approved search envelope before any external action, and adds no permission of its own.

A source provider may require its own reviewed contract, permission approval, record cap, cost ceiling, and explicit spend approval. The reusable runtime does not require one specific source provider.

The scheduled process surfaces success or failure through its exit status and one structured log line, then terminates. There is no web server and no in-process scheduler.
