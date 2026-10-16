# Provider-side render verification

Local render QA proves that every wording a recipient could receive materializes safely: each
sequence step, each active A/B wording, each `{{RANDOM | ... }}` option, against each lead shape
personalization can produce. Run it with `npm run campaign:copy -- render --campaign <slug>`.

What it cannot prove is how Instantly itself renders those fields at send time. This note records
why that half cannot currently be automated, and exactly what to check by hand instead.

## Instantly's API cannot render a campaign for a lead

Checked against Instantly's published v2 endpoint index. There is no endpoint that returns a
rendered or previewed email for a given lead. In particular:

- There is no `preview`, `render`, or spintax-resolution endpoint for a campaign sequence.
- `Export campaign to JSON format` returns the campaign definition as stored — merge fields and
  spintax unresolved. It proves what was uploaded, not what a recipient would read.
- The lead endpoints return stored field values. They prove a variable exists under a given name,
  not that the sequence resolves it.
- `Send a test email` is the only endpoint whose description mentions a preview. It delivers to a
  real mailbox, has no dry-run flag, and takes a `body` supplied by the caller rather than
  rendering the campaign's own sequence. It returns `{"status": "success"}` and nothing else, so
  it cannot expose a rendering even if sending were acceptable. It is not to be used for this.

The safe acceptance test can verify what Instantly stored and displays, but it cannot prove live
merge-field or spintax resolution without uploading a lead or sending an email. Do not substitute
either external action for that missing proof. Local materialization QA remains the required proof
for every supported lead shape until a separate lead-upload test is explicitly approved.

## What to check by hand

Do this in a synthetic campaign, never a client's. Use designated test inboxes, keep the campaign
paused throughout, and upload no lead.

1. **Create a synthetic campaign** in Instantly, named so nobody mistakes it for a client's, for
   example `zz-render-qa-synthetic`. Use only designated test inboxes. Confirm the status reads
   paused.
2. **Prepare the exact approved sequence** through the paused-campaign preparation path. Do not
   paste or retype copy from chat. The preparation path converts the approved plain-text paragraphs
   to Instantly's stored HTML shape, then reads the campaign back and compares every subject, body,
   step, delay, and active alternate against that exact payload.
3. **Open Instantly's sequence editor** for each step and each active wording.
4. **Check the stored copy.** Confirm that no subject or body is blank, paragraph breaks are visible,
   merge fields and RANDOM expressions remain intact, every active alternate exists, and no wording
   was added, removed, or changed.
5. **Check campaign safety.** Confirm the schedule, designated test inboxes, tracking settings, and
   paused status match the readback result. Confirm the campaign has zero leads.
6. **Compare against local QA.** Local QA must already have materialized every supported lead shape.
   Record that Instantly's live substitution remains untested; do not claim otherwise and do not
   upload a lead merely to remove that limitation.
7. **Clean up.** Delete the synthetic campaign after the check. If it must remain temporarily, it
   stays paused with zero leads.

## Safety

Nothing in this procedure sends email, activates a campaign, or uploads any lead. The synthetic
campaign never leaves the paused state and has zero recipients. A real recipient address must never
be used, not even the operator's own, because a delivered test is a send and this product treats
sending as a separate decision a client makes explicitly.
