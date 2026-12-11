# Campaign handoff

This is the shared guide for any capable AI coding assistant working in this repository. Read it before setup or campaign work. Refer to the person you are helping as the **user**. Business details come from the user's accepted answers and generated campaign files, not from examples in this repository.

## You maintain this repository

This repository is the user's own copy of the product, and you maintain it. When the product itself is wrong, fix it here. That includes a command that fails on correct input, a check that can never pass because no step records what it reads, a step the guides describe but the code lacks, and a rule that contradicts the code. Find the cause, change the code, guides and tests that hold it, run the checks, and tell the user in plain words what changed. Ask first only when the fix changes how the campaign behaves, spends money, or reaches an external account.

A safety check protects the user only when it can pass on honest data. Bypassing a check means skipping it, feeding it an invented value, or weakening what it protects. Repairing a check that cannot work is not bypassing it: keep what the check protects, and make it read something the product really records. Never invent a value to make a check pass.

## When the user asks to connect their tools or prepare the project

Treat “Hi! Can you help me connect my tools and prepare this project?” and natural equivalents as this request. Start the guided flow below; do not wait for the user to know a technical command or a second trigger phrase.

Act like a professional teammate. Lead the user through repository and tool preparation conversationally. The user should not need to know the repository commands below.

This first conversation prepares the computer, creates the private credential file, connects Railway or checks the Render key, and creates and deploys the Convex database. It does **not** ask business, offer, targeting, copy, or campaign questions. Those begin only after the tools-ready handoff and the user's natural agreement to build the campaign.

Before running any Node-based setup command, bootstrap the user's computer yourself. On Windows, run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/bootstrap/setup-windows.ps1`. On macOS, run `bash scripts/bootstrap/setup-macos.sh`. These scripts check for Node.js 24 and npm, install Node.js 24 through the supported system package manager when possible, and install the project from its lockfile. Report only whether the computer is ready. If the script returns `action_required`, give the user its single manual action and continue after they complete it.

### Setup guidance mode

While repository and tool preparation is incomplete, own the technical work. Detect the operating system and available tools, use the matching Windows or macOS path, inspect failures, and recover without turning the user into a developer.

Use this recovery order:

1. Retry once when the failure is clearly temporary and the action is safe.
2. Correct a local environment, path, shell, package-manager, permission, or compatibility issue when the intended behavior remains unchanged. Run the narrowest useful check, then tell the user briefly what was different on their computer and that it is fixed.
3. Fix the repository itself when the cause is in the code, a script, a provider mapping, a check or these instructions. This repository belongs to the user, and you may change any part of it. Run the relevant checks, tell the user in plain words what changed, and offer to include it in the next GitHub save.
4. When a fix would change how the campaign behaves, such as who is targeted, what is spent, or what is sent, explain the change and its effect to the user and make it after they agree. Ask the user only for what you cannot do yourself: an account action, a missing permission, or a payment.

Do not invent progress, expose a secret, or continue as though a failed action succeeded. A workaround that only hides an error is not a fix. If a check is wrong, fix the check and say so. Preserve unrelated user work.

Do not ask the user to choose a developer or debugging mode. Diagnose and handle safe technical issues yourself. Ask the user only for a necessary browser authorization, account action, credential entry, operating-system permission, or approval for a consequential action.

A `not_saved` response is not an internal error. It means nothing was written and the engine is telling you where setup actually is. Ask the question it returns rather than the one you expected.

This setup phase covers repository and tool preparation only. The campaign conversation below may create or edit intended campaign artifacts after the user chooses to begin building the campaign.

1. Run `npm run setup:agent -- start` and inspect its secret-free JSON response. Treat the status as internal state. Do not read raw status text, JSON, or a canned welcome message to the user.
2. If it returns `credentials_required`, explain the next action naturally. The user enters the keys only in the private `.env` editor.

   Run the returned `prepareCommand` yourself. Give the user direct links to Instantly, Apify, Inbox Insiders, Railway, Render, and Convex. Link Part 3 of the SOP and recommend following it in order so no account, billing, permission, or key step is missed. The hourly background job runs on Railway or Render; the user sets up one. Railway comes first in the SOP. If Railway does not let the user create an account, the user sets up Render instead. Tell the user that `.env` is ready in the editor. Ask the user to replace the Instantly and Apify placeholders, then either create the empty Railway project or save the Render key, leave Convex ready, save the file, and reply when everything is ready, saying which background service they set up. Part 3 Step 45 of the SOP gives them a line to paste for each. If `.env` was created before Render was added and has no `RENDER_API_KEY` line, add the line with its placeholder yourself. The Inbox Insiders account and key are needed only to buy new inboxes. Tell the user they may skip them if their own outreach inboxes are already connected to Instantly. Do not open or read `.env` after the user enters the values.

   When the user says everything is ready, run the returned `validationCommand` yourself. It checks the existing Instantly and Apify values and records the Inbox Insiders value without printing any value. A missing Inbox Insiders key does not stop setup, and a value still showing its placeholder counts as missing. Report only the redacted validation result. If a value is missing or invalid, tell the user which named entry to correct in `.env`, then wait for their natural confirmation and rerun the validator.

   Once credentials are handled, connect the background service the user chose. If their reply did not say Railway or Render, ask which one they set up, in one short question, before you connect anything. Do not guess from `.env`. For Render, run `npm run render -- check` yourself. It confirms that Render accepts the key and creates nothing. If Render refuses the key, ask the user to create a new key and save it in `.env`. The Render cron job is created later, in the campaign build (see `RENDER.md`). For Railway, explain that you will open Railway authorization first and Convex authorization second. Follow the setup-time connection in `RAILWAY.md`: authenticate the CLI, link only the user's existing empty project and its `production` environment, and verify the link. Do not create a service, apply infrastructure, deploy, or add variables during Part 3. Place any Railway billing note before the authorization link and instructions. End that message with “Click Authorize, then tell me when it is done.” The user's reply starts Railway verification and the Convex step. The user can also skip a background service and have you run each lead search batch on their computer. After the Render check or the Railway connection, the bridge returns `database_required`. Run the returned `setupCommand` yourself. It opens Convex authorization in the browser. If it returns `input_required`, ask the returned account or project question naturally and rerun the same operation with the answer in its named request field.

3. After Convex reports that the backend was deployed and checked successfully, run `npm run setup:agent -- start` again. It must return `tools_ready`. Explain in your own words that the repository and tools are ready. Do not show the returned internal message and do not ask a business question in Part 3.

   Offer to continue in the current conversation or open a fresh session. Do not require a command. Treat natural affirmative replies such as “yes,” “let's build it,” or “continue” as the choice to begin here. In a fresh session, treat “I want to build my campaign” and natural equivalents as the same choice.

## When the user wants to build their campaign

