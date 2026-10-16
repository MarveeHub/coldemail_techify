import { describe, expect, it } from "vitest";
import {
  normalizeClientWebsite,
  suggestBrandPresentation,
} from "../../scripts/setup/questionnaire/presentation.ts";
import {
  INFRASTRUCTURE_REFERENCE,
  recommendationsForPrompt,
} from "../../scripts/setup/questionnaire/recommendations.ts";

describe("client-facing presentation and recommendations", () => {
  it("suggests capitalization without silently replacing the original answer", () => {
    expect(suggestBrandPresentation("mahi ai")).toEqual({
      original: "mahi ai",
      suggested: "Mahi AI",
      reason: "This capitalization is usually easier to read in email copy.",
    });
    expect(suggestBrandPresentation("Mahi AI")).toBeNull();
  });

  it("normalizes a bare website while preserving an explicit www host", () => {
    expect(normalizeClientWebsite("mahiai.com")).toBe("https://mahiai.com");
    expect(normalizeClientWebsite("www.mahiai.com")).toBe("https://www.mahiai.com");
    expect(normalizeClientWebsite("https://www.mahiai.com/path")).toBe("https://www.mahiai.com/path");
  });

  it("offers concise recommendations without authorizing an external action", () => {
    const schedule = recommendationsForPrompt("schedule", { targetRegions: ["United States"] });
    expect(schedule.map((entry) => entry.option)).toEqual([
      {
        label: "Monday-Friday",
        recommended: true,
        reason: "Most business buyers are easier to reach on weekdays.",
      },
      {
        label: "America/Chicago",
        recommended: true,
        reason: "It is a practical central reference for a nationwide United States audience.",
      },
    ]);
    expect(recommendationsForPrompt("schedule", { targetRegions: ["Canada"] })).toHaveLength(1);
  });

  it("keeps cost figures as planning references and contains no universal capacity rule", () => {
    expect(INFRASTRUCTURE_REFERENCE.pricing).toEqual({
      label: "Current API planning reference; future prices may differ",
      dotComDomainOneTimeUsd: 12,
      sendingAddressMonthlyUsd: 3.5,
      apiMailboxSetupFeeUsd: 0,
      apiMailboxSetupFeeBasis: "Authenticated Inbox Insiders API documentation; other order paths can differ",
      instantlySubscriptionIncluded: false,
      taxIncludedInPrePurchasePrice: false,
    });
    expect(INFRASTRUCTURE_REFERENCE.purchaseRule).toContain("non-charging provider-backed price");
    expect(INFRASTRUCTURE_REFERENCE.purchaseRule).toContain("tax warning");
    expect(INFRASTRUCTURE_REFERENCE.billingRule).toContain("billing connected does not give permission to spend");
    expect(INFRASTRUCTURE_REFERENCE.billingRule).toContain("does not approve a purchase");
    expect(INFRASTRUCTURE_REFERENCE.warmupExplanation).toContain("at least two weeks");
    expect(INFRASTRUCTURE_REFERENCE.warmupExplanation).toContain("launch is separately approved");
    expect(JSON.stringify(INFRASTRUCTURE_REFERENCE)).not.toMatch(/2,?500|12 sending|4 domains/i);
  });
});
