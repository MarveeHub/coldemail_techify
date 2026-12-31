import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  approveLeadImport,
  executeBoundedSourcing,
  loadReviewedSourcing,
  presentSourcingLaunch,
  profileLeadImport,
  reviewHeldLeads,
} from "../../dist/pipeline/bounded-sourcing-command.js";
import { reasonWording } from "../../dist/pipeline/bounded-sourcing-processors.js";
import { loadUnsureLeadRules, saveUnsureDecision, UNSURE_RULES_FILE } from "../../dist/pipeline/unsure-lead-rules.js";
import {
  describeSegmentPlan,
  parseReviewedSourcingCriteria,
  reviewedCriteriaDocument,
} from "../../dist/pipeline/sourcing-segments.js";
import {
  buildSourcingApprovalRecord,
  documentFingerprint,
  evaluateSourcingApproval,
  explainSourcingEnvelopeError,
  loadSourcingApproval,
  loadSourcingEnvelope,
  presentSourcingEnvelope,
  sourcingApprovalPath,
  sourcingApprovalQuestion,
  sourcingEnvelopePath,
  presentSourcingProgress,
  type SourcingEnvelope,
} from "../../dist/pipeline/sourcing-envelope.js";

/**
 * The campaign-phase bridge for reviewing and approving a bounded lead search.
 *
 * `scripts/` is an ES module package while the pipeline sources compile to CommonJS, so
 * the pipeline is imported from its build output, the same way the copy bridge does.
 *
 * Everything printed here is read to a client who did not buy a repository. That is why
 * this bridge prints plain lines rather than a record: fingerprints, file paths, Actor
 * and build identifiers, stage names and schema detail are all deliberately absent, and
 * the approval question names money and limits instead.
 *
 * Approval is recorded here rather than described in conversation, so "approved" can
 * only be said once a record has actually been written and read back from disk.
 */
const RULE = "=".repeat(60);

async function readStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

function campaignSlug(): string {
  const slug = flagValue("--campaign");
  if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    throw new Error("Pass --campaign <slug> naming the campaign directory.");
  }
  return slug;
}

function campaignDirectory(): string {
  return resolve(process.cwd(), "scripts", "campaigns", campaignSlug());
}

async function stdinJson(): Promise<Record<string, unknown>> {
  try { return JSON.parse(await readStdin()) as Record<string, unknown>; }
  catch { throw new Error("This operation needs a JSON request on standard input."); }
}

/** Held leads grouped by reason, largest group first. */
async function heldGroups(held: Array<{ codes: string[] }>): Promise<Array<{ wording: string; count: number }>> {
  // A reason the client already decided is not asked again.
  const rules = await loadUnsureLeadRules(resolve(campaignDirectory(), "leads", UNSURE_RULES_FILE));
  const groups = new Map<string, number>();
  for (const lead of held) {
    for (const code of (lead.codes.length > 0 ? lead.codes : ["no_qualification_result"]).filter((entry) => !rules.rules[entry])) {
      groups.set(code, (groups.get(code) ?? 0) + 1);
    }
  }
  return [...groups.entries()].sort((a, b) => b[1] - a[1]).map(([code, total]) => ({ wording: reasonWording(code), count: total }));
}

function flagValue(name: string): string | undefined {
  const flag = process.argv.indexOf(name);
  return flag >= 0 ? process.argv[flag + 1] : undefined;
}

function count(value: number): string {
  return value.toLocaleString("en-US");
}

function block(heading: string, lines: string[]): string {
  return [RULE, heading, RULE, "", ...lines, ""].join("\n");
}

async function loadEnvelope(directory: string): Promise<SourcingEnvelope> {
  return await loadSourcingEnvelope(sourcingEnvelopePath(directory));
}

