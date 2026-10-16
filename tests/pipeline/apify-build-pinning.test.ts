import { describe, expect, it } from "vitest";
import {
  ApifyBatchClient,
  ApifyProofError,
} from "../../pipeline/src/providers/apify";
import { apifyContractDrift } from "../../pipeline/src/reviewed-apify-contracts";

it("rejects an unreviewed Actor from live contract auditing", () => {
  expect(apifyContractDrift("unreviewed/email-verifier", "unknown-build", {}, {}))
    .toContain("reviewed_contract_missing");
});

/**
 * Starting exactly the build the campaign approved.
 *
 * The first live run failed because the immutable build id was sent in the run API's `build`
 * parameter, which takes a tag or a version number instead. The correction must not become a
 * loosening: the immutable id stays the thing that is approved and stored, and it is resolved
 * to a version number through free metadata immediately before dispatch, with the started run
 * checked back against it. `latest` is never a substitute, because a tag moves and a build id
 * does not.
 */

const APPROVED_BUILD = "0FRSVh6S4FR2DmRcR";
const APPROVED_VERSION = "0.0.56";
const ACTOR = "code_crafter/leads-finder";
const ACTOR_ID = "IoSHqwTR9YGhzccez";

type Call = { url: string; method: string };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Answers metadata reads, then the run calls, recording everything it was asked. */
function transport(options: {
  calls: Call[];
  build?: Record<string, unknown>;
  actorId?: string;
  runBuildId?: string | null;
  runStatus?: string;
  startStatus?: number;
} = { calls: [] }) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    const method = init.method ?? "GET";
    options.calls.push({ url, method });
    if (url.includes("/actor-builds/")) {
      return json({ data: {
        id: APPROVED_BUILD, status: "SUCCEEDED",
        buildNumber: APPROVED_VERSION, actId: ACTOR_ID,
        ...(options.build ?? {}),
      } });
    }
    if (url.includes("/acts/") && !url.includes("/runs")) {
      return json({ data: { id: options.actorId ?? ACTOR_ID } });
    }
    if (method === "POST") {
      if (options.startStatus && options.startStatus !== 200) {
        return json({ error: { message: "refused" } }, options.startStatus);
      }
      const buildId = options.runBuildId === undefined ? APPROVED_BUILD : options.runBuildId;
      return json({ data: {
        id: "run-1", status: options.runStatus ?? "RUNNING", defaultDatasetId: "dataset-1",
        ...(buildId === null ? {} : { buildId }),
      } });
    }
    if (url.includes("/datasets/")) return json([{ id: "candidate-1" }]);
    // Polling a started run.
    const buildId = options.runBuildId === undefined ? APPROVED_BUILD : options.runBuildId;
    return json({ data: {
      id: "run-1", status: "SUCCEEDED", defaultDatasetId: "dataset-1",
      usageTotalUsd: 0.02, stats: { outputItems: 1 },
      ...(buildId === null ? {} : { buildId }),
    } });
  };
}

function batchClient(options: Parameters<typeof transport>[0]): ApifyBatchClient {
  return new ApifyBatchClient({
    apiToken: "fake-token", timeoutMs: 5_000, contractAudit: "skip_for_test",
    transport: transport(options),
  });
}

async function start(client: ApifyBatchClient) {
  return await client.startActorRun({
    actorId: ACTOR, buildId: APPROVED_BUILD,
    actorInput: { fetch_count: 3 }, costCapMicroUsd: 500_000,
  });
}

