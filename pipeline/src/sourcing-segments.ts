import {
  validateSourceSearchCriteria,
  type SourceSearchCriteria,
} from "./bounded-sourcing-contracts";
import { documentFingerprint } from "./sourcing-envelope";

/**
 * The reviewed queue of distinct searches behind one approved filter.
 *
 * The lead finder has no pagination: it returns the same matches in the same order for the
 * same filters, and asking for more re-buys the first page. The only way to reach people
 * past the first page is to ask a *different* question. This module turns one approved
 * filter into an ordered set of disjoint slices of it, so each background firing asks a
 * question no earlier firing has asked.
 *
 * Two kinds of axis shape the queue:
 *
 * - `split` axes are always applied. Their groups are crossed in order (the first axis is
 *   the outermost loop), so a job-title axis followed by a state axis searches every state
 *   for owners before it moves on to founders.
 * - `refine` axes are applied only to a slice that came back full. A full slice means the
 *   provider probably had more matches than one call returned, so it is searched again as
 *   narrower children. A slice that came back short has already returned everyone it holds.
 *
 * Groups inside an axis never share a value, so two slices of the same axis cannot ask for
 * the same person by construction. Overlap that the provider's own data creates (a person
 * titled "Founder & CEO" matches two title groups) is caught later by candidate dedupe and
 * costs one source row, never a second paid validation.
 *
 * The queue lives inside the approved criteria document, so the envelope's criteria digest
 * binds it: changing a group, an order or an axis needs a new approval, like any other
 * filter change.
 */

export class SourcingSegmentError extends Error {
  constructor(public readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "SourcingSegmentError";
  }
}

/** Fields a queue may slice on. Each is a list filter on the pinned source build. */
const PARTITION_FIELDS = new Set<string>([
  "contact_job_title", "seniority_level", "functional_level", "contact_location",
  "contact_city", "size", "company_industry",
]);

/** A generous ceiling on top-level slices, so a mistyped axis cannot plan thousands of calls. */
export const MAX_TOP_LEVEL_SEGMENTS = 1000;

export type SourcingPartitionAxis = { field: keyof SourceSearchCriteria; groups: string[][] };

export type SourcingSegmentPlan = {
  split: SourcingPartitionAxis[];
  refine: SourcingPartitionAxis[];
  /**
   * Optional. `breadth_first` searches every top-level slice before any narrower one, and then
   * each level of narrower slices in turn, so one large group cannot hold back the others.
   * Absent keeps the original order: a full slice's narrower slices come straight after it.
   */
  order?: "breadth_first";
  /**
   * Optional combinations of split-axis groups that are never searched, for example an
   * industry that only fits one job-title group. Each entry names one whole group per field.
   */
  exclude?: Array<Record<string, string[]>>;
};

export type SourcingSegment = {
  /** Group index chosen on each applied axis: split axes first, then refine axes. */
  path: number[];
  criteria: SourceSearchCriteria;
  /** Digest of the slice's exact criteria; the slice's durable identity. */
  fingerprint: string;
};

export type ReviewedSourcingCriteria = {
  criteria: SourceSearchCriteria;
  plan: SourcingSegmentPlan | null;
};

function fail(message: string): never {
  throw new SourcingSegmentError(
    "sourcing_segments_invalid",
    `The saved search slices are not usable: ${message}.`,
  );
}

/**
 * A slice value that narrows the approved base filter rather than widening it.
 *
 * Locations are the one field whose narrowing is not a subset: the base approves a country
 * and the slices name its states. Every other field must pick values the base already has.
 */
function narrowsBase(field: string, value: string, base: string[]): boolean {
  if (base.includes(value)) return true;
  return field === "contact_location" && base.includes("united states") && value.endsWith(", us");
}

