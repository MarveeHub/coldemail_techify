import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseGitHubRepository } from "../../.railway/repository";

describe("Railway IaC GitHub source", () => {
  it.each([
    ["https://github.com/Techify-AI/Cold-Email-Template.git", "Techify-AI/Cold-Email-Template"],
    ["git@github.com:acme-agency/cold-email-campaign.git", "acme-agency/cold-email-campaign"],
    ["ssh://git@github.com/acme-agency/cold-email-campaign", "acme-agency/cold-email-campaign"],
  ])("derives the repository from %s", (remote, expected) => {
    expect(parseGitHubRepository(remote)).toBe(expected);
  });

  it("refuses a non-GitHub or malformed origin", () => {
    expect(() => parseGitHubRepository("https://example.com/client/repository.git"))
      .toThrow(/Git origin must be a GitHub repository/);
    expect(() => parseGitHubRepository("not-a-remote"))
      .toThrow(/Git origin must be a GitHub repository/);
  });

  it("never hard-codes the template repository in the Railway program", async () => {
    const iac = await readFile(".railway/railway.ts", "utf8");

    expect(iac).toContain("github(currentGitHubRepository())");
    expect(iac).not.toContain('github("Techify-AI/Cold-Email-Template")');
  });
});
