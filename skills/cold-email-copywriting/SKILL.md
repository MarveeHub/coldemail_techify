---
name: cold-email-copywriting
description: Write a concise campaign-configured Instantly outreach sequence from an approved campaign strategy, with Instantly spintax, personalization fallback, deliverability constraints, and unsupported-claim checks.
---

# Cold Email Copywriting for Instantly

Read `strategy.md` and `references/sequence-contract.md`. Do not invent proof, familiarity, results, or personalization. Optimize the subject and first line for honest relevance rather than clickbait.

Write exactly the active steps declared in the campaign configuration. Roles and sequence depth are campaign decisions, not global constants. Follow the strategy's sender voice; default to first-person singular for a named sender. Keep one clear micro-commitment call to action per email, plain text, no tracking links, and no attachments. Avoid em dashes as an AI-style tell. Use Instantly spintax consistently: `{{RANDOM | option one | option two}}`.

Use one of three relevance bases: `category`, `prospect_specific`, or `combined`. A truthful category observation may scale across a defined segment, but must not imply individual research. Prospect-specific and combined claims require retained sources. Never fabricate familiarity, compliments, facts, personal traits, proof, or source activity.

Apply the campaign's external-brand allowlist and prohibited identity list to sender data, body copy, proof, CTA, and merge-field fallbacks. Attribute authorized historical team work only as permitted by the strategy; never convert team proof into personal proof.

When personalization is supported, every rendered personalization variable must have an approved fallback that reads naturally when generation is disabled or unavailable. Write `scripts/campaigns/<slug>/copy/sequence.md`, document every merge field and materialized fallback in a campaign variable contract, and lint the sequence, campaign configuration, contract, campaign metadata, and any pre-launch variant schema with `scripts/lint-sequence.py`. Then run `npm run campaign:copy -- preview --campaign <slug>` and give the client the generated Markdown review file. It contains every parser-verified active wording. Ask for changes or explicit approval without pasting the whole sequence into chat unless requested. Never treat the derived review file as approval evidence or edit it as the source.
