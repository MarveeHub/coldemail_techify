import { describe, expect, it } from "vitest";
import { documentFingerprint } from "../../pipeline/src/sourcing-envelope";
import {
  childSegments,
  parseReviewedSourcingCriteria,
  resolveNextSegment,
  reviewedCriteriaDocument,
  segmentBatchKey,
  topLevelSegments,
  type SegmentBatchRecord,
} from "../../pipeline/src/sourcing-segments";

/**
 * The distinct-query queue.
 *
 * The lead finder cannot page, so every batch must ask a question no earlier batch asked.
 * These tests are the record that slices are disjoint, ordered, bound by the approval digest,
 * and walked so that finished work is never bought again and unfinished work is resumed.
 */

const BASE = {
  contact_job_title: ["Owner", "Founder", "Co-Founder", "CEO"],
  contact_location: ["united states"],
  company_industry: ["marketing & advertising"],
  size: ["1-10", "11-20", "21-50"],
};

const PARTITIONS = {
  split: [
    { field: "contact_job_title", groups: [["Owner"], ["Founder", "Co-Founder"], ["CEO"]] },
    { field: "contact_location", groups: [["california, us"], ["texas, us", "vermont, us"]] },
  ],
  refine: [
    { field: "size", groups: [["1-10"], ["11-20"], ["21-50"]] },
  ],
};

function reviewed() {
  return parseReviewedSourcingCriteria({ ...BASE, partitions: PARTITIONS });
}

function code(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return String((error as { code?: unknown }).code ?? "");
  }
  throw new Error("expected a refusal");
}

describe("the slice plan", () => {
  it("leaves a criteria document without slices exactly as it was", () => {
    const legacy = parseReviewedSourcingCriteria(BASE);
    expect(legacy.plan).toBeNull();
    expect(documentFingerprint(reviewedCriteriaDocument(legacy))).toBe(documentFingerprint(BASE));
  });

  it("binds the slice plan into the approved digest", () => {
    const planned = reviewed();
    expect(documentFingerprint(reviewedCriteriaDocument(planned))).not.toBe(documentFingerprint(BASE));
    const reordered = parseReviewedSourcingCriteria({
      ...BASE,
      partitions: { ...PARTITIONS, split: [PARTITIONS.split[1], PARTITIONS.split[0]] },
    });
    expect(documentFingerprint(reviewedCriteriaDocument(reordered)))
      .not.toBe(documentFingerprint(reviewedCriteriaDocument(planned)));
  });

  it("refuses slices that overlap, widen, drop part of the audience, or invent a filter", () => {
    const withSplit = (split: unknown[]) => () => parseReviewedSourcingCriteria({ ...BASE, partitions: { split } });
    expect(code(withSplit([{ field: "contact_job_title", groups: [["Owner", "CEO"], ["CEO", "Founder", "Co-Founder"]] }])))
      .toBe("sourcing_segments_invalid");
    expect(code(withSplit([{ field: "contact_job_title", groups: [["Owner", "Founder"], ["Co-Founder", "CEO", "President"]] }])))
      .toBe("sourcing_segments_invalid");
    expect(code(withSplit([{ field: "contact_job_title", groups: [["Owner"], ["Founder"]] }])))
      .toBe("sourcing_segments_invalid");
    expect(code(withSplit([{ field: "contact_location", groups: [["california, us"], ["ontario, canada"]] }])))
      .toBe("sourcing_segments_invalid");
    expect(code(withSplit([{ field: "seniority_level", groups: [["owner"], ["founder"]] }])))
      .toBe("sourcing_segments_invalid");
    expect(code(withSplit([{ field: "size", groups: [["1-10"], ["11-20", "21-50", "not-a-size"]] }])))
      .toBe("source_criteria_enum_invalid");
    expect(code(withSplit([
      { field: "size", groups: [["1-10"], ["11-20", "21-50"]] },
      { field: "size", groups: [["1-10", "11-20"], ["21-50"]] },
    ]))).toBe("sourcing_segments_invalid");
    expect(code(() => parseReviewedSourcingCriteria({ ...BASE, partitions: { split: [], extra: 1 } })))
      .toBe("sourcing_segments_invalid");
  });

  it("crosses split axes in order, first axis outermost, each slice a disjoint query", () => {
    const { criteria, plan } = reviewed();
    const slices = topLevelSegments(criteria, plan!);
    expect(slices.map((slice) => [slice.criteria.contact_job_title, slice.criteria.contact_location])).toEqual([
      [["Owner"], ["california, us"]],
      [["Owner"], ["texas, us", "vermont, us"]],
      [["Founder", "Co-Founder"], ["california, us"]],
      [["Founder", "Co-Founder"], ["texas, us", "vermont, us"]],
      [["CEO"], ["california, us"]],
      [["CEO"], ["texas, us", "vermont, us"]],
    ]);
    // Everything the slice does not split is the approved base filter, unchanged.
    for (const slice of slices) {
      expect(slice.criteria.company_industry).toEqual(BASE.company_industry);
      expect(slice.criteria.size).toEqual(BASE.size);
    }
    expect(new Set(slices.map((slice) => slice.fingerprint)).size).toBe(slices.length);
    const children = childSegments(criteria, plan!, slices[0]!);
    expect(children.map((child) => child.criteria.size)).toEqual([["1-10"], ["11-20"], ["21-50"]]);
    expect(childSegments(criteria, plan!, children[0]!)).toEqual([]);
  });

  it("names a slice by what it searches, not by envelope or batch number", () => {
    const { criteria, plan } = reviewed();
    const [first] = topLevelSegments(criteria, plan!);
    const key = segmentBatchKey({ environment: "production", campaignSlug: "acme", segment: first! });
    expect(key).toBe(`sourcing:production:acme:seg-${first!.fingerprint.slice(0, 24)}`);
    expect(key).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
  });
});

