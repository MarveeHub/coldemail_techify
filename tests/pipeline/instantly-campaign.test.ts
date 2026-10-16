import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  buildDesiredInstantlyCampaign,
  formatInstantlyEmailBody,
  instantlyDaysToSemanticWeekdays,
  loadDesiredInstantlyCampaign,
  reconcileInstantlyCampaign,
  type DesiredInstantlyCampaign,
} from "../../pipeline/src/instantly-campaign-preparation";
import type { InstantlyMailboxReconciliation } from "../../pipeline/src/instantly-reconciliation";
import {
  InstantlyPausedCampaignClient,
  InstantlyProviderError,
  type InstantlyTransport,
} from "../../pipeline/src/providers/instantly";
import { loadTestCampaign, TEST_CAMPAIGN_DIRECTORY } from "../fixtures/campaign";

const CAMPAIGN_ID = "019e2da1-4cac-7c45-9b07-5fe66e4e2d28";
const CAPTURED_CAMPAIGN_FIXTURE = "tests/fixtures/instantly/campaign-paused-two-variants.json";

type CapturedCampaign = Record<string, unknown> & {
  id: string;
  campaign_schedule: {
    schedules: Array<{ days: DesiredInstantlyCampaign["campaign_schedule"]["schedules"][number]["days"] }>;
  };
  sequences: Array<{ steps: Array<{ variants: Array<Record<string, unknown>> }> }>;
  email_list: string[];
  auto_variant_select?: unknown;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function rawCampaign(desired: DesiredInstantlyCampaign, status = 2, overrides: Record<string, unknown> = {}) {
  return {
    id: CAMPAIGN_ID,
    name: desired.name,
    status,
    campaign_schedule: desired.campaign_schedule,
    sequences: desired.sequences,
    email_list: desired.email_list,
    text_only: desired.text_only,
    first_email_text_only: desired.first_email_text_only,
    stop_on_reply: desired.stop_on_reply,
    link_tracking: desired.link_tracking,
    open_tracking: desired.open_tracking,
    auto_variant_select: desired.auto_variant_select,
    allow_risky_contacts: desired.allow_risky_contacts,
    disable_bounce_protect: desired.disable_bounce_protect,
    ...overrides,
  };
}

async function capturedCampaign(desired: DesiredInstantlyCampaign): Promise<CapturedCampaign> {
  const captured = JSON.parse(await readFile(CAPTURED_CAMPAIGN_FIXTURE, "utf8")) as CapturedCampaign;
  captured.email_list = desired.email_list;
  return captured;
}

function setMondayToFriday(campaign: CapturedCampaign): CapturedCampaign {
  campaign.campaign_schedule.schedules[0].days = {
    "0": false,
    "1": true,
    "2": true,
    "3": true,
    "4": true,
    "5": true,
    "6": false,
  };
  return campaign;
}

function healthyMailboxes(expectedCount = 4): InstantlyMailboxReconciliation {
  return {
    setMatches: true, healthMatches: true, expectedCount, observedApprovedCount: expectedCount,
    ignoredWorkspaceAccountCount: 0, missing: [], unexpectedOnApprovedDomains: [], duplicates: [],
    mainDomainSenders: [], inactive: [], setupPending: [], connectionErrors: [], warmupInactive: [],
    statusMessages: [], byDomain: {},
  };
}

describe("Instantly desired paused campaign", () => {
  it("builds the canonical two-step Central-time campaign with safe settings", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    const schema = JSON.parse(await readFile(`${TEST_CAMPAIGN_DIRECTORY}/ab-testing/ab-schema.json`, "utf8"));
    const selected = schema.variants.filter((variant: { enabled_for_launch: boolean }) => variant.enabled_for_launch);
    expect(desired.name).toBe("example-campaign");
    expect(desired.sequences[0].steps).toHaveLength(2);
    expect(desired.sequences[0].steps.map((step) => step.delay)).toEqual([3, 0]);
    expect(desired.sequences[0].steps.map((step) => step.variants[0].subject)).toEqual(["operations question", "operations question"]);
    expect(desired.sequences[0].steps.every((step) => step.variants.length === 2 && step.variants.every((variant) => !variant.v_disabled))).toBe(true);
    expect(selected.map((variant: { variant_id: string }) => variant.variant_id)).toEqual(["pitch-workload-v1", "nudge-decision-v1"]);
    expect(desired.sequences[0].steps[0].variants[1].body).toBe(formatInstantlyEmailBody(selected[0].body));
    expect(desired.sequences[0].steps[1].variants[1].body).toBe(formatInstantlyEmailBody(selected[1].body));
    expect(desired.sequences[0].steps.flatMap((step) => step.variants).every((variant) => variant.subject.trim() && variant.body.trim())).toBe(true);
    expect(desired.campaign_schedule.schedules[0]).toMatchObject({
      timing: { from: "09:00", to: "17:00" }, timezone: "America/Chicago",
      days: { "0": false, "1": true, "2": true, "3": true, "4": true, "5": true, "6": false },
    });
    expect(instantlyDaysToSemanticWeekdays(desired.campaign_schedule.schedules[0].days)).toEqual({
      sunday: false, monday: true, tuesday: true, wednesday: true,
      thursday: true, friday: true, saturday: false,
    });
    expect(desired.email_list).toHaveLength(4);
    expect(desired).toMatchObject({
      text_only: true, first_email_text_only: true, stop_on_reply: true,
      open_tracking: false, link_tracking: false, auto_variant_select: null,
      allow_risky_contacts: false, disable_bounce_protect: false,
    });
    expect(desired).not.toHaveProperty("status");
  });

  it("formats bodies for Instantly without collapsing paragraph spacing", () => {
    expect(formatInstantlyEmailBody("First line\n\nSecond line\nstill second")).toBe(
      "<div>First line</div>\n<div><br /></div><div>Second line still second</div>",
    );
    expect(formatInstantlyEmailBody("Hello <script>alert(\"x\")</script>\n\nHi {{company}} and {{first_name}}")).toBe(
      "<div>Hello &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</div>\n<div><br /></div><div>Hi {{companyName}} and {{firstName}}</div>",
    );
    expect(formatInstantlyEmailBody("{{icebreaker}} First question? Second sentence.")).toBe(
      "<div>{{icebreaker}}</div>\n<div><br /></div><div>First question?</div>\n<div><br /></div><div>Second sentence.</div>",
    );
  });

  it("fails when a rendered merge variable loses its literal fallback", async () => {
    const config = await loadTestCampaign();
    const [markdown, variableJson, abJson] = await Promise.all([
      readFile(config.references.sequence, "utf8"), readFile(config.references.variable_contract, "utf8"),
      readFile(config.references.ab_schema, "utf8"),
    ]);
    const variables = JSON.parse(variableJson);
    variables.variables.personalization.fallback.value = "";
    expect(() => buildDesiredInstantlyCampaign(config, markdown, variables, JSON.parse(abJson))).toThrow("requires a nonblank literal fallback");
  });

  it("fails closed when a configured A/B step has zero or multiple selected B variants", async () => {
    const config = await loadTestCampaign();
    const [markdown, variableJson, abJson] = await Promise.all([
      readFile(config.references.sequence, "utf8"), readFile(config.references.variable_contract, "utf8"),
      readFile(config.references.ab_schema, "utf8"),
    ]);
    const variables = JSON.parse(variableJson);
    const missing = JSON.parse(abJson);
    missing.variants.forEach((variant: { enabled_for_launch: boolean }) => { variant.enabled_for_launch = false; });
    expect(() => buildDesiredInstantlyCampaign(config, markdown, variables, missing)).toThrow("selected B variant requirement");

    const duplicate = JSON.parse(abJson);
    duplicate.variants.find((variant: { variant_id: string }) => variant.variant_id === "pitch-short-check-v1").enabled_for_launch = true;
    expect(() => buildDesiredInstantlyCampaign(config, markdown, variables, duplicate)).toThrow("exactly one selected B variant");
  });

  it("treats Instantly day keys as Sunday-first and rejects the captured Sunday-through-Thursday schedule", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    const captured = await capturedCampaign(desired);
    const client = new InstantlyPausedCampaignClient("fake-key", { transport: async () => json(captured) });
    const remote = await client.getCampaign(captured.id);

    expect(instantlyDaysToSemanticWeekdays(remote.campaignSchedule.schedules[0].days)).toEqual({
      sunday: true, monday: true, tuesday: true, wednesday: true,
      thursday: true, friday: false, saturday: false,
    });
    expect(reconcileInstantlyCampaign(desired, remote)).toMatchObject({
      matches: false,
      mismatches: ["campaign_schedule"],
    });
  });

  it("accepts the captured provider shape when day keys 1 through 5 encode Monday through Friday", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    const captured = setMondayToFriday(await capturedCampaign(desired));
    const client = new InstantlyPausedCampaignClient("fake-key", { transport: async () => json(captured) });
    const remote = await client.getCampaign(captured.id);

    expect(remote.sequences[0].steps.map((step) => step.variants.filter((variant) => !variant.v_disabled).length)).toEqual([2, 2]);
    expect(reconcileInstantlyCampaign(desired, remote)).toMatchObject({ matches: true, mismatches: [] });
  });

  it("accepts only Instantly's observed inter-tag whitespace and HTML-entity readback changes", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    const captured = setMondayToFriday(await capturedCampaign(desired));
    const original = String(captured.sequences[0].steps[0].variants[0].body);
    captured.sequences[0].steps[0].variants[0].body = original
      .replace(/>\s+</g, "><").replaceAll("&#39;", "'");
    const remote = await new InstantlyPausedCampaignClient("fake-key", {
      transport: async () => json(captured),
    }).getCampaign(captured.id);
    expect(reconcileInstantlyCampaign(desired, remote)).toMatchObject({ matches: true, mismatches: [] });
    captured.sequences[0].steps[0].variants[0].body += " extra wording";
    const changed = await new InstantlyPausedCampaignClient("fake-key", {
      transport: async () => json(captured),
    }).getCampaign(captured.id);
    expect(reconcileInstantlyCampaign(desired, changed).mismatches).toContain("sequence");
  });

  it("fails captured-provider reconciliation when either step returns only one variant", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    for (const stepIndex of [0, 1]) {
      const captured = setMondayToFriday(await capturedCampaign(desired));
      captured.sequences[0].steps[stepIndex].variants.pop();
      const client = new InstantlyPausedCampaignClient("fake-key", { transport: async () => json(captured) });
      const remote = await client.getCampaign(captured.id);
      expect(reconcileInstantlyCampaign(desired, remote)).toMatchObject({
        matches: false,
        mismatches: ["sequence"],
      });
    }
  });

  it("fails readback reconciliation for blank subjects or bodies", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    for (const field of ["subject", "body"] as const) {
      const captured = setMondayToFriday(await capturedCampaign(desired));
      captured.sequences[0].steps[0].variants[0][field] = "";
      const remote = await new InstantlyPausedCampaignClient("fake-key", {
        transport: async () => json(captured),
      }).getCampaign(captured.id);
      expect(reconcileInstantlyCampaign(desired, remote)).toMatchObject({
        matches: false,
        mismatches: ["sequence"],
      });
    }
  });
});

