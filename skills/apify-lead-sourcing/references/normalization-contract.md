# Apify normalization contract

Create a mapping JSON whose `fields` object maps canonical columns to one dot path or an ordered list of candidate dot paths. Require `source_id`; use a stable source record ID or canonical public URL rather than a generated row number.

Canonical columns are:

- Person identity: `source_id`, `email`, `personal_email_raw`, `first_name`, `last_name`, `full_name`, `job_title`, `headline`, `seniority_level`, `functional_level`, `linkedin_url`, and `mobile_phone_raw`
- Company identity: `company_name`, `company_domain`, `company_website`, `company_linkedin_url`, `company_linkedin_uid`, and `company_phone_raw`
- Location: person `city`, `region`, and `country`; company `company_city`, `company_region`, `company_country`, `company_postal_code`, and `company_full_address`
- Qualification context: `company_employee_count_raw`, optional confidently parsed `company_employee_count_min` / `company_employee_count_max`, `company_revenue_raw`, `company_revenue_clean_raw`, optional confidently parsed `company_revenue_usd_min` / `company_revenue_usd_max`, `industry`, `company_industries_raw`, `company_sic_raw`, `company_description`, `keywords`, `company_technologies_raw`, `company_founded_year_raw`, `company_total_funding_raw`, `company_total_funding_clean_raw`, `naics_code`, `sam_uei`, `sam_registration_source_url`, `defense_relationship_type`, `defense_exposure_evidence`, `defense_exposure_source_url`, `company_independence_status`, and `company_independence_evidence`
- CUI: `cui_status`, `cui_evidence`, and `cui_source_url`
- Timing: `intent_signals` and `evidence_observed_at`

The normalizer adds `source`, `source_key`, `apify_actor_id`, `apify_run_id`, and `apify_dataset_id`. Define `source_key` as `apify:<actor_id>:<source_id>`; use it for idempotent Convex imports.

Example:

```json
{
  "fields": {
    "source_id": ["id", "linkedinUrl", "url"],
    "email": ["email", "contact.email"],
    "first_name": ["firstName", "contact.firstName"],
    "company_name": ["companyName", "company.name"],
    "company_domain": ["companyDomain", "company.domain"],
    "linkedin_url": ["linkedinUrl", "profileUrl"],
    "naics_code": ["naicsCode", "company.naicsCode"],
    "sam_uei": ["uei", "company.uei"],
    "defense_exposure_source_url": ["awardUrl", "company.awardUrl"],
    "cui_status": ["cuiStatus"],
    "intent_signals": ["intentSignals"],
    "evidence_observed_at": ["observedAt"]
  }
}
```

Preserve the raw export unchanged. Invoke the normalizer with the reviewed Actor ID, run ID, and dataset ID. Normalize whitespace, lowercase work emails and domains, reject rows without a mapped source ID, and deduplicate on source ID within a run. A domain may be derived from a syntactically valid company website hostname; never guess it from arbitrary text. A personal email may be retained only in `personal_email_raw`; never use it as fallback for `email` or treat it as verified. Convert `evidence_observed_at` to a numeric Unix-millisecond timestamp before Convex ingestion. Preserve ambiguous company-size/revenue text only in raw fields; never fabricate numeric ranges or treat SIC as NAICS. Default blank CUI status to `unknown` and reject values outside `confirmed`, `strong_indicator`, `unknown`, and `confirmed_no`. Candidates may lack work email; missing-email enrichment and independent final verification belong to separate Apify operations. Missing defense evidence is retained for qualification as insufficient evidence; it is not silently inferred.

Rich qualification-context fields may remain in the normalized artifact even when the current Convex candidate mutation accepts only a smaller canonical subset. The import adapter must send only supported fields and retain the artifact path for qualification/provenance; do not change the Convex foundation merely to map a new Actor.