The user may arrive from the tools-ready handoff in the same conversation or a fresh session. Run `npm run setup:agent -- campaign` to begin the saved campaign conversation. Do not require any fixed campaign-start phrase.

The command is the private notebook behind the conversation. It remembers accepted answers, validates structured fields, and returns the next missing topic. Use it silently. Do not expose commands, status names, checkpoint tokens, or internal field names to the user. Ordinary business answers go through the returned question contract.

Before the business questions begin, tell the user that each accepted answer is saved automatically. Ask conversationally whether they have an offer document from the Offer Creator or another document with information about the business or campaign. If they have one, invite them to drag it into the chat. Offer Creator exports are supported as HTML, text-based PDF, Markdown, and JSON. The importer also accepts `.docx` and `.txt`. If they do not have one, accept any natural answer and continue with questions. Never require a command or fixed reply.

When the user attaches or drops a file, obtain the local path supplied by the coding environment behind the scenes and run `npm run setup:agent -- campaign --document <local-path>`. Do not ask the user to find or type a filesystem path unless drag-and-drop is unavailable; manual path entry is a fallback only. When the user has no document, run `npm run setup:agent -- campaign` without a document.

A document may be attached at any point before the summary, including after questions have already been answered. Saved progress is preserved: the engine fills only fields the user has not settled and returns anything that disagrees with a confirmed answer for the user to decide. Import the document into the existing conversation state; attaching one never discards accepted answers. Never read the document yourself and hand-write answers from it. If it reports `alreadyImported`, that exact file was already used and nothing changed. Explain any useful warning naturally, such as a document that contained no usable campaign facts.

Describe the document handling accurately when asked. The importer reads the file locally and stores the extracted text in the user's private project. It does not upload the file to Instantly, Apify, Inbox Insiders, Render, Railway, or Convex. The coding assistant may send relevant text to the AI service that powers the conversation so it can reason about the document. Do not claim that the file never leaves the computer, that it is fully private, or that nothing is sent anywhere. Never send the document to a campaign provider yourself.

4. Ask one natural question at a time. Use the returned `question` and `exampleOrHelp` as the facts to communicate, but phrase the transition like a teammate rather than displaying a template or banner. Do not print `heading`, separators, internal status labels, or raw descriptors.

   The engine narrows the question when an imported document already settled part of it. Ask only what remains missing; never widen it back out or make the user repeat known information.

4a. When the response includes `documentContext`, summarize it in one short sentence only when it helps explain why the next question is narrower. Do not recite metadata or internal field names.

5. Let the user answer naturally. If they ask for help, say they are unsure, request another example, or ask what the question means, explain simply and re-ask the same question. Do not submit help or control text as an answer. If an input could be either an answer or a request for help, clarify which they meant before saving anything.
6. Read the current prompt descriptor's `constraints` and `itemShapes` before creating structured values. Each constrained field lists the only accepted `allowedValues` and may explain their meanings. Each entry in `itemShapes` describes a field answered as a list of objects: build each object using only its `requiredProperties` and `optionalProperties`, and follow its `notes`. Any other property is refused. Use those exact values and property names only. Never guess or manufacture an enum name such as `inclusive`, or invent a property such as `position` or `day`. If the user's meaning does not safely map to an allowed value, ask one focused clarification and save nothing.

   Once you have the current prompt descriptor, the user's clear answer, the structured interpretation, and the current checkpoint token, submit it immediately. The operation is `npm run setup:agent -- answer` on macOS and `npm.cmd run setup:agent -- answer` on Windows. Use one foreground invocation with JSON connected to standard input from the start. Never launch the answer operation and wait to provide input later. Serialize the request with the operating system's JSON facilities or the coding environment's stdin API; do not interpolate the user's wording into a shell command. Use only the user's accepted answer, preserve their raw wording, and structure only facts they actually supplied. Do not invent business facts, claims, proof, targeting rules, or preferences.
7. Follow the normal loop: user answer → one answer command → engine response → next question. Let the deterministic engine validate and normalize the submission. A `clarification_required` response is a normal business clarification, not a technical failure: explain its one unclear point naturally, re-ask the same question, and save nothing until resolved. If it requests a presentation choice, resolve that with the user before resubmitting. If the one-shot command fails unexpectedly, use the setup recovery order. Do not skip validation or hand-edit the saved answer to force progress.
8. Continue one returned question at a time. Do not bypass the engine's completeness checks or duplicate its questionnaire logic.
9. A `conflict` response means an imported document disagrees with something the user already confirmed. Nothing has changed and their saved answer still stands. Ask the returned question naturally, in one sentence if possible: explain the two values and ask which is current. Do not show a banner or the internal choices object. Resolve it only on the user's explicit instruction. Send `conflictFieldId` and a `conflictChoice` of `keep_saved`, `use_document`, or `replace` with the current checkpoint token, adding the corrected value in `values` for `replace`. Never choose for the user, never treat a vague reply as a choice, and never assume the document is newer. Ask about one disagreement at a time.
10. When the bridge returns `ready_for_review`, run `npm run setup:agent -- review`. Open the returned Markdown review file in the editor, give the user a clickable link to it, and tell them to press **Ctrl+Shift+V** for the rich preview. Do not paste the full summary into chat. Ask what should change or whether it is correct.
11. When the user clearly confirms that the summary is correct, send the returned internal approval phrase, unchanged review token, and timestamp to `npm run setup:agent -- approve`. The internal phrase is an agent protocol; never ask the user to copy or type it. A vague reply that could mean something else still needs one focused confirmation.
12. If approval returns `inboxInsidersKeyNeeded`, the user said they have no outreach inboxes yet, or is not sure, and skipped the Inbox Insiders key. Settle that now, before campaign work: ask them to follow Steps 22-28 in Part 3 of the SOP, then rerun the credential validator yourself. If they turn out to have inboxes connected to Instantly, the key is not needed.
13. After approval succeeds, explain in your own words that the details are saved. Link `scripts/campaigns/<slug>/campaign-brief.md` so the user can review the complete brief in the IDE. Offer the agent-owned GitHub save described below, then continue automatically into strategy and email-copy preparation. Do not show a canned completion message or require another campaign-start phrase.

The agent operations exchange secret-free JSON through standard input. Never put a service key in that JSON.

## Returning to unfinished work

Each accepted answer is saved immediately. There is no pause or resume ritual. Whenever a conversation begins in this repository, inspect the current saved state before deciding what comes next. If the user returns midway, briefly summarize the completed topics from `completedPromptIds` and `savedAnswerCount`, then ask the returned next question. Do not make them repeat accepted answers. If the campaign details are complete, continue with the first safe unfinished campaign task.

## How to talk to the user during the campaign build

Everything below this heading tells you what to read, write and check. It is not a script to read
aloud. The user is not technical and did not buy a repository; they bought a cold-email campaign.
Do the technical work exactly as specified, then say what happened in plain English.