async function reviewedFilters(directory: string, envelope: SourcingEnvelope): Promise<string[]> {
  if (envelope.schemaVersion !== 2) return [];
  const { criteria, plan } = await loadReviewedSourcing(directory, envelope);
  return [
    "Exact filters for the proposed search:",
    ...Object.entries(criteria).map(([key, values]) =>
      `  ${key.replaceAll("_", " ")}: ${Array.isArray(values) ? values.join(", ") : values}`),
    ...(plan === null ? [] : ["", ...describeSegmentPlan(plan)]),
    ...await presetRangeNote(directory, criteria as Record<string, unknown>),
  ];
}

type NumberRange = { min?: number; max?: number };

/** "25M" → 25000000. The lead finder's revenue steps are a number and a K, M or B unit. */
function revenueStep(value: unknown): number | undefined {
  const match = typeof value === "string" ? /^(\d+(?:\.\d+)?)([KMB])$/.exec(value) : null;
  return match ? Number(match[1]) * { K: 1e3, M: 1e6, B: 1e9 }[match[2] as "K" | "M" | "B"] : undefined;
}

function money(value: number): string {
  for (const [unit, size] of [["B", 1e9], ["M", 1e6], ["K", 1e3]] as const) {
    if (value >= size) return `$${Number((value / size).toFixed(1))}${unit}`;
  }
  return `$${value}`;
}

function describeRange(range: NumberRange, format: (value: number) => string, unit: string): string {
  if (range.min !== undefined && range.max !== undefined) return `${format(range.min)} to ${format(range.max)}${unit}`;
  if (range.min !== undefined) return `${format(range.min)} or more${unit}`;
  return `up to ${format(range.max as number)}${unit}`;
}

/**
 * Say in plain words when the search's preset size and revenue steps are wider than the
 * client's exact target, so the client knows what they pay to look at before approving.
 * The exact target comes from the campaign's qualification config, which removes companies
 * outside it after the search.
 */
async function presetRangeNote(directory: string, criteria: Record<string, unknown>): Promise<string[]> {
  let profile: { employee_count_approximate?: NumberRange; revenue_usd_approximate?: NumberRange };
  try {
    const campaign = JSON.parse(await readFile(resolve(directory, "campaign.config.json"), "utf8"));
    const source = JSON.parse(await readFile(resolve(process.cwd(), campaign.references.apify_source_config), "utf8"));
    profile = source.canonical_input?.company_profile ?? {};
  } catch {
    return [];
  }
  const sizes = Array.isArray(criteria.size) ? criteria.size.map(String) : [];
  const bounds = sizes.map((band) => band.split(/[-+]/).map((part) => part ? Number(part) : undefined));
  const searched = {
    employees: sizes.length === 0 ? {} : {
      min: Math.min(...bounds.map(([low]) => low ?? 0)),
      max: bounds.some(([, high]) => high === undefined) ? undefined : Math.max(...bounds.map(([, high]) => high as number)),
    },
    revenue: { min: revenueStep(criteria.min_revenue), max: revenueStep(criteria.max_revenue) },
  };
  const rows: Array<[string, NumberRange | undefined, NumberRange, (value: number) => string, string]> = [
    ["employees", profile.employee_count_approximate, searched.employees, (value) => value.toLocaleString("en-US"), " employees"],
    ["revenue", profile.revenue_usd_approximate, searched.revenue, money, " revenue"],
  ];
  const wider = rows.filter(([, target, search]) => target && (search.min !== undefined || search.max !== undefined)
    && (search.min !== target.min || search.max !== target.max));
  if (wider.length === 0) return [];
  return [
    "",
    `Your target: ${wider.map(([, target, , format, unit]) => describeRange(target as NumberRange, format, unit)).join(", ")}.`,
    `The search can only use preset ranges, so it looks at ${wider.map(([, , search, format, unit]) => describeRange(search, format, unit)).join(" and ")}.`,
    "Companies outside your target are removed after the search, and each one still counts toward the search cost.",
  ];
}

