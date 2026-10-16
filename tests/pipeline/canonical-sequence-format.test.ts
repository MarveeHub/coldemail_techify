import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCanonicalCopy, type CopyIdentityInput } from "../../pipeline/src/instantly-campaign-preparation";
import { TEST_CAMPAIGN_DIRECTORY } from "../fixtures/campaign";

/**
 * The canonical layout of `copy/sequence.md` lives only in the parser's regexes, so an assistant
 * writing the file has to be told it. These tests hold the written contract and the parser to each
 * other: the template published to whoever writes copy must be a file the product can actually read.
 */
const CONTRACT = resolve("skills/cold-email-copywriting/references/sequence-contract.md");

const PLAN: CopyIdentityInput = {
  campaign_slug: "example-campaign",
  sequence: { steps: [
    { position: 1, role: "pitch", delay_days: 0 },
    { position: 2, role: "nudge", delay_days: 3 },
  ] },
  ab_testing: { enabled: false, minimum_variants_per_step: { pitch: 0, nudge: 0 } },
};

async function documentedTemplate(): Promise<string> {
  const contract = (await readFile(CONTRACT, "utf8")).replace(/\r\n?/g, "\n");
  const template = contract.match(/```markdown\n([\s\S]*?)\n```/)?.[1];
  if (!template) throw new Error("the sequence contract no longer publishes a canonical template");
  return template;
}

async function parse(markdown: string) {
  const variables = await readFile(resolve(TEST_CAMPAIGN_DIRECTORY, "copy/instantly-variables.json"), "utf8");
  const abSchema = { schema_version: 1, platform: "instantly", campaign_slug: PLAN.campaign_slug, variants: [] };
  return buildCanonicalCopy(PLAN, markdown, JSON.parse(variables), abSchema);
}

describe("the published canonical sequence layout is the one the parser reads", () => {
  it("parses the template exactly as documented", async () => {
    const canonical = await parse(await documentedTemplate());
    expect(canonical.map((step) => step.role)).toEqual(["pitch", "nudge"]);
    expect(canonical[0].variants[0].subject).toBe("the subject line, in backticks");
    expect(canonical[1].variants[0].subject).toBe("the second subject line");
    expect(canonical[0].variants[0].body).toBe("The body text, plain, with no fence around it.");
    expect(canonical[1].variants[0].body).toBe("The second body.");
  });

  it("documents each rule that the parser actually enforces", async () => {
    const contract = (await readFile(CONTRACT, "utf8")).replace(/\r\n?/g, "\n");
    expect(contract).toContain("## Email <position>: <Role>");
    expect(contract).toContain("A bare\n  `Subject: ...` line is not read.");
    expect(contract).toContain("A fenced code block is not\n  read as the body.");
    expect(contract).toContain("Nothing follows the last email.");
    // The prose rule must match the guard: a destination, not a vocabulary ban.
    expect(contract).toContain("Email 1 must not contain a URL, a scheduling link, or a tracking link");
    expect(contract).toContain('writing "check your calendar"');
  });

  it("rejects the three shapes the demo artifact actually used", async () => {
    const template = await documentedTemplate();
    const bareSubject = template.replace("- Subject: `the subject line, in backticks`", "Subject: the subject line");
    await expect(parse(bareSubject)).rejects.toThrow(/subject or body is missing/);

    const fencedBody = template.replace(
      "### Body\n\nThe body text, plain, with no fence around it.",
      "Body:\n\n```text\nThe body text, plain, with no fence around it.\n```");
    await expect(parse(fencedBody)).rejects.toThrow(/subject or body is missing/);

    // A trailing section is silently swallowed into the last body rather than refused, which is
    // exactly why it has to be written above the emails.
    const trailing = await parse(`${template}\n\n## Review notes\n\n- Neither email contains a URL.\n`);
    expect(trailing[1].variants[0].body).toContain("## Review notes");
    expect(trailing[1].variants[0].body).not.toBe("The second body.");
  });
});
