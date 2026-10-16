# Instantly testing contract

The schema must identify campaign, platform fixed to `instantly`, sequence position, stable variant ID, subject, body, hypothesis, primary metric, changed factor, relevance basis, proof type, and intended ICP segment. Sequence roles, depth, and per-step minimum variant counts come from campaign configuration. Variants for unconfigured steps are invalid.

Every variant must use valid Instantly merge variables and `{{RANDOM | ... }}` spintax. Prefer reply rate and positive-reply rate; also retain delivered, bounced, and opt-out counts. Treat open rate as unreliable because tracking is disabled. Preserve losing variants and raw counts for auditability.

Change a meaningful factor where practical: pain angle, intent signal, relevance basis, approved proof posture, subject approach, CTA, or personalization status. Personalization need not be enabled to test other factors. Numerical heuristics are not winner thresholds; require adequate samples, retain raw counts and losing variants, report uncertainty, and keep winner selection manual.
