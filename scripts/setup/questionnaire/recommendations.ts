import type { ClientChoiceOption } from "./types.ts";

export type ClientRecommendation = {
  id: "weekday_sending" | "personalization_disabled" | "single_email_version" | "central_us_timezone";
  promptId: string;
  option: ClientChoiceOption;
  appliesWhen?: (context: { targetRegions?: string[] }) => boolean;
};

export const CLIENT_RECOMMENDATIONS: readonly ClientRecommendation[] = [
  {
    id: "weekday_sending",
    promptId: "schedule",
    option: {
      label: "Monday-Friday",
      recommended: true,
      reason: "Most business buyers are easier to reach on weekdays.",
    },
  },
  {
    id: "personalization_disabled",
    promptId: "personalization_mode",
    option: {
      label: "Keep extra tailoring off",
      recommended: true,
      reason: "This is the simplest safe starting point and can be changed later.",
    },
  },
  {
    id: "single_email_version",
    promptId: "ab_testing",
    option: {
      label: "Start with a single wording for each email",
      recommended: true,
      reason: "Testing two wordings only tells you something once enough emails have been sent to"
        + " compare them, so it is easier to add a second wording later than to start with one.",
    },
  },
  {
    id: "central_us_timezone",
    promptId: "schedule",
    option: {
      label: "America/Chicago",
      recommended: true,
      reason: "It is a practical central reference for a nationwide United States audience.",
    },
    appliesWhen: ({ targetRegions }) => targetRegions?.length === 1 && targetRegions[0] === "United States",
  },
] as const;

export const INFRASTRUCTURE_REFERENCE = {
  sendingDomainExplanation: "A sending domain is the ending of an outreach email address, for example @useexample.com.",
  sendingAddressExplanation: "Sending addresses are the individual email addresses that use that domain.",
  messageCapacityExplanation: "More follow-up emails create more total messages. With the same sending capacity, that means contacting fewer new people safely.",
  warmupExplanation: "Plan at least two weeks for new sending addresses to warm up. Start only after their health and the campaign have been checked and launch is separately approved.",
  pricing: {
    label: "Current API planning reference; future prices may differ",
    dotComDomainOneTimeUsd: 12,
    sendingAddressMonthlyUsd: 3.5,
    apiMailboxSetupFeeUsd: 0,
    apiMailboxSetupFeeBasis: "Authenticated Inbox Insiders API documentation; other order paths can differ",
    instantlySubscriptionIncluded: false,
    taxIncludedInPrePurchasePrice: false,
  },
  purchaseRule: "Before any purchase, obtain a non-charging provider-backed price, show the pre-tax total and tax warning to the client, and require separate approval.",
  billingRule: "Having billing connected does not give permission to spend. A setup budget or price estimate does not approve a purchase.",
} as const;

export function recommendationsForPrompt(
  promptId: string,
  context: { targetRegions?: string[] } = {},
): ClientRecommendation[] {
  return CLIENT_RECOMMENDATIONS.filter((entry) => entry.promptId === promptId
    && (!entry.appliesWhen || entry.appliesWhen(context)));
}
