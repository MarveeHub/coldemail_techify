# Instantly sequence contract

## Canonical file layout

`copy/sequence.md` is read by a parser, not by a person, so its structure is fixed. Write exactly
this shape. A file that does not match it cannot be shown, approved, or prepared, however good the
copy inside it is.

```markdown
# <any title>

Platform: `instantly`

<any preamble, and any review notes, go here — before the first email>

## Email 1: Pitch

- Instantly ID: `pitch_a`
- Subject: `the subject line, in backticks`
- Purpose: ...
- CTA: ...
- Approximate length: ...
- Relevance basis: `category`
- Static: ...
- Dynamic: ...

### Body

The body text, plain, with no fence around it.

## Email 2: Nudge

- Instantly ID: `nudge_a`
- Subject: `the second subject line`
- ... the same bullets ...

### Body

The second body.
```

Four rules carry the whole format:

- Each email opens with `## Email <position>: <Role>`, whose number and role match the campaign's
  configured step.
- The subject is a `- Subject:` bullet and the subject itself sits in backticks. A bare
  `Subject: ...` line is not read.
- The body follows a `### Body` heading and a blank line, as plain text. A fenced code block is not
  read as the body.
- Nothing follows the last email. The final body runs to the end of the file, so any trailing
  section — review notes, a changelog, an appendix — is swallowed into it. Put that material above
  the first email.

Each email must contain a subject, body, CTA, and `instantly` platform identifier. Prefer short paragraphs, mobile readability, and conversational language; use 50-80 words for Email 1 as a review default rather than a universal pass/fail rule. Avoid HTML, images, attachments, deceptive `Re:`/`Fwd:`, manufactured errors, fabricated familiarity, unverifiable superlatives, and guaranteed outcomes. Email 1 must not contain a URL, a scheduling link, or a tracking link. The rule is about a destination a recipient can click, not about vocabulary: writing "check your calendar" or "calendar invite" is fine, and `calendly.com/you` is not.

Document each email's relevance basis:

- `category`: a truthful observation applying to a named ICP segment; do not imply individual research
- `prospect_specific`: a retained public source supports the observation
- `combined`: a category observation plus a retained prospect-specific detail

Use the strategy's approved proof only. Pending credentials, case studies, attribution, metrics, prices, guarantees, timelines, and placeholders are not outbound-ready.

Common sequence roles include:

1. Pitch: relevant observation, problem/outcome, credible offer, low-friction reply or short-time CTA.
2. Nudge: concise reminder with a different proof or framing.
3. Pivot: alternate angle from the strategy.
4. Breakup: polite close with an easy opt-out.

The campaign configuration selects the active roles, their order, cadence, and total depth. Do not require unused roles or add extra active steps. A two-step campaign may contain only Pitch and Nudge; another campaign may configure a different depth without changing the reusable tooling.

Use only `{{RANDOM | option one | option two}}` for spintax. Keep a campaign variable contract that documents every Instantly merge variable and requires a nonblank materialized value for every rendered field. Do not rely on Instantly's behavior for missing values. Run the deterministic linter, then prove the copy materializes locally with `npm run campaign:copy -- render --campaign <slug>`, which renders every step, every active alternate wording, every RANDOM option and every lead shape a name or personalization line can take, and fails when anything would send unresolved. Then manually review truth, attribution, proof approval, and sender voice.