function parseAxis(value: unknown, base: SourceSearchCriteria, seenFields: Set<string>): SourcingPartitionAxis {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("an axis is not an object");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "field" && key !== "groups")) fail("an axis has an unknown field");
  const field = record.field;
  if (typeof field !== "string" || !PARTITION_FIELDS.has(field)) fail("an axis names a field that cannot be sliced");
  if (seenFields.has(field)) fail(`${field} is sliced more than once`);
  seenFields.add(field);
  const baseValues = (base as Record<string, unknown>)[field];
  if (!Array.isArray(baseValues)) fail(`${field} is sliced but is not part of the approved filter`);
  if (!Array.isArray(record.groups) || record.groups.length < 2) fail(`${field} needs at least two groups`);
  const used = new Set<string>();
  const groups = record.groups.map((group) => {
    if (!Array.isArray(group) || group.length === 0) fail(`${field} has an empty group`);
    // Each group must be a valid filter value for this field on the pinned build.
    const validated = validateSourceSearchCriteria({ [field]: group }) as Record<string, string[]>;
    const values = validated[field]!;
    for (const item of values) {
      if (used.has(item)) fail(`${field} repeats "${item}" across groups`);
      used.add(item);
      if (!narrowsBase(field, item, baseValues as string[])) fail(`${field} group value "${item}" widens the approved filter`);
    }
    return values;
  });
  // A subset field must be covered completely, or part of the approved audience would be
  // silently dropped from every slice.
  if (field !== "contact_location" && (baseValues as string[]).some((item) => !used.has(item))) {
    fail(`${field} groups do not cover every approved value`);
  }
  return { field: field as keyof SourceSearchCriteria, groups };
}

/**
 * Separate the approved base filter from its slice plan.
 *
 * A criteria document without `partitions` is the original single-query form and keeps its
 * original meaning exactly: one search, run once.
 */
export function parseReviewedSourcingCriteria(value: unknown): ReviewedSourcingCriteria {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { criteria: validateSourceSearchCriteria(value), plan: null };
  }
  const { partitions, ...rest } = value as Record<string, unknown>;
  const criteria = validateSourceSearchCriteria(rest);
  if (partitions === undefined) return { criteria, plan: null };
  if (typeof partitions !== "object" || partitions === null || Array.isArray(partitions)) fail("partitions is not an object");
  const record = partitions as Record<string, unknown>;
  if (Object.keys(record).some((key) => !["split", "refine", "order", "exclude"].includes(key))) {
    fail("partitions has an unknown field");
  }
  if (record.order !== undefined && record.order !== "breadth_first") fail("order must be breadth_first when present");
  const seen = new Set<string>();
  const rawSplit = record.split;
  const rawRefine = record.refine ?? [];
  if (!Array.isArray(rawSplit) || rawSplit.length === 0) fail("at least one split axis is required");
  if (!Array.isArray(rawRefine)) fail("refine is not a list");
  const split = rawSplit.map((axis) => parseAxis(axis, criteria, seen));
  const refine = rawRefine.map((axis) => parseAxis(axis, criteria, seen));
  const topLevel = split.reduce((count, axis) => count * axis.groups.length, 1);
  if (topLevel > MAX_TOP_LEVEL_SEGMENTS) fail(`${topLevel} top-level slices exceed ${MAX_TOP_LEVEL_SEGMENTS}`);
  const exclude = record.exclude === undefined ? undefined : parseExclusions(record.exclude, split);
  const plan: SourcingSegmentPlan = {
    split, refine,
    ...(record.order === undefined ? {} : { order: "breadth_first" as const }),
    ...(exclude === undefined ? {} : { exclude }),
  };
  if (topLevelSegments(criteria, plan).length === 0) fail("every slice is excluded");
  return { criteria, plan };
}

/** Each exclusion names whole groups of split axes, so it can only remove slices, never add one. */
function parseExclusions(value: unknown, split: SourcingPartitionAxis[]): Array<Record<string, string[]>> {
  if (!Array.isArray(value) || value.length === 0) fail("exclude must be a non-empty list");
  const seen = new Set<string>();
  return value.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) fail("an exclusion is not an object");
    const fields = Object.keys(entry);
    if (fields.length < 2) fail("an exclusion must name at least two fields");
    const resolved: Record<string, string[]> = {};
    for (const field of fields) {
      const axis = split.find((candidate) => candidate.field === field);
      if (!axis) fail(`an exclusion names ${field}, which is not a split axis`);
      const raw = (entry as Record<string, unknown>)[field];
      const validated = validateSourceSearchCriteria({ [field]: raw }) as Record<string, string[]>;
      const group = axis.groups.find((candidate) => sameGroup(candidate, validated[field]!));
      if (!group) fail(`an exclusion for ${field} does not match one of its groups exactly`);
      resolved[field] = group;
    }
    const key = JSON.stringify(Object.keys(resolved).sort().map((field) => [field, resolved[field]]));
    if (seen.has(key)) fail("an exclusion is repeated");
    seen.add(key);
    return resolved;
  });
}

