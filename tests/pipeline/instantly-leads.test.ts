import { describe, expect, it } from "vitest";
import {
  InstantlyLeadApiError,
  InstantlyLeadClient,
  type CreateInstantlyLeadInput,
  type InstantlyTransport,
} from "../../pipeline/src/providers/instantly";

const campaignId = "019e2da1-4cac-7c45-9b07-5fe66e4e2d28";
const otherCampaignId = "019e2da1-4cac-7c45-9b07-5fe66e4e2d30";
const leadId = "019e2da1-4cac-7c45-9b07-5fe66e4e2d29";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function rawLead(id: string, email = "alex@example.com", campaign: string | null = campaignId) {
  return { id, email, campaign };
}

function createInput(overrides: Partial<CreateInstantlyLeadInput> = {}): CreateInstantlyLeadInput {
  return {
    campaignId,
    email: "alex@example.com",
    firstName: "Alex",
    firstNameTrusted: true,
    lastName: "Morgan",
    companyName: "Example Defense",
    jobTitle: "President",
    personalization: "The company site describes precision manufacturing for defense programs.",
    customVariables: { greeting: "Hi Alex,", personalizationBasis: "prospect_specific", employeeCount: 42, reviewed: true, optional: null },
    ...overrides,
  };
}

describe("Instantly V2 lead API client", () => {
  it("performs a bounded exact-email lookup and identifies a target-campaign match", async () => {
    let request: { input: string; init: RequestInit } | undefined;
    const transport: InstantlyTransport = async (input, init) => {
      request = { input, init };
      return jsonResponse({ items: [rawLead(leadId, "Alex@Example.com")] });
    };
    const result = await new InstantlyLeadClient("fake-key", { transport }).lookupLeadsByEmail({
      email: "Alex@Example.com",
      campaignId,
      limit: 10,
    });
    expect(result).toEqual({
      items: [{ id: leadId, email: "alex@example.com", campaignId }],
      nextStartingAfter: null,
      truncated: false,
    });
    expect(request?.input).toBe("https://api.instantly.ai/api/v2/leads/list");
    expect(request?.init.method).toBe("POST");
    expect(JSON.parse(String(request?.init.body))).toEqual({
      contacts: ["alex@example.com"],
      limit: 10,
      campaign: campaignId,
    });
  });

  it("returns zero matches cleanly", async () => {
    const transport: InstantlyTransport = async () => jsonResponse({ items: [] });
    await expect(new InstantlyLeadClient("fake-key", { transport }).lookupLeadsByEmail({ email: "alex@example.com" }))
      .resolves.toEqual({ items: [], nextStartingAfter: null, truncated: false });
  });

  it("preserves other-campaign and multiple matches for later reconciliation", async () => {
    const secondLeadId = "019e2da1-4cac-7c45-9b07-5fe66e4e2d31";
    const transport: InstantlyTransport = async () => jsonResponse({
      items: [rawLead(leadId, "alex@example.com", otherCampaignId), rawLead(secondLeadId, "alex@example.com", null)],
      next_starting_after: "opaque-next-page",
    });
    const result = await new InstantlyLeadClient("fake-key", { transport }).lookupLeadsByEmail({ email: "alex@example.com" });
    expect(result.items).toEqual([
      { id: leadId, email: "alex@example.com", campaignId: otherCampaignId },
      { id: secondLeadId, email: "alex@example.com", campaignId: null },
    ]);
    expect(result).toMatchObject({ nextStartingAfter: "opaque-next-page", truncated: true });
  });

  it("creates exactly one lead with trusted identity, personalization, primitive variables, and safety flags", async () => {
    let request: { input: string; init: RequestInit } | undefined;
    const transport: InstantlyTransport = async (input, init) => {
      request = { input, init };
      return jsonResponse(rawLead(leadId));
    };
    const result = await new InstantlyLeadClient("fake-key", { transport }).createOneLead(createInput());
    expect(result).toEqual({ id: leadId, email: "alex@example.com", campaignId });
    expect(request?.input).toBe("https://api.instantly.ai/api/v2/leads");
    expect(request?.init.method).toBe("POST");
    const payload = JSON.parse(String(request?.init.body));
    expect(Array.isArray(payload)).toBe(false);
    expect(payload).toEqual({
      campaign: campaignId,
      email: "alex@example.com",
      first_name: "Alex",
      last_name: "Morgan",
      company_name: "Example Defense",
      job_title: "President",
      personalization: "The company site describes precision manufacturing for defense programs.",
      custom_variables: {
        greeting: "Hi Alex,",
        personalizationBasis: "prospect_specific",
        employeeCount: 42,
        reviewed: true,
        optional: null,
      },
      skip_if_in_campaign: true,
      skip_if_in_workspace: true,
      verify_leads_on_import: false,
    });
  });

  it("omits a missing or explicitly untrusted first name without weakening other fields", async () => {
    for (const input of [
      createInput({ firstName: undefined, firstNameTrusted: false, customVariables: { greeting: "Hello," } }),
      createInput({ firstName: "Untrusted", firstNameTrusted: false, customVariables: { greeting: "Hello," } }),
    ]) {
      let payload: Record<string, unknown> = {};
      const transport: InstantlyTransport = async (_url, init) => {
        payload = JSON.parse(String(init.body));
        return jsonResponse(rawLead(leadId));
      };
      await new InstantlyLeadClient("fake-key", { transport }).createOneLead(input);
      expect(payload).not.toHaveProperty("first_name");
      expect(payload.custom_variables).toEqual({ greeting: "Hello," });
    }
  });

  it("rejects nested, non-finite, malformed, or excessive custom variables before transport", async () => {
    let calls = 0;
    const transport: InstantlyTransport = async () => { calls += 1; return jsonResponse(rawLead(leadId)); };
    for (const customVariables of [
      { nested: { unsafe: true } },
      { list: ["unsafe"] },
      { infinite: Number.POSITIVE_INFINITY },
      Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`value${index}`, index])),
    ]) {
      await expect(new InstantlyLeadClient("fake-key", { transport }).createOneLead(
        createInput({ customVariables: customVariables as any }),
      )).rejects.toThrow();
    }
    expect(calls).toBe(0);
  });

  it("fails closed on malformed or contradictory list responses", async () => {
    for (const body of [
      { items: "not-an-array" },
      { items: [rawLead("not-a-uuid")] },
      { items: [rawLead(leadId, "different@example.com")] },
      { items: [rawLead(leadId, "alex@example.com", otherCampaignId)] },
    ]) {
      const transport: InstantlyTransport = async () => jsonResponse(body);
      await expect(new InstantlyLeadClient("fake-key", { transport }).lookupLeadsByEmail({
        email: "alex@example.com",
        campaignId,
      })).rejects.toMatchObject({
        category: "malformed_response",
        outcomeUnknown: false,
        providerCode: "instantly_response_invalid",
      });
    }
  });

  it("treats malformed or contradictory create receipts as an unknown outcome", async () => {
    for (const body of [
      {},
      rawLead("not-a-uuid"),
      rawLead(leadId, "other@example.com"),
      rawLead(leadId, "alex@example.com", otherCampaignId),
    ]) {
      const transport: InstantlyTransport = async () => jsonResponse(body);
      await expect(new InstantlyLeadClient("fake-key", { transport }).createOneLead(createInput()))
        .rejects.toMatchObject({
          category: "malformed_response",
          outcomeUnknown: true,
          providerCode: "instantly_response_invalid",
        });
    }
  });

  it("classifies and sanitizes known rejection, 5xx, and connection outcomes without retry", async () => {
    const fakeSecret = "FAKE_INSTANTLY_SECRET_AND_PROSPECT_DATA";
    for (const [response, expected] of [
      [jsonResponse({ message: fakeSecret }, 422), { category: "known_provider_rejection", outcomeUnknown: false }],
      [jsonResponse({ message: fakeSecret }, 500), { category: "provider_failure", outcomeUnknown: true }],
    ] as const) {
      let calls = 0;
      const transport: InstantlyTransport = async () => { calls += 1; return response; };
      let caught: unknown;
      try { await new InstantlyLeadClient(fakeSecret, { transport }).createOneLead(createInput()); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(InstantlyLeadApiError);
      expect(caught).toMatchObject(expected);
      expect(String(caught)).not.toContain(fakeSecret);
      expect(JSON.stringify(caught)).not.toContain(fakeSecret);
      expect(calls).toBe(1);
    }

    let connectionCalls = 0;
    const connection: InstantlyTransport = async () => {
      connectionCalls += 1;
      throw new Error(fakeSecret);
    };
    let connectionError: unknown;
    try { await new InstantlyLeadClient(fakeSecret, { transport: connection }).createOneLead(createInput()); } catch (error) { connectionError = error; }
    expect(connectionError).toMatchObject({ category: "connection_failure", outcomeUnknown: true });
    expect(String(connectionError)).not.toContain(fakeSecret);
    expect(connectionCalls).toBe(1);
  });

  it("classifies a timeout without retrying or retaining sensitive input", async () => {
    let calls = 0;
    const transport: InstantlyTransport = async (_input, init) => {
      calls += 1;
      return await new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("sensitive timeout detail")));
      });
    };
    await expect(new InstantlyLeadClient("fake-key", { transport, timeoutMs: 1_000 }).createOneLead(createInput()))
      .rejects.toMatchObject({ category: "timeout", outcomeUnknown: true, providerCode: "instantly_timeout" });
    expect(calls).toBe(1);
  });

  it("exposes no bulk upload, campaign mutation, activation, resume, send, or test-send method", () => {
    const client = new InstantlyLeadClient("fake-key", { transport: async () => jsonResponse({ items: [] }) }) as any;
    for (const method of [
      "bulkUpload", "createLeads", "addLeads", "updateCampaign", "activateCampaign",
      "resumeCampaign", "send", "sendEmail", "sendTest", "testSend",
    ]) {
      expect(client[method]).toBeUndefined();
    }
    expect(Object.getOwnPropertyNames(InstantlyLeadClient.prototype).sort())
      .toEqual(["constructor", "createOneLead", "lookupLeadsByEmail"]);
  });
});