describe("Instantly paused-only preparation", () => {
  it("creates once, privately pauses only the new draft, then re-reads and reconciles", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    const requests: Array<{ input: string; init: RequestInit }> = [];
    const transport: InstantlyTransport = async (input, init) => {
      requests.push({ input, init });
      if (requests.length === 1) return json({ items: [] });
      if (requests.length === 2) return json(rawCampaign(desired, 0));
      if (requests.length === 3) return json(rawCampaign(desired, 2));
      return json(rawCampaign(desired, 2));
    };
    const result = await new InstantlyPausedCampaignClient("fake-key", { transport }).preparePausedCampaign({
      desired, mailboxReconciliation: healthyMailboxes(),
    });
    expect(result).toMatchObject({ status: "created_and_prepared", campaign: { id: CAMPAIGN_ID, status: { code: 2 } } });
    expect(requests.map((row) => [row.init.method, row.input])).toEqual([
      ["GET", "https://api.instantly.ai/api/v2/campaigns?limit=100&search=example-campaign"],
      ["POST", "https://api.instantly.ai/api/v2/campaigns"],
      ["POST", `https://api.instantly.ai/api/v2/campaigns/${CAMPAIGN_ID}/pause`],
      ["GET", `https://api.instantly.ai/api/v2/campaigns/${CAMPAIGN_ID}`],
    ]);
    expect(JSON.parse(String(requests[1].init.body))).not.toHaveProperty("status");
  });

  it("updates one paused exact match and requires a successful follow-up read", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    const mismatched = rawCampaign(desired, 2, { open_tracking: true });
    const requests: Array<{ input: string; init: RequestInit }> = [];
    const transport: InstantlyTransport = async (input, init) => {
      requests.push({ input, init });
      if (requests.length === 1) return json({ items: [mismatched] });
      if (requests.length === 2) return json(rawCampaign(desired, 2));
      return json(rawCampaign(desired, 2));
    };
    const result = await new InstantlyPausedCampaignClient("fake-key", { transport }).preparePausedCampaign({
      desired, mailboxReconciliation: healthyMailboxes(),
    });
    expect(result.status).toBe("updated_and_prepared");
    expect(requests.map((row) => row.init.method)).toEqual(["GET", "PATCH", "GET"]);
    expect(JSON.parse(String(requests[1].init.body))).not.toHaveProperty("status");
  });

  it("fails closed on multiple matches and on active campaigns without further writes", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    let calls = 0;
    const multiple: InstantlyTransport = async () => {
      calls += 1;
      return json({ items: [rawCampaign(desired), rawCampaign(desired, 2, { id: "019e2da1-4cac-7c45-9b07-5fe66e4e2d29" })] });
    };
    expect(await new InstantlyPausedCampaignClient("fake-key", { transport: multiple }).preparePausedCampaign({
      desired, mailboxReconciliation: healthyMailboxes(),
    })).toMatchObject({ status: "needs_review", reason: "multiple_matching_campaigns" });
    expect(calls).toBe(1);

    calls = 0;
    const active: InstantlyTransport = async () => { calls += 1; return json({ items: [rawCampaign(desired, 1)] }); };
    expect(await new InstantlyPausedCampaignClient("fake-key", { transport: active }).preparePausedCampaign({
      desired, mailboxReconciliation: healthyMailboxes(),
    })).toMatchObject({ status: "needs_review", reason: "campaign_not_paused" });
    expect(calls).toBe(1);
  });

  it("blocks preparation before provider writes when sender reconciliation is unhealthy", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    let calls = 0;
    const result = await new InstantlyPausedCampaignClient("fake-key", {
      transport: async () => { calls += 1; return json({ items: [] }); },
    }).preparePausedCampaign({
      desired,
      mailboxReconciliation: { ...healthyMailboxes(), healthMatches: false, missing: [desired.email_list[0]] },
    });
    expect(result).toMatchObject({ status: "needs_review", reason: "sender_accounts_not_reconciled" });
    expect(calls).toBe(0);
  });

  it("does no write on an already prepared rerun and preserves the same campaign ID", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    const requests: RequestInit[] = [];
    const client = new InstantlyPausedCampaignClient("fake-key", {
      transport: async (_input, init) => { requests.push(init); return json(rawCampaign(desired, 2)); },
    });
    const result = await client.preparePausedCampaign({
      desired, mailboxReconciliation: healthyMailboxes(), storedCampaignId: CAMPAIGN_ID,
    });
    expect(result).toMatchObject({ status: "already_prepared", campaign: { id: CAMPAIGN_ID } });
    expect(requests.map((request) => request.method)).toEqual(["GET"]);
  });

  it("does not mark preparation complete when the post-write read still mismatches", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    const mismatched = rawCampaign(desired, 2, { link_tracking: true });
    let calls = 0;
    const result = await new InstantlyPausedCampaignClient("fake-key", {
      transport: async () => {
        calls += 1;
        if (calls === 1) return json({ items: [mismatched] });
        return json(mismatched);
      },
    }).preparePausedCampaign({ desired, mailboxReconciliation: healthyMailboxes() });
    expect(result).toMatchObject({ status: "needs_review", reason: "remote_campaign_mismatch:tracking" });
    expect(calls).toBe(3);
  });

  it("sanitizes an ambiguous create failure and never retries it", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    const secret = "FAKE_SECRET";
    let calls = 0;
    const client = new InstantlyPausedCampaignClient(secret, {
      transport: async () => {
        calls += 1;
        return calls === 1 ? json({ items: [] }) : json({ message: secret }, 500);
      },
    });
    let caught: unknown;
    try { await client.preparePausedCampaign({ desired, mailboxReconciliation: healthyMailboxes() }); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(InstantlyProviderError);
    expect(caught).toMatchObject({ code: "instantly_provider_unavailable" });
    expect(JSON.stringify(caught)).not.toContain(secret);
    expect(calls).toBe(2);
  });

  it("exposes no activation, send, test-send, or lead-upload operation", () => {
    const methods = Object.getOwnPropertyNames(InstantlyPausedCampaignClient.prototype);
    expect(methods).toEqual(["constructor", "createCampaign", "patchPausedCampaign", "pauseNewDraft", "preparePausedCampaign"]);
    expect(methods.some((method) => /activate|resume|send|test|lead/i.test(method))).toBe(false);
  });

  it("reports every safety-critical remote mismatch", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    const client = new InstantlyPausedCampaignClient("fake-key", { transport: async () => json(rawCampaign(desired)) });
    const remote = await client.getCampaign(CAMPAIGN_ID);
    expect(reconcileInstantlyCampaign(desired, remote)).toMatchObject({ matches: true, mismatches: [] });
    const badClient = new InstantlyPausedCampaignClient("fake-key", {
      transport: async () => json(rawCampaign(desired, 2, {
        email_list: desired.email_list.slice(1), open_tracking: true, text_only: false,
      })),
    });
    const bad = reconcileInstantlyCampaign(desired, await badClient.getCampaign(CAMPAIGN_ID));
    expect(bad.matches).toBe(false);
    expect(bad.mismatches).toEqual(expect.arrayContaining(["sender_accounts", "tracking", "plain_text"]));
  });

  it("treats omitted and null Auto Optimize as off but rejects a configured value", async () => {
    const desired = await loadDesiredInstantlyCampaign(await loadTestCampaign());
    const omitted = setMondayToFriday(await capturedCampaign(desired));
    const omittedRemote = await new InstantlyPausedCampaignClient("fake-key", {
      transport: async () => json(omitted),
    }).getCampaign(omitted.id);
    expect(omittedRemote.autoVariantSelect).toBeNull();
    expect(reconcileInstantlyCampaign(desired, omittedRemote)).toMatchObject({ matches: true, mismatches: [] });

    const withNull = setMondayToFriday(await capturedCampaign(desired));
    withNull.auto_variant_select = null;
    const nullRemote = await new InstantlyPausedCampaignClient("fake-key", {
      transport: async () => json(withNull),
    }).getCampaign(withNull.id);
    expect(nullRemote.autoVariantSelect).toBeNull();
    expect(reconcileInstantlyCampaign(desired, nullRemote).matches).toBe(true);

    const configured = setMondayToFriday(await capturedCampaign(desired));
    configured.auto_variant_select = { metric: "reply_rate" };
    const configuredRemote = await new InstantlyPausedCampaignClient("fake-key", {
      transport: async () => json(configured),
    }).getCampaign(configured.id);
    expect(reconcileInstantlyCampaign(desired, configuredRemote)).toMatchObject({
      matches: false,
      mismatches: expect.arrayContaining(["automatic_variant_selection"]),
    });
  });
});
