import { describe, expect, it } from "vitest";
import {
  assertBackgroundUploadApproved,
  buildBackgroundUploadApproval,
  evaluateBackgroundUploadApproval,
  type BackgroundUploadScope,
} from "../../pipeline/src/background-upload-approval";

const scope: BackgroundUploadScope = {
  campaignSlug: "fixture-campaign",
  environment: "production",
  sourceEnvelopeSha256: "a".repeat(64),
  instantlyCampaignId: "123e4567-e89b-42d3-a456-426614174000",
  maxUploads: 100,
  maxSourceLeads: 100,
};

describe("unattended lead-upload approval", () => {
  const record = buildBackgroundUploadApproval({
    scope, approvalStatement: "Upload qualified leads to the paused campaign, up to 100.",
    approvedAt: new Date("2026-09-24T00:00:00Z"),
  });

  it("requires its own exact approval, separate from sourcing", () => {
    expect(evaluateBackgroundUploadApproval(scope, null)).toEqual({ status: "missing" });
    expect(assertBackgroundUploadApproved(scope, record)).toEqual(record);
  });

  it("invalidates changes to campaign, environment, source search, Instantly target, or upload count", () => {
    for (const change of [
      { campaignSlug: "other" }, { environment: "development" as const },
      { sourceEnvelopeSha256: "b".repeat(64) },
      { instantlyCampaignId: "123e4567-e89b-42d3-a456-426614174001" },
      { maxUploads: 99 },
    ]) {
      expect(evaluateBackgroundUploadApproval({ ...scope, ...change }, record)).toEqual({ status: "stale" });
    }
  });

  it("refuses malformed or broadened records and impossible limits", () => {
    expect(evaluateBackgroundUploadApproval(scope, { ...record, extra: true })).toEqual({ status: "ambiguous" });
    expect(evaluateBackgroundUploadApproval(scope, { ...record, approval_statement: " " })).toEqual({ status: "ambiguous" });
    expect(() => buildBackgroundUploadApproval({
      scope: { ...scope, maxUploads: 101 }, approvalStatement: "yes", approvedAt: new Date(),
    })).toThrow("upload_scope_invalid");
    expect(() => buildBackgroundUploadApproval({
      scope, approvalStatement: " ", approvedAt: new Date(),
    })).toThrow("upload_approval_statement_missing");
  });
});