function sameGroup(left: string[], right: string[]): boolean {
  return left.length === right.length && [...left].sort().every((item, index) => item === [...right].sort()[index]);
}

function isExcluded(plan: SourcingSegmentPlan, path: number[]): boolean {
  return (plan.exclude ?? []).some((entry) => Object.entries(entry).every(([field, group]) => {
    const depth = plan.split.findIndex((axis) => axis.field === field);
    return depth >= 0 && sameGroup(plan.split[depth]!.groups[path[depth]!]!, group);
  }));
}

/** The document form the approval digest covers: the base filter, plus the plan when present. */
export function reviewedCriteriaDocument(reviewed: ReviewedSourcingCriteria): Record<string, unknown> {
  return reviewed.plan === null ? { ...reviewed.criteria } : { ...reviewed.criteria, partitions: reviewed.plan };
}

function segmentFor(base: SourceSearchCriteria, axes: SourcingPartitionAxis[], path: number[]): SourcingSegment {
  const criteria: Record<string, unknown> = { ...base };
  path.forEach((index, depth) => { criteria[axes[depth]!.field] = axes[depth]!.groups[index]; });
  const validated = validateSourceSearchCriteria(criteria);
  return { path, criteria: validated, fingerprint: documentFingerprint(validated) };
}

/** Every always-applied slice, in search order. */
export function topLevelSegments(base: SourceSearchCriteria, plan: SourcingSegmentPlan): SourcingSegment[] {
  let paths: number[][] = [[]];
  for (const axis of plan.split) {
    paths = paths.flatMap((path) => axis.groups.map((_, index) => [...path, index]));
  }
  return paths.filter((path) => !isExcluded(plan, path)).map((path) => segmentFor(base, plan.split, path));
}

/** The narrower slices of a full one, or none when every refine axis is already applied. */
export function childSegments(
  base: SourceSearchCriteria, plan: SourcingSegmentPlan, parent: SourcingSegment,
): SourcingSegment[] {
  const depth = parent.path.length - plan.split.length;
  const axis = plan.refine[depth];
  if (!axis) return [];
  const axes = [...plan.split, ...plan.refine];
  return axis.groups.map((_, index) => segmentFor(base, axes, [...parent.path, index]));
}

/**
 * A slice's durable batch name.
 *
 * Named by what it searches, not by a batch counter or the envelope, so a raised budget (a
 * new envelope) still recognizes every slice already searched and never buys it again.
 */
export function segmentBatchKey(input: {
  environment: string; campaignSlug: string; segment: SourcingSegment;
}): string {
  return ["sourcing", input.environment, input.campaignSlug, `seg-${input.segment.fingerprint.slice(0, 24)}`].join(":");
}

export type SegmentBatchRecord = {
  status: "in_progress" | "complete" | "stopped" | "failed";
  requestedCandidateCap: number;
  sourcedCount?: number;
} | null;

export type SegmentCursorResult =
  | { kind: "segment"; segment: SourcingSegment; batchKey: string; resume: boolean; searched: number }
  | { kind: "exhausted"; searched: number };

/** How many batch records the cursor reads at once. */
const LOOKUP_CHUNK = 25;

/**
 * The slice a background firing should work on.
 *
 * Walks the queue in order. Unfinished work comes first: an `in_progress` slice may hold a
 * paid provider run, and re-entering it is the only way to collect it. A finished slice is
 * stepped over, unless it came back full and a refine axis remains, in which case its
 * narrower children are walked in its place. The first slice never opened is fresh work.
 */
