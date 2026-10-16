---
name: cold-email-ab-testing
description: Generate Instantly-compatible variants for campaign-configured sequence steps and analyze post-launch results with sample safeguards and statistical tests.
---

# Cold Email A/B Testing for Instantly

Read the approved campaign configuration, sequence, and `references/testing-contract.md`. In pre-launch mode, generate variants only for configured steps and honor the campaign's per-step minimums. Change one meaningful factor per comparison where practical, preserve truthfulness, and validate Instantly spintax and merge variables. Variant selection remains a human decision; do not add automatic winner selection.

Write:

- `scripts/campaigns/<slug>/ab-testing/variants.md`
- `scripts/campaigns/<slug>/ab-testing/ab-schema.json`

In post-launch mode, use delivered counts as denominators, report reply, positive-reply, bounce, and opt-out rates with uncertainty, and apply a two-proportion z-test only when assumptions and sample sizes are adequate. Do not declare a winner from opens alone, from an illustrative benchmark, or from underpowered data.

Compare results by variant and, when recorded, ICP segment, NAICS family, intent signal, relevance basis, proof type, and personalization status. Diagnose delivery and verification first, qualification second, offer and CTA third, and wording last. Feed observed objections, CUI discoveries, and disqualification reasons back into strategy and sourcing.
