import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCanonicalCopy, type CopyIdentityInput } from "../../pipeline/src/instantly-campaign-preparation";
import { TEST_CAMPAIGN_DIRECTORY } from "../fixtures/campaign";

/**
 * Email 1 carries no link. The rule is about a destination a recipient can click, never about the
 * words used to describe scheduling, so ordinary prose must survive it.
 */
const PLAN: CopyIdentityInput = {
  campaign_slug: "example-campaign",
  sequence: { steps: [
    { position: 1, role: "pitch", delay_days: 0 },
    { position: 2, role: "nudge", delay_days: 3 },
  ] },
  ab_testing: { enabled: false, minimum_variants_per_step: { pitch: 0, nudge: 0 } },
};

function sequenceMarkdown(firstBody: string): string {
  return [
    "# Canonical sequence",
    "",
    "## Email 1: Pitch",
    "",
    "- Subject: `operations question`",
    "",
    "### Body",
    "",
    firstBody,
    "",
    "## Email 2: Nudge",
    "",
    "- Subject: `operations question`",
    "",
    "### Body",
    "",
    "{{greeting}}",
    "",
    "Want me to send it over?",
    "",
  ].join("\n");
}

async function artifacts() {
  const variables = await readFile(resolve(TEST_CAMPAIGN_DIRECTORY, "copy/instantly-variables.json"), "utf8");
  // A/B is off for these cases, so no alternate wording is selected and only the primary copy parses.
  const abSchema = {
    schema_version: 1, platform: "instantly", campaign_slug: PLAN.campaign_slug, variants: [],
  };
  return { variableContract: JSON.parse(variables), abSchema };
}

async function parseFirstEmail(firstBody: string) {
  const { variableContract, abSchema } = await artifacts();
  return buildCanonicalCopy(PLAN, sequenceMarkdown(firstBody), variableContract, abSchema);
}

const ALLOWED = [
  ["an ordinary mention of a calendar", "{{greeting}}\n\nIt stops depending on anyone's calendar."],
  ["an instruction to check a calendar", "{{greeting}}\n\nCheck your calendar and tell me what works."],
  ["calendar availability as a phrase", "{{greeting}}\n\nI am not asking for calendar availability yet."],
  ["a calendar invite described in words", "{{greeting}}\n\nNo calendar invite, just a reply."],
  ["the word calendly used as a plain noun", "{{greeting}}\n\nNo calendly, no booking page, just a reply."],
  ["a sentence ending before a capitalised word", "{{greeting}}\n\nI run a free Scan. A few questions, no homework."],
  ["a fraction and a date", "{{greeting}}\n\nWe cover 24/7 and Q1/Q2 without anyone staying up."],
] as const;

const REJECTED = [
  ["an https URL", "{{greeting}}\n\nBook here: https://example.invalid/slot"],
  ["an http URL", "{{greeting}}\n\nBook here: http://example.invalid/slot"],
  ["a www host", "{{greeting}}\n\nBook here: www.example.invalid"],
  ["a Calendly scheduling URL", "{{greeting}}\n\nGrab a time: https://calendly.com/example/intro"],
  ["a Cal.com scheduling URL", "{{greeting}}\n\nGrab a time: https://cal.com/example/intro"],
  ["a scheme-less Calendly link", "{{greeting}}\n\nGrab a time: calendly.com/example/intro"],
  ["a scheme-less Cal.com link", "{{greeting}}\n\nGrab a time: cal.com/example/intro"],
] as const;

describe("Email 1 rejects link destinations, not the word calendar", () => {
  for (const [label, body] of ALLOWED) {
    it(`accepts ${label}`, async () => {
      const canonical = await parseFirstEmail(body);
      expect(canonical[0].variants[0].body).toBe(body);
    });
  }

  for (const [label, body] of REJECTED) {
    it(`rejects ${label}`, async () => {
      await expect(parseFirstEmail(body)).rejects.toThrow(/Email 1 cannot contain a URL or scheduling link/);
    });
  }

  it("leaves later emails free to carry a link", async () => {
    // The no-link policy is about the first touch only; nothing here changes that.
    const { variableContract, abSchema } = await artifacts();
    const markdown = sequenceMarkdown("{{greeting}}\n\nWould it be useful if I sent the questions over?")
      .replace("Want me to send it over?", "Book here: https://example.invalid/slot");
    const canonical = buildCanonicalCopy(PLAN, markdown, variableContract, abSchema);
    expect(canonical[1].variants[0].body).toContain("https://example.invalid/slot");
  });

  it("still rejects HTML in the body", async () => {
    await expect(parseFirstEmail("{{greeting}}\n\n<b>Hello</b> there.")).rejects.toThrow(/must remain plain text/);
  });

  it("accepts the real demo sentence that was wrongly rejected", async () => {
    const body = "{{greeting}}\n\nI build systems that contact every new lead within five minutes and"
      + " route the handoff automatically, so it stops depending on anyone's calendar.";
    const canonical = await parseFirstEmail(body);
    expect(canonical[0].variants[0].body).toContain("anyone's calendar.");
  });
});
