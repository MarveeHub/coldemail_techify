import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The campaign build is described to a non-technical user. The guide tells the assistant which
 * files to read and which commands to run, and that is correct; what it must also do is stop the
 * assistant from reading those instructions out loud. These tests hold the guide to that.
 */
const GUIDE = resolve("AGENTS.md");

/** Prose wraps, so phrases are matched against the text with its line breaks flattened. */
function flatten(text: string): string {
  return text.replace(/\s+/g, " ");
}

async function guideText(): Promise<string> {
  return flatten(await readFile(GUIDE, "utf8"));
}

/** The section that governs how the build is narrated, from its heading to the next one. */
async function userVoiceSection(): Promise<string> {
  const guide = await readFile(GUIDE, "utf8");
  const start = guide.indexOf("## How to talk to the user during the campaign build");
  expect(start).toBeGreaterThan(-1);
  const end = guide.indexOf("\n## ", start + 1);
  return flatten(guide.slice(start, end < 0 ? guide.length : end));
}

describe("the campaign build is explained in plain language", () => {
  it("tells the assistant what the user actually needs to hear", async () => {
    const section = await userVoiceSection();
    expect(section).toContain("The user is not technical");
    expect(section).toContain("what you just did");
    expect(section).toContain("what happens next");
    expect(section).toContain("what they need to decide or approve");
    expect(section).toContain("whether it will spend money or send email");
    // The work itself is unchanged; only its description is.
    expect(section).toContain("None of this changes what the product does.");
  });

  it("names every kind of internal detail that stays out of the conversation", async () => {
    const section = await userVoiceSection();
    for (const withheld of [
      "fingerprints, hashes",
      "internal filenames and paths",
      "JSON",
      "schemas",
      "environment variable names",
      "provider flags",
      "authorization booleans",
      "internal function or module names",
      "the names of the commands you ran",
    ]) {
      expect(section).toContain(withheld);
    }
    expect(section).toContain("Never paste a stored record, a config file or a command's raw output");
    // A command the user must type themselves is the one thing they do need.
    expect(section).toContain("when the user must run something, give them the exact command");
  });

  it("gives a plain-language equivalent for each blocked state", async () => {
    const section = await userVoiceSection();
    for (const [plain, jargon] of [
      ["We haven't set up the sending domains and inboxes yet.", "`infrastructure-facts.json` is missing."],
      ["The campaign's technical setup isn't fully ready yet.", "Convex operational readiness is unavailable."],
      ["I still need access to the lead-sourcing service.", "The Apify credential status is pending."],
      ["I still need access to Instantly.", "The Instantly credential status is pending."],
      ["Your email copy is approved and saved.", "`copy-approval.json` was written and the fingerprint verified."],
    ] as Array<[string, string]>) {
      expect(section).toContain(plain);
      // The jargon appears only as the counter-example it is paired with.
      expect(section).toContain(jargon);
    }
  });

  it("keeps every approval separate while asking for it like a person would", async () => {
    const section = await userVoiceSection();
    expect(section).toContain("This will not purchase anything.");
    expect(section).toContain("It will cost at most");
    expect(section).toContain("Would you like me to start sending?");
    expect(section).toContain("remain separate decisions");
    expect(section).toContain("warmup activation approval");
    expect(section).toContain("non-charging mailbox price check is agent-owned work");
    expect(section).toContain("none of them stands in for another");
    expect(section).toContain("Always say plainly whether money moves and whether anything is sent");
  });

  it("fixes internal failures in the repository rather than handing them to the user", async () => {
    const section = await userVoiceSection();
    expect(section).toContain("do not hand the user a debugging task");
    expect(section).toContain("fix it in the repository, run the relevant check");
    expect(section).toContain("Never ask the user to open a file, read JSON, check a hash, inspect a schema, or inspect source code for you");
  });
});

describe("individual build steps do not leak their own machinery", () => {
  it("reports a saved copy approval in words, not as the stored record", async () => {
    const guide = await guideText();
    // The durability rule survives: approval is still only claimable from a successful result.
    expect(guide).toContain("**only after a successful `approve` result**");
    expect(guide).toContain("Read that evidence yourself, then tell the user in plain words.");
    expect(guide).toContain("Do not paste the record, the fingerprint, the filename or the command output");
    expect(guide).toContain("Your email copy is approved and saved.");
    expect(guide).toContain("If the wording changes later, I'll ask you to approve it again.");
    expect(guide).toContain("Next, we can set up the sending inboxes.");
  });

  it("explains missing infrastructure as missing infrastructure", async () => {
    const guide = await guideText();
    expect(guide).toContain("tell the user what is missing in the real world");
    expect(guide).toContain("Do not name the file, list its fields, or show the command's output.");
  });

  it("gives a readiness verdict without narrating the evaluator", async () => {
    const guide = await guideText();
    expect(guide).toContain("they are not part of the answer and never belong in the conversation");
    expect(guide).toContain("Do not name the evaluator, the Convex query, the gates, the config or any file");
    expect(guide).toContain("“the inboxes haven't finished warming up”");
  });

  it("links the verified copy review without dumping command output into chat", async () => {
    const guide = await guideText();
    expect(guide).toContain("Give the user a clickable link to that file");
    expect(guide).toContain("Do not paste the full sequence into chat unless the user asks");
    expect(guide).toContain("Do not paste the record, the fingerprint, the filename or the command output into the conversation");
  });

  it("describes progress without naming phases, files or commands", async () => {
    const guide = await guideText();
    expect(guide).toContain("in everyday terms and without naming phases, files or commands");
  });

  it("marks the lookup tables as internal reference", async () => {
    const guide = await guideText();
    expect(guide).toContain("This section and the next are internal reference for you.");
    expect(guide).toContain("Never quote a path, a filename or a field name from either of them to the user");
  });
});