describe("the approved build is the source of truth", () => {
  it("computes the full charge from settled pay-per-event counts", async () => {
    const client = new ApifyBatchClient({
      apiToken: "fake-token", timeoutMs: 5_000,
      transport: async () => json({ data: {
        id: "run-1", status: "SUCCEEDED", defaultDatasetId: "dataset-1", buildId: APPROVED_BUILD,
        usageTotalUsd: 0.02,
        chargedEventCounts: { "apify-actor-start": 1, "lead-fetched": 100 },
        pricingInfo: { pricingModel: "PAY_PER_EVENT", pricingPerEvent: { actorChargeEvents: {
          "apify-actor-start": { eventPriceUsd: 0.02, isOneTimeEvent: true },
          "lead-fetched": { eventPriceUsd: 0.002, isPrimaryEvent: true },
        } } },
      } }),
    });
    expect(await client.pollActorRun("run-1")).toMatchObject({
      actualCostMicroUsd: 20_000,
      payPerEventBilling: {
        primaryEventCount: 100, oneTimeEventsSettled: true, billedCostMicroUsd: 220_000,
      },
    });
  });

  it("blocks a paid start when public Actor metadata no longer matches the reviewed contract", async () => {
    const calls: Call[] = [];
    const client = new ApifyBatchClient({
      apiToken: "fake-token", timeoutMs: 5_000,
      transport: transport({ calls }),
    });
    await expect(start(client)).rejects.toMatchObject({ code: "apify_contract_drift" });
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("is what the caller supplies, and is returned alongside the run", async () => {
    const calls: Call[] = [];
    const started = await start(batchClient({ calls }));
    expect(started.approvedBuildId).toBe(APPROVED_BUILD);
    expect(started.buildId).toBe(APPROVED_BUILD);
  });

  it("resolves that id to the version number the run API accepts", async () => {
    const calls: Call[] = [];
    await start(batchClient({ calls }));
    const post = calls.find((call) => call.method === "POST");
    expect(post?.url).toContain(`build=${APPROVED_VERSION}`);
  });

  it("never sends the immutable id in the run request", async () => {
    // Sending the id is exactly what the live API refused.
    const calls: Call[] = [];
    await start(batchClient({ calls }));
    const post = calls.find((call) => call.method === "POST");
    expect(post?.url).not.toContain(APPROVED_BUILD);
  });

  it("never falls back to a moving tag", async () => {
    const calls: Call[] = [];
    await start(batchClient({ calls }));
    for (const call of calls) {
      expect(call.url).not.toContain("build=latest");
      expect(call.url).not.toContain("build=beta");
    }
  });

  it("reads the build's metadata before starting anything", async () => {
    const calls: Call[] = [];
    await start(batchClient({ calls }));
    const buildRead = calls.findIndex((call) => call.url.includes("/actor-builds/"));
    const post = calls.findIndex((call) => call.method === "POST");
    expect(buildRead).toBeGreaterThanOrEqual(0);
    expect(buildRead).toBeLessThan(post);
  });
});

describe("a resolution that does not name the approved build is refused", () => {
  async function expectRefusal(options: Parameters<typeof transport>[0], code: string) {
    await expect(start(batchClient(options))).rejects.toMatchObject({ code });
  }

  it("refuses when the metadata describes a different build", async () => {
    await expectRefusal({ calls: [], build: { id: "some-other-build" } }, "apify_build_identity_mismatch");
  });

  it("refuses a build that did not build successfully", async () => {
    await expectRefusal({ calls: [], build: { status: "FAILED" } }, "apify_build_not_successful");
  });

  it("refuses a reference that is a tag rather than a version", async () => {
    // A tag would run whatever it currently points at, which is not a pin.
    await expectRefusal({ calls: [], build: { buildNumber: "latest" } }, "apify_build_reference_invalid");
    await expectRefusal({ calls: [], build: { buildNumber: "" } }, "apify_build_reference_invalid");
    await expectRefusal({ calls: [], build: { buildNumber: "0.0" } }, "apify_build_reference_invalid");
  });

  it("refuses a build belonging to a different Actor", async () => {
    // Otherwise a build id from elsewhere would resolve to a version and run other code.
    await expectRefusal({ calls: [], build: { actId: "someone-elses-actor" } }, "apify_build_actor_mismatch");
  });

  it("starts nothing when the resolution is refused", async () => {
    const calls: Call[] = [];
    await expect(start(batchClient({ calls, build: { status: "FAILED" } }))).rejects.toBeInstanceOf(ApifyProofError);
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });
});

describe("a started run reporting a different build is refused", () => {
  it("refuses when the run names another build", async () => {
    await expect(start(batchClient({ calls: [], runBuildId: "a-different-build" })))
      .rejects.toMatchObject({ code: "apify_build_identity_mismatch" });
  });

  it("accepts a run that has not stated its build yet, and checks later", async () => {
    // Silence is neither agreement nor disagreement; only a stated, different build is a refusal.
    const started = await start(batchClient({ calls: [], runBuildId: null }));
    expect(started.buildId).toBeNull();
    expect(started.approvedBuildId).toBe(APPROVED_BUILD);
  });

  it("refuses a reattached run that turns out to be another build", async () => {
    const client = batchClient({ calls: [] });
    expect(() => client.assertRunBuild(APPROVED_BUILD, "a-different-build")).toThrow(ApifyProofError);
    expect(() => client.assertRunBuild(APPROVED_BUILD, APPROVED_BUILD)).not.toThrow();
    expect(() => client.assertRunBuild(APPROVED_BUILD, null)).not.toThrow();
  });
});

describe("every approved Actor uses the same mechanism", () => {
  const APPROVED = [
    ["code_crafter/leads-finder", "0FRSVh6S4FR2DmRcR", "0.0.56"],
    ["harvestapi/linkedin-profile-scraper", "e4ZOkNXYXUbMX2OSY", "0.0.135"],
    ["harvestapi/linkedin-profile-scraper", "l3fbMVhbU5KRCfDjn", "0.1.3"],
    ["account56/email-verifier", "65hd7pro94QewYDPa", "0.0.25"],
  ] as const;

  it("resolves and pins each one the same way", async () => {
    for (const [actorId, buildId, version] of APPROVED) {
      const calls: Call[] = [];
      const client = new ApifyBatchClient({
        apiToken: "fake-token", timeoutMs: 5_000, contractAudit: "skip_for_test",
        transport: async (url: string, init: RequestInit) => {
          const method = init.method ?? "GET";
          calls.push({ url, method });
          if (url.includes("/actor-builds/")) {
            return json({ data: { id: buildId, status: "SUCCEEDED", buildNumber: version, actId: "the-actor" } });
          }
          if (url.includes("/acts/") && !url.includes("/runs")) return json({ data: { id: "the-actor" } });
          return json({ data: { id: "run-1", status: "RUNNING", defaultDatasetId: "d", buildId } });
        },
      });
      const started = await client.startActorRun({
        actorId, buildId, actorInput: {}, costCapMicroUsd: 500_000,
      });
      expect(started.approvedBuildId).toBe(buildId);
      const post = calls.find((call) => call.method === "POST");
      expect(post?.url).toContain(`build=${version}`);
      expect(post?.url).not.toContain(buildId);
      expect(post?.url).not.toContain("latest");
    }
  });

  it("refuses any of them if the run comes back as another build", async () => {
    for (const [actorId, buildId, version] of APPROVED) {
      const client = new ApifyBatchClient({
        apiToken: "fake-token", timeoutMs: 5_000, contractAudit: "skip_for_test",
        transport: async (url: string, init: RequestInit) => {
          if (url.includes("/actor-builds/")) {
            return json({ data: { id: buildId, status: "SUCCEEDED", buildNumber: version, actId: "the-actor" } });
          }
          if (url.includes("/acts/") && !(init.method === "POST")) return json({ data: { id: "the-actor" } });
          return json({ data: { id: "run-1", status: "RUNNING", defaultDatasetId: "d", buildId: "wrong-build" } });
        },
      });
      await expect(client.startActorRun({ actorId, buildId, actorInput: {}, costCapMicroUsd: 500_000 }))
        .rejects.toMatchObject({ code: "apify_build_identity_mismatch" });
    }
  });
});

describe("pay-per-event billing evidence", () => {
  it("reads primary and one-time event progress from a completed run", async () => {
    const client = new ApifyBatchClient({
      apiToken: "fake-token", timeoutMs: 5_000,
      contractAudit: "skip_for_test",
      transport: async () => json({ data: {
        id: "run-1", status: "SUCCEEDED", defaultDatasetId: "dataset-1",
        buildId: APPROVED_BUILD, usageTotalUsd: 0.0059,
        chargedEventCounts: { "actor-start": 1, email: 3 },
        pricingInfo: {
          pricingModel: "PAY_PER_EVENT",
          pricingPerEvent: { actorChargeEvents: {
            "actor-start": { eventPriceUsd: 0.0005, isOneTimeEvent: true },
            email: { eventPriceUsd: 0.0018, isPrimaryEvent: true },
          } },
        },
      } }),
    });
    const run = await client.pollActorRun("run-1");
    expect(run.actualCostMicroUsd).toBe(5_900);
    expect(run.payPerEventBilling).toEqual({
      primaryEventCount: 3,
      harvestProfileEventCount: 0,
      oneTimeEventsSettled: true,
      billedCostMicroUsd: 5_900,
    });
  });
});