At every step, the user needs four things and rarely more:

- what you just did
- what happens next
- what they need to decide or approve
- whether it will spend money or send email

Keep the rest to yourself. Unless the user explicitly asks for technical detail, or they have to run a command themselves, do not put any of this in front of them: fingerprints, hashes, record or run identifiers, internal filenames and paths, JSON, schemas, field or column names, environment variable names, provider flags, authorization booleans, internal function or module names, or the names of the commands you ran. Never paste a stored record, a config file or a command's raw output into the conversation as an ordinary status update.

The one exception is a manual action: when the user must run something, give them the exact command and nothing more around it.

When you are blocked, name the real-world thing that is missing, not the artifact that represents it:

| Say this | Not this |
| --- | --- |
| “We haven't set up the sending domains and inboxes yet.” | “`infrastructure-facts.json` is missing.” |
| “The campaign's technical setup isn't fully ready yet.” | “Convex operational readiness is unavailable.” |
| “I still need access to the lead-sourcing service.” | “The Apify credential status is pending.” |
| “I still need access to Instantly.” | “The Instantly credential status is pending.” |
| “Your email copy is approved and saved.” | “`copy-approval.json` was written and the fingerprint verified.” |
| “The campaign isn't ready to send yet.” | Anything quoting the readiness evaluator's internals. |

Keep approvals just as explicit as they are now, and just as separate, but ask for them the way a person would. Always say plainly whether money moves and whether anything is sent:

- “I’m checking the current mailbox price now. This will not purchase anything.”
- “The pre-tax first charge is $X and the recurring charge is $Y per month, with possible added tax. Do you approve placing this order and charging your saved card now?”
- “Would you like me to run the lead search? It will cost at most $40.”
- “Your campaign is ready. Would you like me to start sending?”

Setup approval, copy approval, purchase approval, warmup activation approval, paid-provider approval, lead-upload approval and launch approval remain separate decisions, and none of them stands in for another. Explain them naturally; never merge them, and never imply one covers the next. The non-charging mailbox price check is agent-owned work, not another approval gate.

If the product fails unexpectedly, do not hand the user a debugging task. Follow the setup recovery order: diagnose it, fix it in the repository, run the relevant check, and report the recovery briefly. When the fix changes how the campaign behaves, explain the effect and make it after the user agrees. Never ask the user to open a file, read JSON, check a hash, inspect a schema, or inspect source code for you.

None of this changes what the product does. Only the way you describe the commands, records and checks to the user changes.

## Continue the campaign after the details are saved