describe("the slice cursor", () => {
  const { criteria, plan } = reviewed();
  const slices = topLevelSegments(criteria, plan!);
  const keyOf = (index: number) => segmentBatchKey({ environment: "production", campaignSlug: "acme", segment: slices[index]! });
  const cursor = (records: Record<string, SegmentBatchRecord>) => resolveNextSegment({
    environment: "production", campaignSlug: "acme", criteria, plan: plan!,
    lookup: async (batchKey) => records[batchKey] ?? null,
  });
  const done = (sourcedCount: number): SegmentBatchRecord => ({ status: "complete", requestedCandidateCap: 100, sourcedCount });

  it("starts with the first slice", async () => {
    const next = await cursor({});
    expect(next).toMatchObject({ kind: "segment", resume: false, batchKey: keyOf(0), searched: 0 });
  });

  it("steps over finished slices and resumes one still in progress", async () => {
    const next = await cursor({
      [keyOf(0)]: done(40),
      [keyOf(1)]: { status: "stopped", requestedCandidateCap: 100, sourcedCount: 0 },
      [keyOf(2)]: { status: "in_progress", requestedCandidateCap: 100 },
    });
    expect(next).toMatchObject({ kind: "segment", resume: true, batchKey: keyOf(2), searched: 2 });
  });

  it("searches a full slice again as narrower children before moving on", async () => {
    const children = childSegments(criteria, plan!, slices[0]!);
    const childKey = (index: number) => segmentBatchKey({ environment: "production", campaignSlug: "acme", segment: children[index]! });
    const first = await cursor({ [keyOf(0)]: done(100) });
    expect(first).toMatchObject({ kind: "segment", resume: false, batchKey: childKey(0) });
    const afterChildren = await cursor({
      [keyOf(0)]: done(100), [childKey(0)]: done(12), [childKey(1)]: done(100), [childKey(2)]: done(3),
    });
    // The full child has no refine axis left, so the cursor moves to the next top slice.
    expect(afterChildren).toMatchObject({ kind: "segment", resume: false, batchKey: keyOf(1), searched: 4 });
  });

  it("reports the queue exhausted when every slice is finished", async () => {
    const records = Object.fromEntries(slices.map((_, index) => [keyOf(index), done(10)]));
    expect(await cursor(records)).toEqual({ kind: "exhausted", searched: slices.length });
  });
});

describe("breadth-first order and excluded combinations", () => {
  const plan = (extra: Record<string, unknown>) =>
    parseReviewedSourcingCriteria({ ...BASE, partitions: { ...PARTITIONS, ...extra } });
  const done = (sourcedCount: number): SegmentBatchRecord => ({ status: "complete", requestedCandidateCap: 100, sourcedCount });

  it("leaves the slices' identities unchanged, so nothing already searched is bought again", () => {
    const before = topLevelSegments(reviewed().criteria, reviewed().plan!).map((slice) => slice.fingerprint);
    const { criteria, plan: ordered } = plan({ order: "breadth_first" });
    expect(topLevelSegments(criteria, ordered!).map((slice) => slice.fingerprint)).toEqual(before);
  });

  it("searches every top slice before narrowing a full one, and resumes work in progress first", async () => {
    const { criteria, plan: ordered } = plan({ order: "breadth_first" });
    const slices = topLevelSegments(criteria, ordered!);
    const key = (segment: (typeof slices)[number]) => segmentBatchKey({ environment: "production", campaignSlug: "acme", segment });
    const children = childSegments(criteria, ordered!, slices[0]!);
    const cursor = (records: Record<string, SegmentBatchRecord>) => resolveNextSegment({
      environment: "production", campaignSlug: "acme", criteria, plan: ordered!,
      lookup: async (batchKey) => records[batchKey] ?? null,
    });
    // The first slice came back full, but the second top slice comes before its children.
    expect(await cursor({ [key(slices[0]!)]: done(100) })).toMatchObject({ resume: false, batchKey: key(slices[1]!) });
    const allTop = Object.fromEntries(slices.map((segment, index) => [key(segment), done(index === 0 ? 100 : 5)]));
    expect(await cursor(allTop)).toMatchObject({ resume: false, batchKey: key(children[0]!) });
    // A narrower slice already in progress is resumed before any fresh top slice.
    expect(await cursor({ [key(slices[0]!)]: done(100), [key(children[1]!)]: { status: "in_progress", requestedCandidateCap: 100 } }))
      .toMatchObject({ resume: true, batchKey: key(children[1]!) });
  });

  it("never searches an excluded combination", () => {
    const { criteria, plan: trimmed } = plan({ exclude: [{ contact_job_title: ["CEO"], contact_location: ["california, us"] }] });
    const slices = topLevelSegments(criteria, trimmed!);
    expect(slices).toHaveLength(5);
    expect(slices.some((slice) => slice.criteria.contact_job_title?.includes("CEO")
      && slice.criteria.contact_location?.includes("california, us"))).toBe(false);
  });

  it("refuses an exclusion that is not a whole group of a split axis, and an unknown order", () => {
    expect(code(() => plan({ exclude: [{ contact_job_title: ["Founder"], contact_location: ["california, us"] }] })))
      .toBe("sourcing_segments_invalid");
    expect(code(() => plan({ exclude: [{ size: ["1-10"], contact_location: ["california, us"] }] }))).toBe("sourcing_segments_invalid");
    expect(code(() => plan({ order: "random" }))).toBe("sourcing_segments_invalid");
  });
});
