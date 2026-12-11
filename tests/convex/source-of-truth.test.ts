import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");

describe("Convex source-of-truth guardrails", () => {
  it("keeps runtime code only in /convex and leaves skill assets as documentation", () => {
    const assetDir = resolve(root, "skills/lead-tracking-db/assets/convex");
    expect(readdirSync(assetDir).sort()).toEqual(["README.md"]);
    const assetReadme = readFileSync(resolve(assetDir, "README.md"), "utf8");
    expect(assetReadme).toContain("/convex");
    expect(assetReadme).toContain("authoritative");
  });

  it("keeps domain functions internal and limits the public boundary to the simple pipeline", () => {
    const runtimeFiles = readdirSync(resolve(root, "convex")).filter((name) => name.endsWith(".ts"));
    const domainRuntime = runtimeFiles.filter((name) => name !== "pipeline.ts")
      .map((name) => readFileSync(resolve(root, "convex", name), "utf8")).join("\n");
    const pipelineBoundary = readFileSync(resolve(root, "convex/pipeline.ts"), "utf8");
    expect(domainRuntime).not.toMatch(/\bexport const \w+\s*=\s*(query|mutation|action)\s*\(/);
    const publicFunctions = [...pipelineBoundary.matchAll(/\bexport const (\w+)\s*=\s*(query|mutation)\s*\(/g)]
      .map((match) => match[1]).sort();
    // This list is the whole service-token surface, pinned deliberately: every addition is
    // one named bounded operation, and the sourcing ones below buy the ability to record
    // sourcing progress and nothing that could upload, activate, or send.
    // `recordInfrastructureState` buys the ability
    // to write down what Inbox Insiders and Instantly currently report about a campaign's
    // domains and mailboxes — an observation the launch review reads, carrying no approval and
    // no path to the sequencer.
    expect(publicFunctions).toEqual([
      "advanceSourcingBatch",
      "applySourcingEmployment",
      "applySourcingQualification",
      "completeLeadUpload",
      "completeProviderRequest",
      "fail",
      "failProviderRequest",
      "findSourcedPeople",
      "finish",
      "getLeadUploadCandidate",
      "getProviderRequest",
      "getSourcingBatch",
      "importSourcedCandidates",
      "ingestSourcingVerifications",
      "listEligibleLeadUploads",
      "listHeldCandidates",
      "listSourcedCandidateIds",
      "markLeadUploadAttempted",
      "markLeadUploadNeedsReview",
      "markProviderRequestAttempted",
      "markProviderRequestNeedsReview",
      "openSourcingBatch",
      "prepareLeadUpload",
      "prepareProviderRequest",
      "reconcileCompletedApifyCost",
      "recordInfrastructureState",
      "recordInstantlyCampaign",
      "recordProviderRequestExternalRun",
      "recoverLeadUpload",
      "sourcingAllowance",
      "start",
      "status",
      "syncBackgroundUploadApproval",
      "syncSourcingEnvelope",
    ]);
    // No sourcing operation may touch a sequencer or grant a send. If one ever does, the
    // name will appear here and this fails.
    expect(publicFunctions.filter((name) => /upload|activat|send/i.test(name)).sort()).toEqual([
      "completeLeadUpload",
      "getLeadUploadCandidate",
      "listEligibleLeadUploads",
      "markLeadUploadAttempted",
      "markLeadUploadNeedsReview",
      "prepareLeadUpload",
      "recoverLeadUpload",
      "syncBackgroundUploadApproval",
    ]);
    expect(pipelineBoundary).toContain("requireServiceToken");
    expect(pipelineBoundary).not.toMatch(/APIFY_API|INSTANTLY_API|\bfetch\s*\(|workflowJobs|operations/);
    expect(pipelineBoundary).not.toMatch(/ctx\.db\.(?:query|insert)\("providerRuns"/);
    const runtime = `${domainRuntime}\n${pipelineBoundary}`;
    expect(runtime).toContain("internalMutation");
    expect(runtime).toContain("internalQuery");
    const readme = readFileSync(resolve(root, "convex/README.md"), "utf8");
    expect(readme).toContain("token-authenticated");
    expect(readme).toContain("internal");
  });

  it("keeps readiness scans bounded and deployment-scoped selection documented", () => {
    // The readiness scan lives in the shared reader, so the bound is asserted where the scan
    // actually is.
    const readiness = readFileSync(resolve(root, "convex/lib/readiness.ts"), "utf8");
    expect(readiness).toContain(".take(501)");
    const reports = readFileSync(resolve(root, "convex/reports.ts"), "utf8");
    expect(reports).toContain(".take(367)");
    const readme = readFileSync(resolve(root, "convex/README.md"), "utf8");
    expect(readme).toContain("deployment-scoped `CONVEX_DEPLOY_KEY`");
    expect(readme).toMatch(/never target production/i);
  });

  it("keeps the generalized control plane and model-vendor coupling out of V1", () => {
    const schema = readFileSync(resolve(root, "convex/schema.ts"), "utf8");
    const runtimeFiles = readdirSync(resolve(root, "convex"));
    expect(runtimeFiles).not.toEqual(expect.arrayContaining([
      "approvals.ts", "jobs.ts", "operations.ts",
    ]));
    for (const table of ["approvals", "approvalUses", "approvalRevocations", "workflowJobs", "operations"]) {
      expect(schema).not.toContain(`${table}: defineTable`);
    }
    expect(schema).not.toContain('v.literal("claude")');
    expect(schema).toContain("funnelEvents: defineTable");
    expect(schema).toContain("leadOutcomes: defineTable");
    expect(schema).toContain("campaignFunnelStats: defineTable");
    const packageJson = readFileSync(resolve(root, "package.json"), "utf8");
    expect(packageJson).not.toMatch(/test:runner|typecheck:runner/);
  });
});