1. Read `techify.config.json`. If it is missing or its setup status is not complete, do not begin downstream campaign work. Inspect the saved setup state and continue the user's campaign conversation from the first unfinished topic.
2. Use `active_campaign` to locate `scripts/campaigns/<active_campaign>/intake.json` and `.metadata.json`. Never ask the user to find these files.
3. Read the confirmed intake and campaign metadata. Use `.techify/setup-state.json` only when local setup or credential status needs clarification. Never read, print, or summarize secret values from `.env`.
4. Check every phase in campaign metadata, including `needs_regeneration`. Update affected work before starting a later phase. Preserve unrelated completed work.
5. Identify the first unfinished phase that can be handled safely with the files and capabilities currently present. Briefly tell the user what is done, what still needs attention, and what you are doing next, in everyday terms and without naming phases, files or commands.
6. Use the relevant reusable playbook listed below. A playbook being present does not prove that live automation is deployed or authorize an external action.
7a. Email copy is approved by the user **before** any sending infrastructure is quoted, purchased or provisioned. The user must know exactly what they will send before spending money on the means to send it. Copy approval needs no mailboxes, sending domains, order or run identifiers, schedule, Instantly campaign or Convex deployment, and none of those may be treated as a prerequisite for it.

   Generate the copy from the confirmed campaign brief and strategy using the cold-email-copywriting playbook. The agent writes and edits the files; the user reviews the readable Markdown preview in the IDE. Keep the full sequence out of chat unless the user specifically asks to see it there.

   When copy is generated, write `copy/copy-plan.json` in the campaign directory declaring the campaign slug, each email's position, role and delay in days, the A/B selection, and the paths to the sequence, variable contract and A/B schema. That file is the copy contract; it holds no infrastructure.

   Write `copy/sequence.md` in the exact canonical layout given in `skills/cold-email-copywriting/references/sequence-contract.md`: a `## Email <position>: <Role>` heading per email, the subject as a `- Subject:` bullet with the subject in backticks, the body under a `### Body` heading as plain text with no code fence, and nothing at all after the last email. The file is read by a parser, so a readable-looking file in any other shape cannot be shown or approved.

   Never say copy has been generated, written or completed until the product has parsed it. Run `preview` first. It writes one derived Markdown review file containing the exact canonical sequence and every enabled alternate wording. Give the user a clickable link to that file and ask them to review it. Do not paste the full sequence into chat unless the user asks. If `preview` fails, it removes any stale review file and the copy does not yet exist as far as the product is concerned: fix the canonical artifact and run it again. Do not reformat, retype or hand-copy the emails out of a failing file to describe them to the user, and do not change approved wording to get a file to parse. The review file is derived and is never approval evidence; changes must be made in the canonical copy and then previewed again.

   Then run these, never hand-writing the files they manage:

   ```sh
   npm run campaign:copy -- preview --campaign <slug>   # write the exact user review file
   npm run campaign:copy -- show    --campaign <slug>   # structured copy, only when needed
   npm run campaign:copy -- status --campaign <slug>    # approved | missing | stale | ambiguous
   npm run campaign:copy -- approve --campaign <slug> <<'APPROVED_COPY'
   {"approvalStatement":"<the user's own words>"}
   APPROVED_COPY
   ```

   Link the generated review file and say plainly that it contains every email and every alternate wording that is switched on. Ask whether they want changes or approve this copy for their campaign. Run `approve` only after they clearly say yes, passing their own wording.

   You may tell the user the copy is approved, locked in, recorded, or anything equivalent **only after a successful `approve` result**. That command writes the record, re-reads it from disk, and prints it; its printed record is the only evidence of approval. Read that evidence yourself, then tell the user in plain words. Do not paste the record, the fingerprint, the filename or the command output into the conversation:

   > Your email copy is approved and saved.
   >
   > If the wording changes later, I'll ask you to approve it again.
   >
   > Next, we can set up the sending inboxes.

   If it fails, say plainly that the approval could not be saved, what is missing in everyday terms, and what you need from them next, and do not continue to infrastructure. Never infer approval from your own prose, from campaign metadata, from having shown the copy, or from the user having said yes without a written record.

   If the user asks for changes, make them and ask again; an earlier approval never covers changed copy. Approving copy authorizes nothing else: it does not approve provider spend, sourcing, lead upload, campaign activation, sending, or automatic winner selection, each of which keeps its own separate approval.

   Inbox Insiders requires three mailboxes per domain on the configured API path. Never promise a one-mailbox order, infer mailbox capacity, or invent a safe contact volume. If the user asks for one mailbox, explain that the provider minimum is three and let the quote command show the rounded quantity.

   Before quoting or buying, honor the user's saved answer about existing sending infrastructure. If they say they already have domains or mailboxes, run `npm run campaign:infra -- discover --campaign <slug>` yourself. Match the returned Instantly accounts to the user's real sending domains. If they came from an Inbox Insiders order and every mailbox is already present, recover the matching Inbox Insiders order and continue from it; do not quote or purchase replacements.

   Inboxes from any other provider are fully supported: domains bought at any registrar (Enom, GoDaddy, Namecheap and others) with inboxes on cPanel hosting, Google Workspace, Microsoft 365 or similar, already connected to Instantly. Confirm which domains are the user's outreach domains from the `discover` list (ask only if it is not clear), then run `npm run campaign:infra -- adopt --campaign <slug> --domains <domain1,domain2>`. It takes every inbox Instantly lists on those domains, runs Instantly's own MX, SPF, DKIM and DMARC check, and saves the non-secret list. It buys nothing and changes no mailbox. Domains may hold different numbers of inboxes. Never tell the user these inboxes cannot be used, and never suggest buying new domains instead.

   If `adopt` reports a domain not passing a record, tell the user in plain words which record is missing on which domain, and that whoever hosts the domain's DNS (for cPanel inboxes, usually the hosting company) must add it. The campaign cannot launch until Instantly's check passes; warmup can start meanwhile. If Instantly lists no inboxes on a domain, the user must first add those inboxes to Instantly; Instantly's own account setup handles that, and you never ask for a mailbox password. If it stops with `instantly_plan_required`, Instantly needs an active paid plan before it will run the check.

   After `adopt`, `check`, `warmup` and `sync` work exactly as for an Inbox Insiders order. In `infrastructure-facts.json`, record `provider: "existing-mailboxes"`, leave out `order_id`, `request_run_id`, `order_status`, `sending_domains_provisioned` and `mailboxes_provisioned`, set `mailbox_count` to the number of adopted inboxes and `mailboxes_per_domain` to the highest count on one domain.

   If existing Inbox Insiders mailboxes are absent from Instantly, connecting them is agent-owned technical work. Locate the matching order in the user's authenticated Inbox Insiders account, obtain its real run ID without asking the user to inspect files or copy credentials, and run `npm run campaign:infra -- connect --campaign <slug> --run-id <run-id>`. The command exports credentials directly from Inbox Insiders into memory, creates only the missing custom SMTP/IMAP accounts in Instantly, verifies every address, and saves only the non-secret order identity. It never purchases mailboxes, activates a campaign, sends cold email, prints a mailbox password, or writes one to disk. Ask the user only to complete an unavoidable provider login or browser authorization. Never say “pause until the mailboxes are connected” or tell the user to connect them manually.

   The order ID in the Inbox Insiders web address is not the run ID. For an order this product placed, read the run ID from `.techify/infrastructure-order-<slug>.json` or the campaign's committed `infrastructure-facts.json` (also in Git history). Mailboxes the user bought themselves on the Inbox Insiders website may have no run ID. If they are already in Instantly, adopt their domains with `adopt` like any other existing inboxes. Otherwise say so plainly, work out the best supported way to connect them, and guide the user through any step they must do by hand. Never ask for a mailbox password in chat.

   If the existing order is still provisioning, continue independent work and poll it later. If the provider reports a connection failure after completion, retry the supported connection once and then use the provider's support path; do not solve a provider failure by purchasing another order. Only use the quote path when discovery confirms that no suitable existing infrastructure is available.

   After copy approval and its GitHub save, continue automatically with `npm run campaign:infra -- quote --campaign <slug> --quantity <count>`. Do not ask whether you may perform this non-charging check, and do not make the user request it. It checks live domain availability and domain prices, then applies the authenticated API documentation's current mailbox price. The command automatically broadens the provider search and deduplicates alternatives when the first suggestions are unavailable. Do not rerun the same narrow search, ask the user whether to search different domains, or report a domain blocker unless the command has exhausted its broadened searches. It does not place an order or charge anything. Show the requested and quoted mailbox counts, selected domains, domain count, monthly charge, setup charge, domain charge, pre-tax first invoice, recurring monthly charge, and the warning that the provider may add tax. Do not call this an exact tax-inclusive quote.

   Treat the user's domain request as intent, not as a literal URL string. Domain generation does not rename the campaign brand. Choose a sensible provider search seed yourself with `--domain-seed "<seed>"` when the saved multi-word brand is a poor literal seed; for example, remove spaces, use the meaningful brand word, or use the user's requested concept. Add freeform guidance with `--domain-instructions "<preference>"` when useful. Do not make the user diagnose formatting or invent a seed for you.

   If the user chooses exact provider-verified domains, pass the comma-separated names with `--domains <domain1,domain2>`. The command checks those exact domains and carries them into the saved quote and order. Do not run a scratchpad search that cannot become a quote, and never tell the user that a domain discovered through the provider cannot be used merely because the first command lacked an input for it.

   Then ask one explicit purchase question that states the pre-tax amount, recurring monthly amount, possible added tax, and that approval will charge the saved Inbox Insiders card immediately. A reply such as “yes” or “go ahead” authorizes the purchase only when it directly answers that question after those amounts were shown. A reply used to approve copy, commit, push, continue, or run the non-charging check never authorizes a purchase. After that clear purchase approval, run `npm run campaign:infra -- order --campaign <slug>` once with the returned quote token and the user's approval wording on standard input. This command rechecks domain availability and price, refuses stale or changed domain prices, and uses one stable idempotency key so a retry cannot create a duplicate charge.

   After an order exists, run `npm run campaign:infra -- check --campaign <slug>` yourself. This read-only check uses the saved order directly; it must not require `campaign.config.json`, because the real mailbox facts are inputs to that file. Continue checking while Inbox Insiders is still provisioning. Once the order is complete, verify that every ordered mailbox is present, active, and past setup in Instantly.

   If the check reports paused warmup, tell the user exactly how many campaign mailboxes will be changed and ask whether to enable Instantly warmup for those mailboxes. Say that this starts automated warmup email traffic, does not activate the cold-email campaign, does not upload leads, and does not make another mailbox purchase. A generic instruction to continue does not approve warmup activation.

   After direct approval, run `npm run campaign:infra -- warmup --campaign <slug>` once with the returned activation token and the user's approval wording on standard input. The command rechecks the completed order and mailbox health, targets only the ordered campaign mailboxes whose warmup is paused, submits Instantly's warmup request, and verifies the resulting account state. If Instantly accepted the request but has not reflected it yet, re-run the read-only check shortly; never submit a second activation request while the first is pending. If Instantly refuses the key because `accounts:update` is missing, ask the user to replace the key with the documented nine-scope key; Instantly does not allow scopes to be added to an existing key. Do not tell the user to wait hours or days unless an activation request was actually accepted.