async function recordSourceCheckpoint(directory: string, receipt: {
  externalRunId: string; datasetId: string; savedCount: number;
}): Promise<void> {
  const path = resolve(directory, ".metadata.json");
  const metadata = JSON.parse(await readFile(path, "utf8")) as Record<string, any>;
  metadata.phases ??= {};
  metadata.phases.apify_sourcing = {
    status: "complete",
    saved_candidate_count: receipt.savedCount,
  };
  metadata.external_ids ??= {};
  metadata.external_ids.apify_run_id = receipt.externalRunId;
  metadata.external_ids.apify_dataset_id = receipt.datasetId;
  await writeFile(path, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
}

async function main(): Promise<void> {
  const operation = process.argv[2];
  const directory = campaignDirectory();
  let output: string;

  if (operation === "digest") {
    // Agent-facing: the digest a version 2 envelope's source_criteria_sha256 must carry.
    // It covers the filter and any slice plan, exactly as the run command checks it.
    const raw = JSON.parse(await readFile(resolve(directory, "leads", "sourcing-criteria.json"), "utf8")) as unknown;
    output = documentFingerprint(reviewedCriteriaDocument(parseReviewedSourcingCriteria(raw)));
  } else if (operation === "show") {
    const envelope = await loadEnvelope(directory);
    output = block("YOUR LEAD SEARCH", [
      ...presentSourcingEnvelope(envelope),
      ...await reviewedFilters(directory, envelope),
      "",
      sourcingApprovalQuestion(envelope),
    ]);
  } else if (operation === "check") {
    // What is missing in real-world terms, never which field or file is absent.
    const envelope = await loadEnvelope(directory);
    const evaluated = evaluateSourcingApproval(envelope, await loadSourcingApproval(sourcingApprovalPath(directory)));
    output = evaluated.status === "approved"
      ? block("LEAD SEARCH READY", [
        "These search limits are approved and ready to use.",
        "",
        ...presentSourcingEnvelope(envelope),
        ...await reviewedFilters(directory, envelope),
      ])
      : block("LEAD SEARCH NOT READY", [evaluated.reason, "", ...presentSourcingEnvelope(envelope),
        ...await reviewedFilters(directory, envelope)]);
  } else if (operation === "status") {
    const envelope = await loadEnvelope(directory);
    await reviewedFilters(directory, envelope);
    const evaluated = evaluateSourcingApproval(envelope, await loadSourcingApproval(sourcingApprovalPath(directory)));
    output = evaluated.status === "approved"
      ? block("LEAD SEARCH APPROVED", [
        `Approved in your words: "${evaluated.record.approval_statement}"`,
        `Most leads we will look at: ${evaluated.record.max_total_candidates.toLocaleString("en-US")}`,
        `Most leads we will keep: ${evaluated.record.max_total_leads.toLocaleString("en-US")}`,
        `Most this can cost in total: $${evaluated.record.max_total_usd.toFixed(2)}`,
        ...(evaluated.record.max_usd_per_7_days === undefined ? [] : [
          `Most this can cost in any 7 days: $${evaluated.record.max_usd_per_7_days.toFixed(2)}`,
        ]),
        "",
        "This approval covers the lead search only. Nothing has been uploaded to your",
        "sending tool, no campaign has been started, and no email has been sent.",
      ])
      : block("LEAD SEARCH NOT APPROVED", [evaluated.reason]);
  } else if (operation === "run" || operation === "source" || operation === "verify") {
    // Every gate lives in the product, not here: this reads what it is told and says it in
    // plain words. Nothing is contacted until all of them pass.
    const flag = process.argv.indexOf("--campaign");
    const slug = flag >= 0 ? process.argv[flag + 1] : "";
    // Each batch has its own durable identity. A later batch is a fresh piece of work inside the
    // same approved envelope, never a retry of an earlier one: a request that already resolved
    // keeps its own outcome, and nothing reopens it.
    const batchRaw = flagValue("--batch") ?? "1";
    const importFile = flagValue("--import");
    // `held` releases unsure leads the client has decided on; `--import` checks the next
    // batch of a file from another lead source. Neither searches for anyone.
    const leads = batchRaw === "held" ? { kind: "held" as const }
      : importFile ? { kind: "import" as const, file: importFile, label: flagValue("--source") ?? "" }
        : undefined;
    // `next` asks the durable cursor, exactly as a scheduled firing does.
    const batchNumber = batchRaw === "next" || leads ? "next" as const : Number(batchRaw);
    if (batchNumber !== "next" && (!Number.isSafeInteger(batchNumber) || batchNumber < 1)) {
      throw new Error("Pass --batch <number> as a whole number of 1 or more, --batch next, or --batch held.");
    }
    const execute = async (chosen: typeof leads) => await executeBoundedSourcing({
      campaign: slug,
      environment: process.env,
      batchNumber,
      ...(chosen ? { leads: chosen } : {}),
      ...(operation === "source" ? { sourceCheckpointOnly: true } : {}),
      ...(operation === "verify" ? { verificationCheckpointOnly: true } : {}),
    });
    let run: Awaited<ReturnType<typeof execute>>;
    if (operation === "run" && batchRaw === "next" && !leads) {
      // As a scheduled firing does: saved leads waiting for their checks go before a new search.
      try {
        run = await execute({ kind: "held" });
      } catch (error) {
        if ((error as { code?: string }).code !== "held_nothing_to_release") throw error;
        run = await execute(undefined);
      }
    } else {
      run = await execute(leads);
    }
    const { launch, result } = run;
    if (result.sourceReceipt) await recordSourceCheckpoint(directory, result.sourceReceipt);
    output = [
      block("LEAD SOURCING", presentSourcingLaunch(launch)),
      block("WHAT THE SEARCH FOUND", presentSourcingProgress({
        status: result.status,
        ...(result.reason === undefined ? {} : { reason: result.reason }),
        candidatesFound: result.counters.sourcedCount,
        duplicatesRemoved: result.counters.duplicateCount,
        usableLeads: result.counters.verifiedCount,
        safeCompanies: result.counters.safeCompanyCount,
        rejectedCount: result.counters.rejectedCount,
        heldCount: result.counters.heldCount ?? 0,
        heldGroups: await heldGroups(result.held ?? []),
        jobNotChecked: result.counters.jobNotCheckedCount ?? 0,
        waiting: result.counters.waitingCount ?? 0,
        approvedTotalUsd: launch.approvedTotalUsd,
        usedUsd: launch.usedUsd,
        ...(launch.weeklyLimitUsd === undefined || launch.weeklyUsedUsd === undefined ? {} : {
          weeklyLimitUsd: launch.weeklyLimitUsd, weeklyUsedUsd: launch.weeklyUsedUsd,
        }),
      })),
    ].join("\n");
  } else if (operation === "profile") {
    // Free and local: reads the file, matches its columns, and runs every free check.
    const file = flagValue("--file") ?? "";
    const label = flagValue("--source") ?? "";
    if (!file) throw new Error("Pass --file <path> naming the lead file.");
    const profile = await profileLeadImport({ campaign: campaignSlug(), file, label, environment: process.env });
    const left = profile.fit;
    output = block("YOUR LEAD FILE", [
      `I read the file: ${count(profile.rows)} rows.`,
      ...(profile.brokenRows > 0 ? [`${count(profile.brokenRows)} rows were broken (wrong number of cells), so I skipped them.`] : []),
      `Matched: ${profile.matched.map((entry) => `${entry.field} (${count(entry.filled)})`).join(", ")}.`,
      ...(profile.unmatched.length > 0 ? [`Not used: ${profile.unmatched.join(", ")}.`] : []),
      ...(profile.noIdentity > 0 ? [`${count(profile.noIdentity)} rows have no LinkedIn link or email, so I skipped them.`] : []),
      "",
      "Free checks:",
      `- ${count(profile.duplicates)} appear twice in the file.`,
      `- ${count(profile.noUsableEmailOrLinkedin)} have no usable work email and no LinkedIn link to look one up.`,
      `- ${count(profile.notFit)} don't fit your target.`,
      `- ${count(profile.unsureCount)} are unsure. They are held for you to decide.`,
      ...profile.unsure.map((group) => `    ${count(group.count)}: ${group.wording}`),
      ...(profile.unsure.reduce((total, group) => total + group.count, 0) > profile.unsureCount
        ? ["    A lead can be unsure for more than one reason, so it can be in more than one group."] : []),
      "",
      `${count(left)} leads fit.${profile.withoutLinkedin > 0 ? ` ${count(profile.withoutLinkedin)} of them have no LinkedIn link, so their job can't be confirmed; their email is still checked.` : ""}`,
      "Leads already in your campaign are skipped during the run, at no cost.",
      "",
      ...(left === 0
        ? [profile.unsureCount > 0
          ? "Nothing to check yet, so nothing to pay for. Decide on the unsure groups first."
          : "Nothing in this file fits, so there is nothing to pay for."]
        : [
          `Checking their jobs and emails costs about $${profile.cost.estimateUsd.toFixed(2)} (up to $${profile.cost.perPersonUsd.toFixed(3)} per lead).`,
          profile.remainingUsd === null
            ? "It never goes over your approved lead-search budget."
            : `It never goes over what is left of your lead-search budget: $${profile.remainingUsd.toFixed(2)}.`,
          ...(profile.approval
            ? [`Already approved for this file: ${count(profile.approval.people)} leads, about $${profile.approval.estimate_usd.toFixed(2)}.`]
            : ["Should I run it?"]),
        ]),
    ]);
  } else if (operation === "approve-import") {
    const request = await stdinJson();
    const approval = await approveLeadImport({
      campaign: campaignSlug(),
      file: typeof request.file === "string" ? request.file : "",
      label: typeof request.source === "string" ? request.source : "",
      approvalStatement: typeof request.approvalStatement === "string" ? request.approvalStatement : "",
    });
    output = block("LEAD FILE APPROVED", [
      `Approved: checking ${count(approval.people)} leads, about $${approval.estimate_usd.toFixed(2)}.`,
      "It never goes over your approved lead-search budget.",
      "Nothing is uploaded and no email is sent.",
    ]);
  } else if (operation === "unsure") {
    const review = await reviewHeldLeads({ campaign: campaignSlug(), environment: process.env });
    const undecided = review.groups;
    output = block("UNSURE LEADS", [
      review.held === 0 ? "No leads are held for your decision."
        : `${count(review.held)} leads are held because one fact is missing or slightly outside your target.`,
      ...(undecided.reduce((total, group) => total + group.count, 0) > review.held - review.readyToInclude - review.readyToDrop
        ? ["A lead can be unsure for more than one reason, so it can be in more than one group."] : []),
      ...(review.partial > 0
        ? [`${count(review.partial)} of them were found before this version. Their full search results have expired, so some company facts, such as the country, are no longer known.`]
        : []),
      ...undecided.flatMap((group) => [
        `- ${count(group.count)}: ${group.wording}`,
        ...(group.examples.length > 0 ? [`    For example: ${group.examples.join("; ")}`] : []),
      ]),
      ...(undecided.length > 0 ? ["", "Include or leave out each group? Your choice applies to later leads too."] : []),
      ...(review.readyToInclude + review.readyToDrop > 0
        ? ["", `Already decided: ${count(review.readyToInclude)} will go ahead and ${count(review.readyToDrop)} will be left out at the next run.`]
        : []),
    ]) + (undecided.length > 0 ? `\n${block("FOR YOUR CODING AGENT", undecided.map((group) => `${group.code}: ${group.wording}`))}` : "");
  } else if (operation === "decide") {
    const request = await stdinJson();
    const code = typeof request.code === "string" ? request.code : "";
    const decision = request.decision === "include" || request.decision === "drop" ? request.decision : null;
    if (!decision) throw new Error("Set decision to include or drop. Nothing was saved.");
    const statement = typeof request.approvalStatement === "string" ? request.approvalStatement : "";
    await saveUnsureDecision(resolve(directory, "leads", UNSURE_RULES_FILE), {
      code, decision, statement, decidedAt: new Date(),
    });
    output = block("DECISION SAVED", [
      `${decision === "include" ? "Included" : "Left out"}: ${reasonWording(code)}`,
      "This applies to these leads now and to later leads with the same reason.",
      decision === "include"
        ? "Their jobs and emails are checked at the next run, within your approved budget."
        : "They will not be checked or contacted.",
    ]);
  } else if (operation === "approve") {
    const request = await stdinJson();
    const statement = typeof request.approvalStatement === "string" ? request.approvalStatement : "";
    if (!statement.trim()) {
      throw new Error("Record the client's own approval wording in approvalStatement. Nothing was saved.");
    }
    const envelope = await loadEnvelope(directory);
    await reviewedFilters(directory, envelope);
    const record = buildSourcingApprovalRecord({ envelope, approvalStatement: statement, approvedAt: new Date() });
    await writeFile(sourcingApprovalPath(directory), `${JSON.stringify(record, null, 2)}\n`, "utf8");
    // Re-read from disk so the printed success proves the record is durable rather
    // than merely computed. Nothing may be called approved before this passes.
    const confirmed = evaluateSourcingApproval(envelope, await loadSourcingApproval(sourcingApprovalPath(directory)));
    if (confirmed.status !== "approved") {
      throw new Error("The approval could not be confirmed after writing. Nothing may be treated as approved.");
    }
    output = block("LEAD SEARCH APPROVED", [
      "Your lead search is approved and saved.",
      "",
      `Most leads we will look at: ${confirmed.record.max_total_candidates.toLocaleString("en-US")}`,
      `Most leads we will keep: ${confirmed.record.max_total_leads.toLocaleString("en-US")}`,
      `Most this can cost in total: $${confirmed.record.max_total_usd.toFixed(2)}`,
      ...(confirmed.record.max_usd_per_7_days === undefined ? [] : [
        `Most this can cost in any 7 days: $${confirmed.record.max_usd_per_7_days.toFixed(2)}`,
      ]),
      "",
      "If these limits change later, I'll ask you to approve them again.",
      "",
      "This does not upload anything, start your campaign, or send any email.",
      "Each of those is a separate decision you make later.",
    ]);
  } else {
    throw new Error("Use one lead search operation: show, check, status, approve, source, verify, run, profile, approve-import, unsure, decide, or digest.");
  }

  process.stdout.write(`${output}\n`);
}

/**
 * Anything that looks like machinery rather than a sentence is not shown to a client.
 *
 * Coded refusals are translated, and the last line of defence is this: a message carrying a
 * path, a filename, an identifier or a hash is replaced wholesale rather than trimmed, because
 * a half-redacted internal message is still an internal message.
 */
function clientSafeMessage(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  const message = error instanceof Error ? error.message.trim() : "";
  const leaks = /[/\\]|\.json|\.ts\b|\b[0-9a-f]{16,}\b|_[a-z]+_|\bconvex\b|\bapify\b|actor|build_id|schema/i;
  const safe = message && !leaks.test(message) ? message : undefined;
  // A refusal the wording table does not list keeps its own client wording.
  if (typeof code === "string" && code) return explainSourcingEnvelopeError(code, safe);
  return safe ?? "The lead search could not continue. Your coding agent can find out why.";
}

void main().catch((error) => {
  // Agent-only diagnostics: the client never sets this, and it is never shown to them.
  if (process.env.TECHIFY_DEBUG === "1") process.stderr.write(`${(error as Error)?.stack ?? String(error)}\n`);
  process.stderr.write(`${block("LEAD SEARCH COULD NOT CONTINUE", [clientSafeMessage(error)])}\n`);
  process.exitCode = 1;
});
