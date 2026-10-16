import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { copyFingerprint } from "../../pipeline/src/copy-approval";
import {
  copyReviewPath,
  renderCopyReviewMarkdown,
  writeCopyReview,
} from "../../pipeline/src/copy-review";
import { buildCanonicalCopy } from "../../pipeline/src/instantly-campaign-preparation";
import { loadTestCampaign } from "../fixtures/campaign";

async function canonicalFixture() {
  const config = await loadTestCampaign();
  const [markdown, variables, abSchema] = await Promise.all([
    readFile(config.references.sequence, "utf8"),
    readFile(config.references.variable_contract, "utf8"),
    readFile(config.references.ab_schema, "utf8"),
  ]);
  return {
    config,
    canonical: buildCanonicalCopy(config, markdown, JSON.parse(variables), JSON.parse(abSchema)),
  };
}

describe("parser-backed copy review", () => {
  it("renders every canonical email and enabled alternate exactly once", async () => {
    const { config, canonical } = await canonicalFixture();
    const review = renderCopyReviewMarkdown(config.campaign_slug, canonical);

    expect(review).toContain("# Email copy review");
    expect(review.match(/^## Email /gm)).toHaveLength(canonical.length);
    expect(review.match(/^### Main wording$/gm)).toHaveLength(canonical.length);
    expect(review.match(/^### Alternate wording 1$/gm)).toHaveLength(canonical.length);
    for (const step of canonical) {
      for (const variant of step.variants) {
        expect(review).toContain(`**Subject:** ${variant.subject}`);
        expect(review).toContain(variant.body);
      }
    }
  });

  it("writes beside canonical copy and remains outside the approval fingerprint", async () => {
    const { config, canonical } = await canonicalFixture();
    const directory = await mkdtemp(resolve(tmpdir(), "techify-copy-review-"));
    try {
      const isolated = {
        ...config,
        references: { ...config.references, sequence: resolve(directory, "sequence.md") },
      };
      const before = copyFingerprint(canonical);
      const path = await writeCopyReview(isolated, canonical);
      expect(path).toBe(copyReviewPath(isolated));
      expect(await readFile(path, "utf8")).toBe(renderCopyReviewMarkdown(config.campaign_slug, canonical));

      await writeFile(path, "This derived file was edited.\n", "utf8");
      expect(copyFingerprint(canonical)).toBe(before);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