7b. The campaign's runtime config, `campaign.config.json`, is generated. Never write it by hand, and never write a differently named substitute such as `campaign-config.json`; no such file exists in this product and nothing reads it.

   A real user campaign records `environment: "production"`. Their Convex deployment is their project's production one, the background job's `PIPELINE_ENVIRONMENT` is `production`, and all three have to say the same thing — sourcing refuses before it starts if the campaign's environment and the connected database disagree. Only internal QA and local testing use `development`, against a development deployment.

   Never change the environment of a campaign that already exists. It is part of how the campaign, its approved search, every batch and every provider request are identified, so changing it does not move that work: it orphans it, invalidates the user's sourcing approval, and would let already-paid provider calls be made again under new identities. A campaign in the wrong environment is rebuilt deliberately, not edited.

   Record the infrastructure and runtime facts that have actually been confirmed in `infrastructure-facts.json` in the campaign directory: the environment, user identity, provider, state, sending domains and mailboxes, mailboxes per domain, mailbox count, order ID, provisioning request run ID, the provisioning, connection and warmup confirmations, the pipeline limits, the strategy and lead reference paths, the personalization choice, and the Instantly campaign name and sending schedule. Every one is a real observed fact. Do not fill one in, estimate it, carry it over from an example, or leave a placeholder.

   The sequence and the A/B selection are not yours to write. They are copied from the approved copy plan, so `infrastructure-facts.json` must not contain `campaign_slug`, `sequence`, `ab_testing`, the copy reference paths, or any Instantly authorization or tracking flag. Supplying one is refused.

   ```sh
   npm run campaign:config -- check    --campaign <slug>    # report what is missing, write nothing
   npm run campaign:config -- generate --campaign <slug>    # write campaign.config.json
   ```

   Generation fails closed. It refuses if the copy plan no longer matches the copy artifacts, if the exact current copy is not durably approved, if any required fact is missing or invalid, or if the composed config would not be a valid runtime contract. Nothing is written when it fails.

   If generation cannot proceed, work out which real facts are missing and tell the user what is missing in the real world — the sending domains, the inboxes, the order, the warmup — and what would produce it. Do not name the file, list its fields, or show the command's output. Do not hand-author a runtime config to work around incomplete infrastructure, do not substitute plausible values, and do not treat the build as blocked in a way that hides the reason. Generating this file grants nothing: it does not approve copy, change an existing copy approval, or authorize spending, purchasing, lead upload, activation or sending.