export async function resolveNextSegment(options: {
  environment: string;
  campaignSlug: string;
  criteria: SourceSearchCriteria;
  plan: SourcingSegmentPlan;
  lookup: (batchKey: string) => Promise<SegmentBatchRecord>;
}): Promise<SegmentCursorResult> {
  let searched = 0;
  const key = (segment: SourcingSegment) => segmentBatchKey({
    environment: options.environment, campaignSlug: options.campaignSlug, segment,
  });
  const walk = async (segments: SourcingSegment[]): Promise<SegmentCursorResult | null> => {
    for (let start = 0; start < segments.length; start += LOOKUP_CHUNK) {
      const chunk = segments.slice(start, start + LOOKUP_CHUNK);
      const records = await Promise.all(chunk.map((segment) => options.lookup(key(segment))));
      for (let index = 0; index < chunk.length; index += 1) {
        const segment = chunk[index]!;
        const record = records[index] ?? null;
        if (record === null) return { kind: "segment", segment, batchKey: key(segment), resume: false, searched };
        if (record.status === "in_progress") return { kind: "segment", segment, batchKey: key(segment), resume: true, searched };
        searched += 1;
        const full = record.requestedCandidateCap > 0 && (record.sourcedCount ?? 0) >= record.requestedCandidateCap;
        if (full) {
          const deeper = await walk(childSegments(options.criteria, options.plan, segment));
          if (deeper) return deeper;
        }
      }
    }
    return null;
  };
  if (options.plan.order === "breadth_first") return await breadthFirst();
  return await walk(topLevelSegments(options.criteria, options.plan)) ?? { kind: "exhausted", searched };

  /**
   * Level by level. A slice already in progress anywhere goes first, because it may hold a
   * paid provider run; otherwise the first never-opened slice in level order is next.
   */
  async function breadthFirst(): Promise<SegmentCursorResult> {
    let level = topLevelSegments(options.criteria, options.plan);
    let fresh: SourcingSegment | null = null;
    while (level.length > 0) {
      const next: SourcingSegment[] = [];
      for (let start = 0; start < level.length; start += LOOKUP_CHUNK) {
        const chunk = level.slice(start, start + LOOKUP_CHUNK);
        const records = await Promise.all(chunk.map((segment) => options.lookup(key(segment))));
        for (let index = 0; index < chunk.length; index += 1) {
          const segment = chunk[index]!;
          const record = records[index] ?? null;
          if (record === null) {
            fresh ??= segment;
            continue;
          }
          if (record.status === "in_progress") {
            return { kind: "segment", segment, batchKey: key(segment), resume: true, searched };
          }
          searched += 1;
          const full = record.requestedCandidateCap > 0 && (record.sourcedCount ?? 0) >= record.requestedCandidateCap;
          if (full) next.push(...childSegments(options.criteria, options.plan, segment));
        }
      }
      level = next;
    }
    return fresh === null
      ? { kind: "exhausted", searched }
      : { kind: "segment", segment: fresh, batchKey: key(fresh), resume: false, searched };
  }
}

/** One line per axis, for the approval summary a client reads. */
export function describeSegmentPlan(plan: SourcingSegmentPlan): string[] {
  const label = (field: string) => field.replaceAll("_", " ");
  const crossed = plan.split.reduce((count, axis) => count * axis.groups.length, 1);
  const skipped = (plan.exclude ?? []).length === 0 ? 0
    : crossed - plan.split.reduce<number[][]>((paths, axis) =>
      paths.flatMap((path) => axis.groups.map((_, index) => [...path, index])), [[]])
      .filter((path) => !isExcluded(plan, path)).length;
  const topLevel = crossed - skipped;
  return [
    `The search runs as ${topLevel} separate slices, each searched once:`,
    ...plan.split.map((axis) => `  by ${label(axis.field)}: ${axis.groups.map((group) => group.join(" / ")).join("; ")}`),
    ...plan.refine.map((axis) =>
      `  a slice that comes back full is searched again by ${label(axis.field)}: ${axis.groups.map((group) => group.join(" / ")).join("; ")}`),
    ...(plan.exclude ?? []).map((entry) =>
      `  never searched together: ${Object.entries(entry).map(([field, group]) => `${label(field)} ${group.join(" / ")}`).join(" with ")}`),
    ...(plan.order === "breadth_first"
      ? ["  every slice is searched once before any is narrowed, then each narrower level in turn"] : []),
  ];
}