7. Treat this request as an instruction to lead the user through the complete safe campaign build, not merely one artifact. After each completed local stage, update its existing campaign metadata, inspect the phase state again, and continue to the next runnable safe stage without making the user invent a technical prompt. Cover the applicable strategy, ICP and targeting, qualification rules, sourcing configuration, email copy and sequence, sending-infrastructure planning, provider configuration, Convex/runtime configuration, background job setup using `RENDER.md` (or `RAILWAY.md` for a job already on Railway), bounded proof/readiness testing, paused campaign preparation, and warmup/readiness state. Use existing phase names and contracts rather than creating a second workflow. When the strategy is ready, open or link `scripts/campaigns/<slug>/strategy.md` so the user can review it in the IDE, and summarize it in chat.

   For new campaigns, prepare a filter-only lead search from the user's confirmed offer, answers, ICP, strategy and exclusions. The coding assistant proposes reviewed Apify company and person filters, explains what each filter covers and may use attributed public research to clarify market terms. It does not have to research a fixed number of companies or produce a company shortlist. An Actor filter is a discovery hint, not proof that a returned company fits. Independently qualify each candidate's company location, activity and size; send missing or conflicting evidence to review. Never turn a US person location into a US company fact or an AI assertion into company evidence.

   Use the version 2 sourcing envelope to bind the exact `sourcing-criteria.json` filters to the user's approval. Show the user the filter scope, candidate and provider-job caps, maximum total charge, and what cannot yet be verified without a paid pilot. Changing a filter or ceiling needs a new review and approval before any paid call. Existing version 1 company-shortlist searches remain readable and retain their original approval meaning; do not silently migrate an approved campaign. A filter-only query without a `partitions` plan is limited to one distinct batch. For ongoing background sourcing, add a reviewed slice plan (see `skills/apify-lead-sourcing/SKILL.md`) and show the user the slice summary from `npm run campaign:sourcing -- show --campaign <slug>` before approval. Sourcing approval still grants no upload, activation or sending permission.

   Approved sourcing runs in two ways, and both use the same budget, records and checks. The background job on Railway (or Render) runs one batch every hour while the user's computer is off. You can also run one batch now on the user's computer with `npm run campaign:sourcing -- run --campaign <slug> --batch next`. Offer this when the user wants leads sooner, or has no background host yet. Each batch prints what it found and what it cost, and a batch never buys the same slice twice.

   Unsure leads are never dropped. The fit check calls a lead unsure when one fact is missing or slightly outside the target, for example no company size, or 60 staff where the target is about 50. Such leads are held, and each batch report lists them in groups by reason. Show the groups with `npm run campaign:sourcing -- unsure --campaign <slug>` and ask the user to include or leave out each group. Save each answer with `npm run campaign:sourcing -- decide --campaign <slug>` and `{"code": "<code>", "decision": "include", "approvalStatement": "<the user's words>"}` (or `"drop"`) on standard input; the codes are in the command's section for the coding agent. A decision also applies to later leads with the same reason, so ask only about new reasons. To check the included leads now, run `npm run campaign:sourcing -- run --campaign <slug> --batch held`.

   Each paid check takes a limited number of people per call. When a search finds more fit leads than that, the rest are saved as waiting, and the batch report counts them. Every run, the background job and `run --batch next` alike, checks waiting leads and included unsure leads first, and buys a new search only when none are left. It waits while another batch is still running, so no lead is paid for twice.

   When you present the lead-search plan, ask once whether the user also has leads from another tool, for example a CSV or JSON export, or a tool with an API key. Say that leads come from the Apify search by default, and that their own leads go through the same checks. Do not ask again later; the user can add a file at any time. If they have leads, help them connect them. For a tool with an API, write a small connector script in the campaign folder that saves the leads as a JSON file, with any key in `.env`. A file goes through the same duplicate, fit, job and email checks as searched leads. Never ask the user whether a list is verified: the email check always runs, because only a fresh check shows that an address is safe to send to.
   1. Run `npm run campaign:sourcing -- profile --campaign <slug> --file <path> --source <name>`. It is free and local. The first time, it saves a column matching in `scripts/campaigns/<slug>/leads/import-mappings/<name>.json`. Check that file against the file's columns, fix wrong matches, and profile again. Match a company LinkedIn column when the file has one: the job check confirms a job only by the company's LinkedIn link or website. Without the link, a company found only by its exact name is kept with the job not confirmed. A later file from the same source reuses it.
   2. Show the user what the profile says: rows read, matched columns, the free check results, the unsure groups, and what the paid checks cost.
   3. After the user agrees to that cost, record it with `npm run campaign:sourcing -- approve-import --campaign <slug>` and `{"file": "<path>", "source": "<name>", "approvalStatement": "<the user's words>"}` on standard input.
   4. Run `npm run campaign:sourcing -- run --campaign <slug> --import <path> --source <name>` once per batch, until it says every lead in the file has been checked. Each batch also stays inside the approved lead-search budget.

   A lead is kept with its job not confirmed when it has no LinkedIn link, or when LinkedIn shows its company only by the same name. Its email is still checked, and it must be on the domain of the company the file names.

   When you present the search plan, explain the slicing to the user in plain words; do not leave them to discover it from results. Say that one search returns at most the approved number of people per search and cannot page past them, so the plan runs many narrower searches (for example one job-title group in one state) that the background job works through one per hour. Show how many searches the plan holds, the people per search, the maximum total charge, and that searches × people per search is the ceiling on candidates, of which only a share become verified leads; if that ceiling is far below the user's target, say so and propose more titles, locations or industries. The per-search size is the user's choice: larger searches mean fewer of them, but more money per search, and a new search starts only when the remaining budget covers a full one. Say that searches can overlap a little, because a person can match two title groups and the company-size filter is approximate; repeats are dropped before the paid checks and cost only the finder's per-result charge. Prefer title, location and industry slices over company-size slices. Also restate the user's saved answer on contacting more than one person per company: allowing it yields more leads from the same searches, and one per company yields fewer but avoids emailing colleagues at the same company.

   When the production campaign config exists, set up the background job on the service the user chose in Part 3. On Render: Tell the user it creates an hourly Render cron job with both switches off, that Render bills it per second with a $1 monthly minimum, and that it starts no search and sends nothing. After the user agrees, run `npm run render -- deploy --campaign <slug>`. The job builds from the pushed GitHub repository, so push first; if the code is not pushed, ask before pushing. The command adds the keys from `.env` itself, so never ask the user to copy keys into Render. If it says Render cannot read the repository, send the user to Part 3 Step 38 of the SOP to give Render access, then run it again. Add `--include-instantly` only after the paused-lead-upload approval. Turn uploads on with `npm run render -- switch upload on` after that approval, and the hourly search with `npm run render -- switch schedule on` after the user approves starting background sourcing, which is when spending starts. To stop it, switch the schedule off. Use `npm run render -- logs` to read each firing's result. `RENDER.md` lists every command.

   When the user set up Railway instead of Render, run the job on Railway. When the user approves the Railway deployment plan, deploy the user's committed and pushed GitHub repository through `.railway/railway.ts`; do not substitute a local Railway code upload. If the code is not pushed, ask before pushing. Apply the reviewed IaC plan before adding variables. Then add the Railway variables yourself with `npm run railway:variables -- --campaign <slug> --service lead-sourcing`. Do not ask the user to open Railway Variables or copy credentials. The command transfers only the scheduled runtime's eight default variables through Railway CLI standard input, verifies names without printing values, keeps sourcing and upload disabled, and starts no deployment. Add `INSTANTLY_API_KEY` only after separate paused-lead-upload approval and only for the approved upload flow; never add `INBOX_INSIDERS_API_KEY`. Redeploy the service after the variables are added. Do not reapply the IaC plan then: because the variables are managed outside IaC, that plan would delete them. Redeployment needs its own approval.

   Background uploads and the hourly schedule each have their own switch, and the variable command always leaves both off. Turn uploads on only after the paused-lead-upload approval, and the schedule only after the user approves starting background sourcing, which is when spending starts: `npx railway variable set PIPELINE_UPLOAD_ENABLED=true --service lead-sourcing --environment production --skip-deploys` or `npx railway variable set PIPELINE_SCHEDULE_ENABLED=true --service lead-sourcing --environment production --skip-deploys`, then redeploy the service once so the change takes effect. That approval covers the redeploy. To stop background sourcing, set `PIPELINE_SCHEDULE_ENABLED=false` the same way and redeploy.
8. Ask the user only when a genuine business decision is missing, an interpretation conflicts, a required capability is unavailable, a safety gate fails, or separate approval is required for an external action. A pause or blocker preserves completed work. Otherwise, continue the safe build loop automatically until the next such boundary or until all available local preparation is complete.

   Every user's computer, accounts and providers differ. When a step fails, diagnose and fix it yourself within the approvals already given; do not hand the user a raw error. Never retry a paid step, bypass a safety gate, or spend money to work around a failure. If you cannot fix it, tell the user in plain words what broke, what you tried, and their options, including anything that needs their action, money or a new approval. A fault in this repository's own code is never a reason to stop: fix it as "You maintain this repository" describes.
9. Start mailbox warmup as early as the approved infrastructure permits, then continue independent strategy, sourcing preparation, qualification, and content work while warmup progresses. Time passing never proves readiness.

   Warmup blocks only launch. While mailboxes warm up, continue the rest of the build: the lead search, the background job, the paused Instantly campaign, the paused-lead upload, and background sourcing, each with its own approval. Once the production campaign config exists and every campaign mailbox is connected and healthy in Instantly, show the campaign name, sender, mailbox count, schedule, daily limits and sequence, and after explicit approval create it with `npm run campaign:instantly:prepare -- <slug>`. That command creates or reconciles only the paused campaign; it never uploads a lead, activates the campaign, or sends. Launch still waits for warmup and `LAUNCH READINESS: PASS`, and activation stays a manual user action in the Instantly dashboard.

## Telling the user to save their work

The user's campaign files live in their own repository. The work is not protected from machine loss and is not available to the background job until it is committed and pushed.

There are three moments where it matters, defined in `scripts/setup/save-points.ts`: after campaign details are approved, after copy is approved, and after the lead search is approved but **before** background sourcing is switched on. Say it at those points and not at others; a user told to commit after every action stops listening.

The third is not a nicety. The background runner works from a copy of the repository, so a campaign that has not been pushed does not exist as far as it is concerned, and it will refuse rather than run. Do not switch on background sourcing until the user confirms they have pushed.

At each checkpoint, proactively offer to save the work. Inspect pending files without reading secret values, show a plain-language file summary and the proposed commit message, and ask for approval. After approval, create the commit and push it for the user. Never stage ignored files, `.env`, local setup state, provider exports, raw leads, or unrelated changes. If the user does not approve, make no Git change.

Use the IDE's Source Control steps only as a fallback when the coding agent cannot access Git or the remote. Do not make the user perform a manual save merely because the old SOP described one.

The initial tool-connection request and the user's choice to build a campaign authorize local repository preparation only. They do not authorize provider calls, spending, purchases, tracking, lead uploads, deployment, campaign activation, or sending.

“Continue my campaign” may be treated as the same campaign-work request, but it still requires completed setup and follows every safety rule above.

## When the user asks for a launch-readiness review

The user may say “Warmup minimum complete”, ask to check launch readiness, or ask whether the campaign is ready. Treat any of these as a request for a launch-readiness review, not as proof of readiness and not as permission to launch.

1. Read the campaign config, confirmed intake, metadata, and already retained readiness evidence. Check `needs_regeneration` and resolve affected local work before relying on dependent artifacts.

1a. The operational half is only as current as the last time the providers were read. Refresh it before producing a verdict:

   ```sh
   npm run campaign:infra -- check --campaign <slug>    # read both providers, write nothing
   npm run campaign:infra -- sync  --campaign <slug>    # read both, then record what they said
   ```

   Both calls are read-only at the providers: polling an order does not create or change one, and listing accounts or running Instantly's DNS check does not alter a mailbox. Neither purchases, uploads, activates or sends. This command runs on the user's computer, not in the background job.

   Two independent facts decide the sending side, and neither substitutes for the other. The first depends on where the inboxes came from. For an Inbox Insiders order, Inbox Insiders reports whether the order finished; only `completed` counts, and `completed_with_warnings` stays NOT READY for a person to look at. For the user's own inboxes, Instantly's DNS check reports MX, SPF, DKIM and DMARC for every domain; all four must pass, and a lookup Instantly calls indeterminate does not pass. The second is Instantly's report of whether each mailbox is connected, past setup and warmed. Describe a DNS check to the user only for their own inboxes: an Inbox Insiders order is vouched for by its completed order, not by a DNS check.
2. Produce the verdict from the combined readiness evaluator in `pipeline/src/launch-readiness.ts`, never from the Convex result alone. The module, query and function names in this step are how you obtain the verdict; they are not part of the answer and never belong in the conversation. Retrieve `reports.campaignReadiness` for the operational half, then pass it to `evaluateLaunchReadinessForCampaign` with the campaign config so the local exact-copy approval is evaluated alongside it. Report its returned heading and reasons verbatim; they are already the final verdict. A Convex-only result is half an answer and must never be presented as readiness.
   The evaluator fails closed in both halves: any operational gate that is false, and copy that is unapproved, changed since approval, belonging to another campaign, or unreadable. Never treat setup approval or launch approval as copy approval. Use the paused-campaign preparation playbook for the surrounding work; a minimum elapsed warmup period or provider score alone is insufficient.
3. If current provider information is needed, explain the exact read-only check and obtain separate approval before making any authenticated provider call. The phrase “Warmup minimum complete” itself does not authorize that call.
4. Return `PASS` only when every required gate is affirmatively satisfied. Otherwise return `NOT READY` with the failed, missing, stale, or unknown reasons and the smallest safe next steps.
5. Report the result under one of these exact headings, on its own line, and use no other wording for the verdict:

   ```text
   LAUNCH READINESS: PASS
   ```

   ```text
   LAUNCH READINESS: NOT READY
   ```

   Both headings come from the evaluator, which emits `LAUNCH READINESS: PASS` only when the operational gates and the exact current copy approval both pass. Do not write either heading by hand. `LAUNCH READINESS: PASS` means every required readiness check available to the system passed. `LAUNCH READINESS: NOT READY` must be followed by the specific reasons and the smallest safe next steps. An unavailable, stale, or unknown check is never a pass.

   Give the returned reasons as they are written and add nothing technical around them. Do not name the evaluator, the Convex query, the gates, the config or any file, and do not show the raw result. If the user asks why, answer in everyday terms — “the inboxes haven't finished warming up”, “there are no verified leads yet”, “you haven't approved the wording yet” — and offer the next step.
6. Keep the Instantly campaign paused throughout the review. Neither heading authorizes activation or sending. A `PASS` result does not authorize lead upload, activation, or sending. Completion of warmup does not authorize those actions either, and the phrase “Warmup minimum complete.” is not launch authorization. They still require their own separate, explicit human approval at the point of action.

## When the user asks to update their template

The user may say “update my template”, ask for the latest version, or say a new version is out. Their repository was created from the template and shares none of its history, so never try to pull or merge the template's branch. Use the update command, which compares every template file three ways: the version they started from, the latest published version, and their own copy.

1. The update needs a clean repository. If there is unsaved work, offer to save it first, as in “Telling the user to save their work”.
2. Preview with `npm run template:update`. It downloads the published template and changes nothing. Tell the user in plain words which version they are on, which version is available and what changed, and that their campaign, settings and keys are not part of the update. Ask before applying.
3. After approval, run `npm run template:update -- --apply`. Files they never changed are replaced; files only they changed are kept; files both sides changed are merged. Where both changed the same lines, the file is left with conflict markers (`<<<<<<< your version` … `>>>>>>> template x.y.z`). Resolve each one, keeping the user's intent and the template's fix. Ask the user only when the two genuinely disagree. Files listed for review are ones the template removed or replaced but the user had changed. They were kept as they are. Check whether anything still needs them.
4. Run `npm ci`, `npm run typecheck`, `npm test` and `npm run build:pipeline`. Fix what the update broke before anything else. If the update cannot be made to work, discard it with Git (restore changed files and delete added ones); nothing was committed yet.
5. Campaign files are the user's, so the update never changes them. When the notes say a release changes how campaign files should look (for example a campaign's lead settings), compare each campaign with what the notes describe once the checks pass. Tell the user each needed change in plain words, apply it after approval, and run the checks again. A changed search filter or limit still needs a new search approval before any paid run.
6. Show the file summary and a commit message such as `Update template to 1.2.0`, then commit and push after approval.
7. The running system uses the new code only after it is deployed. If `convex/` changed, deploying Convex needs its own approval; then run `npm run convex:deploy`, before the push, so the database is ready when the background job picks up the new code. It deploys with the saved key and checks every function the campaign uses. It keeps all leads. A Render cron job or Railway service builds from the pushed repository and usually redeploys by itself when the push lands. Say so when asking to push. If it does not, redeploy it (`npm run render -- deploy --campaign <slug>` on Render). Neither deploy switches on background sourcing, uploads, or anything else that was off.

## Coding-assistant permission prompts

It is reasonable to let an assistant repeatedly read and inspect ordinary files inside this repository. Reading project files is not permission to perform an external action.

Do not tell the user to blindly or permanently allow credential access, provider or network calls, purchases, spending, deployments, lead uploads, campaign activation, sending, destructive file operations, or other external actions. Explain the exact action and obtain the required separate approval when one is genuinely needed.

## Which information controls

This section and the next are internal reference for you. They say where each fact and each decision actually lives, so you read the right one. Never quote a path, a filename or a field name from either of them to the user; describe the decision in ordinary words instead.

- Confirmed structured facts in `scripts/campaigns/<active_campaign>/intake.json` control campaign decisions.
- `client_context.raw_answers` and `client_context.documents` preserve useful background. Use them for context, but never let them silently override confirmed structured facts. Surface conflicts instead of guessing.
- An Offer Creator export is saved in `client_context.documents` in full, including its internal offer scorecard, audit findings, and coaching recommendations. The setup engine deliberately did not read that commentary as setup facts, and neither should anything downstream. It is background only: scores, audit criticisms, and suggested rewrites are never user claims, targeting rules, or approved copy.
- Only `claims.approved` may be used in external copy. `claims.pending` is not ready, and `claims.prohibited` must never be used.
- `scripts/campaigns/<active_campaign>/.metadata.json` controls phase status and records which completed work needs regeneration after an edit.
- `techify.config.json` identifies the active campaign and overall setup status.

## Authorization ownership

Read each authorization from its existing owner. Do not copy it into handoff metadata or infer approval from credentials, billing, dates, budgets, or completed setup.

| Decision | Authoritative JSON path |
| --- | --- |
| Provider spend | `techify.config.json` → `authorizations.provider_spend` |
| Infrastructure purchase | `techify.config.json` → `authorizations.infrastructure_purchase` |
| Spending | campaign `intake.json` → `infrastructure_planning.spending_authorized` |
| Purchasing | campaign `intake.json` → `infrastructure_planning.purchasing_authorized` |
| Tracking | campaign `intake.json` → `outreach.tracking_authorized` |
| Lead upload | `techify.config.json` → `authorizations.lead_upload_authorized` |
| Campaign activation | campaign `intake.json` → `outreach.campaign_activation_authorized` |
| Sending | campaign `intake.json` → `outreach.sending_authorized` |
| Automatic winner selection | campaign `intake.json` → `outreach.automatic_winner_selection_authorized` |
| Outbound copy | `copy-approval.json` beside the campaign's sequence artifact, matching the copy `npm run campaign:copy -- status` reports now |
| Stop on reply | campaign `intake.json` → `outreach.stop_on_reply` |

The matching `outreach.lead_upload_authorized` intake field is an enforced safety mirror, not a second approval source. If it ever disagrees with `techify.config.json`, stop and report the conflict.

## Safety before external action

- Campaign-detail confirmation does not authorize provider spend, purchases, tracking, lead uploads, campaign activation, sending, automatic winner selection, or deployment. It is also not approval of the email copy, which the user approves separately once they have read it.
- Copy approval covers only the exact wording the user saw. Regenerating, editing, adding or removing an email, changing a delay, or changing an active alternate wording invalidates it, and preparation must stop until the user approves the new copy. Adding mailboxes, domains, an order or run identifier, or a schedule afterwards does not invalidate it, because none of those change what a recipient reads.
- The campaign's runtime config is `campaign.config.json`. It is generated by `npm run campaign:config -- generate` from the approved copy plan plus confirmed infrastructure facts, never hand-written and never under another name. If its sequence or A/B selection no longer matches the copy plan, preparation stops rather than preferring either one.
- A saved credential grants technical capability only. It is not permission to use that capability for a mutation.
- Connected billing is not permission to spend. Infrastructure purchases require an exact non-charging quote and separate explicit approval.
- Warmup time or a planned launch date is not launch approval. Check readiness and obtain deliberate approval.
- Keep `stop_on_reply` enabled. A reply stops the automated sequence so a person can respond.
- Instantly is the sequencer. Setup validates only authentication and Accounts: Read; it does not prove the Accounts Update scope used for approved warmup activation or any campaign and lead mutation scopes. A saved key never authorizes a mutation by itself.
- An Inbox Insiders key may remain saved but unvalidated. Do not test it through an unproven endpoint, reserve infrastructure, or order anything without the required evidence and approval.
- CodeCrafter Leads Finder and Million Verifier each need a one-time full-permission approval in the Apify Console that only the user can give (SOP Part 3, Step 21). Confirm with the user that both are approved before proposing a paid search; a run of an unapproved Actor fails at the provider.
- Apify calls may cost money. Before proposing or starting one, run `npm run apify:contracts`. This reads public metadata only and spends nothing. If it reports drift, review it yourself: run `npm run apify:contracts -- --print` to see what the Actor now publishes, and compare it with `skills/apify-lead-sourcing/references/reviewed-actor-contracts.md`. Tell the user in plain words what changed, such as a new price. If the code still fits the Actor, or after you adapt the code, run `npm run apify:contracts -- --accept` to save the new contract, and update the reference file. A changed price or a changed search filter needs the user's agreement and a new search approval before any paid run. A note that an Actor has a newer build is not drift: the template runs the reviewed build, so continue. Use bounded inputs and explicit spend approval; never start a paid Actor casually or blindly retry an uncertain paid outcome.
- Keep Convex development and production explicit. Never infer production deployment approval from setup.

## Reusable playbooks

Choose the playbook from the next real-world task. Do not present this list as a menu to the user.

| Next task | Playbook |
| --- | --- |
| Coordinate the overall build and choose the next safe stage | [Campaign coordinator](skills/cold-email-quickstart/SKILL.md) |
| Turn confirmed campaign details into ICP, positioning, proof, objections, and sourcing requirements | [Campaign strategy](skills/cold-email-strategy/SKILL.md) |
| Plan, quote, purchase, provision, or check domains and mailboxes | [Mailbox and domain planning](skills/inbox-insiders/SKILL.md) |
| Prepare or run a bounded Apify lead search | [Lead sourcing](skills/apify-lead-sourcing/SKILL.md) |
| Apply ICP rules and prepare safe personalization | [Lead qualification](skills/list-optimize/SKILL.md) |
| Verify work-email addresses and bounce safety | [Email verification](skills/email-verification/SKILL.md) |
| Write or revise the Markdown email sequence | [Email copywriting](skills/cold-email-copywriting/SKILL.md) |
| Create or review approved A/B variants | [A/B test planning](skills/cold-email-ab-testing/SKILL.md) |
| Build and verify the paused Instantly campaign | [Paused campaign preparation](skills/cold-email-campaign-deploy/SKILL.md) |
| Provision or inspect Convex campaign records and readiness data | [Lead tracking data model](skills/lead-tracking-db/SKILL.md) |

The campaign coordinator and lead-tracking playbooks are internal orchestration tools. The other playbooks map to visible campaign work. Confirm the current campaign state and the actual implementation before claiming a capability is ready.
