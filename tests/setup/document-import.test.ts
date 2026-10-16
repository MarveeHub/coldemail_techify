import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DocumentImportError,
  importQuestionnaireDocument,
} from "../../scripts/setup/questionnaire/document-import.ts";
import {
  createClientQuestionnaireSession,
  seedClientQuestionnaireFromDocument,
} from "../../scripts/setup/questionnaire/client-flow.ts";
import { missingRequiredClientInformation } from "../../scripts/setup/questionnaire/interpretation.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryFile(name: string, contents: string | Uint8Array): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), "techify-document-test-"));
  roots.push(root);
  const path = resolve(root, name);
  await writeFile(path, contents);
  return path;
}

function minimalTextPdf(text: string): Uint8Array {
  const commands = text.split("\n").map((line, index) => {
    const escaped = line.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
    return `${index > 0 ? "T* " : ""}(${escaped}) Tj`;
  }).join("\n");
  const stream = `BT /F1 12 Tf 14 TL 72 720 Td\n${commands}\nET`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];
  let output = "%PDF-1.4\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(output));
    output += object;
  }
  const xrefOffset = Buffer.byteLength(output);
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) output += `${String(offset).padStart(10, "0")} 00000 n \n`;
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(output, "ascii");
}

function candidate(result: Awaited<ReturnType<typeof importQuestionnaireDocument>>, fieldId: string) {
  return result.candidates.find((entry) => entry.fieldId === fieldId);
}

describe("local questionnaire document import", () => {
  it("reads plain text, retains raw context without its absolute path, and normalizes safe facts", async () => {
    const path = await temporaryFile("business.txt", [
      "Brand: Example Operations",
      "Website: example-client.test",
      "Target market: US accounting firms with around 20-200 employees",
      "Revenue: no preference",
      "Company exclusions: none",
      "Must-have rules: none",
      "Approved proof: no approved proof yet",
      "Pending proof: none",
      "Prohibited claims: none",
    ].join("\n"));
    const result = await importQuestionnaireDocument({ filePath: path, importedAt: new Date("2026-09-07T12:00:00Z") });
    expect(result.document).toMatchObject({
      file_name: "business.txt",
      format: "txt",
      imported_at: "2026-09-07T12:00:00.000Z",
    });
    expect(result.document).not.toHaveProperty("path");
    expect(result.document.extracted_text).toContain("Example Operations");
    expect(candidate(result, "website")?.value).toBe("https://example-client.test");
    expect(candidate(result, "targetRegions")?.value).toEqual(["United States"]);
    expect(candidate(result, "targetCompanyTypes")?.value).toEqual(["accounting firms"]);
    expect(candidate(result, "employeeMinimum")?.value).toBe(20);
    expect(candidate(result, "employeeMaximum")?.value).toBe(200);
    expect(candidate(result, "revenueRelevant")).toMatchObject({ value: false, status: "no_preference" });
    expect(candidate(result, "companyExclusions")).toMatchObject({ value: [], status: "explicitly_none" });
    expect(candidate(result, "approvedClaims")).toMatchObject({ value: [], status: "explicitly_none" });
  });

  it("reads Markdown while refusing to treat examples or fenced templates as client facts", async () => {
    const path = await temporaryFile("business.md", [
      "# Example",
      "Brand: Wrong Example",
      "```",
      "Website: example-from-code.test",
      "```",
      "# Business",
      "Brand: Example Markdown Co",
      "Website: markdown-client.test",
    ].join("\n"));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(candidate(result, "publicBrandName")?.value).toBe("Example Markdown Co");
    expect(candidate(result, "website")?.value).toBe("https://markdown-client.test");
    expect(result.candidates.map((entry) => entry.raw).join(" ")).not.toContain("Wrong Example");
  });

  it("reads a Techify-style HTML export as visible text and ignores scripts and styles", async () => {
    const path = await temporaryFile("business.html", [
      "<!doctype html><html><head>",
      "<style>body::before { content: 'Brand: Wrong CSS'; }</style>",
      "<script>window.payload = 'Website: wrong-script.test';</script>",
      "</head><body>",
      "<h1>Business</h1>",
      "<p><strong>Brand:</strong> Example &amp; Partners</p>",
      "<p><strong>Website:</strong> html-client.test</p>",
      "<p><strong>Offer:</strong> AI workflow consulting</p>",
      "</body></html>",
    ].join(""));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(result.document.format).toBe("html");
    expect(candidate(result, "publicBrandName")?.value).toBe("Example & Partners");
    expect(candidate(result, "website")?.value).toBe("https://html-client.test");
    expect(candidate(result, "offerDescription")?.value).toBe("AI workflow consulting");
    expect(result.document.extracted_text).not.toContain("Wrong CSS");
    expect(result.document.extracted_text).not.toContain("wrong-script.test");
  });

  it("preserves Techify HTML headings and scoped labels", async () => {
    const path = await temporaryFile("techify-offer.html", [
      "<h2>Company</h2><p><strong>Name:</strong> Example HTML Platform</p>",
      "<p><strong>Prepared For:</strong> Alex Morgan</p><p><strong>Website:</strong> platform.test</p>",
      "<h2>The Offer</h2><p><strong>Summary:</strong> AI workflow consulting</p>",
      "<p><strong>Core Promise:</strong> Reduce manual work</p>",
      "<h2>The Big Domino</h2><p><strong>Statement:</strong> Manual work can be automated</p>",
      "<h2>Method To Results Name</h2><p><strong>Name:</strong> Workflow Method</p>",
      "<h2>Guarantee &amp; Risk Reversal</h2><p><strong>Guarantee:</strong> Review first</p>",
    ].join(""));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(candidate(result, "publicBrandName")?.value).toBe("Example HTML Platform");
    expect(candidate(result, "offerDescription")?.value).toBe("AI workflow consulting");
    expect(candidate(result, "senderFullName")?.value).toBe("Alex Morgan");
  });

  it("does not use a clearly labelled plain-text example as client data", async () => {
    const path = await temporaryFile("example-and-business.txt", [
      "EXAMPLE",
      "Brand: Wrong Example",
      "Website: wrong-example.test",
      "BUSINESS",
      "Brand: Example Actual Co",
      "Website: actual-client.test",
    ].join("\n"));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(candidate(result, "publicBrandName")?.value).toBe("Example Actual Co");
    expect(candidate(result, "website")?.value).toBe("https://actual-client.test");
  });

  it("reads supported JSON fields without treating unsupported content as truth", async () => {
    const path = await temporaryFile("business.json", JSON.stringify({
      brand: "Example JSON Co",
      website: "www.json-client.test",
      buyer_roles: ["Owner", "President"],
      lead_upload_authorized: true,
      unknown_internal_field: "must not become an answer",
    }));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(candidate(result, "publicBrandName")?.value).toBe("Example JSON Co");
    expect(candidate(result, "website")?.value).toBe("https://www.json-client.test");
    expect(candidate(result, "buyerRoleCategories")?.value).toEqual(["Owner", "President"]);
    expect(result.candidates).toHaveLength(3);
  });

  it("reads the section-based JSON shape exported by Techify Offer Creator", async () => {
    const path = await temporaryFile("techify-offer.json", JSON.stringify({
      sections: [
        { id: "s-company", title: "Company", content: {
          name: "Example Platform Co", prepared_for: "Alex Morgan", website: "platform.test",
        } },
        { id: "s-offer", title: "The Offer", content: {
          summary: "AI workflow consulting", core_promise: "Reduce manual work",
        } },
        { id: "s-domino", title: "The Big Domino", content: { statement: "Manual work can be automated" } },
        { id: "s-method", title: "Method To Results Name", content: { name: "Workflow Method" } },
        { id: "s-guarantee", title: "Guarantee & Risk Reversal", content: { guarantee: "Review first" } },
      ],
    }));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(candidate(result, "publicBrandName")?.value).toBe("Example Platform Co");
    expect(candidate(result, "offerDescription")?.value).toBe("AI workflow consulting");
    expect(candidate(result, "senderFullName")?.value).toBe("Alex Morgan");
  });

  it("reads a portable DOCX fixture", async () => {
    const encoded = await readFile(resolve("tests/setup/fixtures/documents/synthetic-client.docx.base64"), "utf8");
    const path = await temporaryFile("business.docx", Buffer.from(encoded.trim(), "base64"));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(result.document.format).toBe("docx");
    expect(candidate(result, "publicBrandName")?.value).toBe("Example Operations");
    expect(candidate(result, "website")?.value).toBe("https://example-client.test");
    expect(candidate(result, "offerDescription")?.value).toBe("AI workflow consulting");
  });

  it("extracts selectable text from a PDF without a platform-specific command", async () => {
    const path = await temporaryFile("business.pdf", minimalTextPdf("Brand: Example PDF Operations"));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(result.document.format).toBe("pdf");
    expect(candidate(result, "publicBrandName")?.value).toBe("Example PDF Operations");
  });

  it("keeps line structure when reading a selectable Techify-style PDF", async () => {
    const path = await temporaryFile("techify-offer.pdf", minimalTextPdf([
      "Company", "Name: Example PDF Platform", "Prepared For: Alex Morgan", "Website: platform.test",
      "The Offer", "Summary: AI workflow consulting", "Core Promise: Reduce manual work",
      "The Big Domino", "Statement: Manual work can be automated",
      "Method To Results Name", "Name: Workflow Method",
      "Guarantee & Risk Reversal", "Guarantee: Review first",
    ].join("\n")));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(candidate(result, "publicBrandName")?.value).toBe("Example PDF Platform");
    expect(candidate(result, "offerDescription")?.value).toBe("AI workflow consulting");
  });

  it("defers legacy .doc and fails clearly for corrupt or unsupported documents", async () => {
    const legacy = await temporaryFile("business.doc", "synthetic legacy document");
    await expect(importQuestionnaireDocument({ filePath: legacy })).rejects.toThrow("Save it as .docx or PDF");
    const scanned = await temporaryFile("scanned.pdf", "not a PDF");
    await expect(importQuestionnaireDocument({ filePath: scanned })).rejects.toThrow("selectable text");
    const unsupported = await temporaryFile("business.rtf", "synthetic");
    await expect(importQuestionnaireDocument({ filePath: unsupported })).rejects.toThrow("Use an .html");
  });

  it("keeps failed extraction missing instead of silently turning it into none", async () => {
    const path = await temporaryFile("partial.txt", "Brand: Example Partial Co\nWebsite: partial-client.test\n");
    const imported = await importQuestionnaireDocument({ filePath: path });
    const session = seedClientQuestionnaireFromDocument(createClientQuestionnaireSession(), imported);
    expect(session.answers.approvedClaims).toBeUndefined();
    expect(session.fieldResolutions.find((entry) => entry.field_id === "approvedClaims")).toBeUndefined();
    expect(missingRequiredClientInformation(session.answers, session.fieldResolutions)).toContain("approved proof or an explicit none");
  });

  it("rejects secret-like document content and never returns the value", async () => {
    const secret = ["Bear", "er ", "synthetic-document-token-value-1234567890"].join("");
    const path = await temporaryFile("unsafe.txt", `Brand: Example Co\nNotes: ${secret}`);
    await expect(importQuestionnaireDocument({ filePath: path })).rejects.toBeInstanceOf(DocumentImportError);
    await expect(importQuestionnaireDocument({ filePath: path })).rejects.not.toThrow(secret);
    const labeled = await temporaryFile("labeled-secret.txt", "Brand: Example Co\nAPI key: synthetic-placeholder");
    await expect(importQuestionnaireDocument({ filePath: labeled })).rejects.toThrow("credential or secret");
    const json = await temporaryFile("secret.json", JSON.stringify({ brand: "Example Co", api_key: "synthetic-placeholder" }));
    await expect(importQuestionnaireDocument({ filePath: json })).rejects.toThrow("credential or secret");
  });
});

describe("Techify Offer Creator markdown export", () => {
  const fixture = resolve("tests/setup/fixtures/documents/techify-offer-export.md");

  async function importFixture() {
    return importQuestionnaireDocument({ filePath: fixture, importedAt: new Date("2026-09-14T09:00:00Z") });
  }

  it("reads exactly the section-scoped fields it can stand behind", async () => {
    const result = await importFixture();
    expect(result.candidates.map((entry) => entry.fieldId).sort()).toEqual([
      "desiredCta", "offerDescription", "primaryOutcome", "publicBrandName",
      "senderFullName", "targetCompanyTypes",
    ]);
    expect(candidate(result, "publicBrandName")).toMatchObject({ value: "Northwind Automation", status: "confirmed" });
    expect(candidate(result, "offerDescription")).toMatchObject({
      value: "We build and deploy a done-for-you system that follows up with every lead in your pipeline and routes every rep handoff.",
      status: "confirmed",
    });
    // The primary level is listed second, so a position-based reader would fail here.
    expect(candidate(result, "desiredCta")).toMatchObject({ value: "Book your Free Pipeline Leak Scan", status: "confirmed" });
    // A normal export contains an internal scorecard; excluding it is not an error worth reporting.
    expect(result.warnings).toEqual([
      "The document's geography was not specific enough to use, so setup will ask for it.",
    ]);
    expect(result.document.extracted_text).toContain("Offer Scorecard");
  });

  it("saves usable offer facts directly from the document", async () => {
    const result = await importFixture();
    for (const fieldId of ["senderFullName", "primaryOutcome", "targetCompanyTypes"] as const) {
      expect(candidate(result, fieldId)?.status).toBe("confirmed");
      expect(candidate(result, fieldId)?.value).toBeDefined();
    }
    expect(candidate(result, "senderFullName")?.value).toBe("Dana Whitfield");
    expect(String(candidate(result, "primaryOutcome")?.value)).toContain("or the build is free");
  });

  it("leaves a partly understood geography for a normal missing-field question", async () => {
    const result = await importFixture();
    const regions = candidate(result, "targetRegions");
    expect(regions).toBeUndefined();
    expect(result.warnings).toContain(
      "The document's geography was not specific enough to use, so setup will ask for it.",
    );
    const types = candidate(result, "targetCompanyTypes");
    // Company types must come from Core industries, never derived from the geography value.
    expect(types?.raw).toBe("b2b saas revops with messy handoffs");
    expect(JSON.stringify(types?.value)).not.toContain("English-speaking");
  });

  it("does not let ambiguous labels, tier names, or scorecard prose become answers", async () => {
    const result = await importFixture();
    const resolved = JSON.stringify(result.candidates.map((entry) => entry.value));
    for (const forbidden of ["6-20 employees", "$1M+ ARR", "Techify AI", "offer-rules-v3.5.0",
      "Apply for one of", "Mixed ocean", "commercially sound"]) {
      expect(resolved).not.toContain(forbidden);
    }
    // "Name:" also appears under a service tier and under the method section.
    expect(candidate(result, "publicBrandName")?.value).not.toBe("Launch");
    expect(candidate(result, "publicBrandName")?.value).not.toBe("Pipeline Handoff Engine");
    // "Summary:" appears five times inside the scorecard before the real offer summary.
    expect(candidate(result, "offerDescription")?.value).not.toContain("Mixed ocean");
    for (const fieldId of ["website", "senderRole", "campaignName", "expectedMonthlyVolume",
      "approvedClaims", "pendingClaims", "prohibitedClaims", "buyerRoleCategories",
      "employeePreference", "revenueRelevant", "companyExclusions", "qualificationConditions",
      "existingInfrastructureStatus", "deliveryModel"] as const) {
      expect(candidate(result, fieldId)).toBeUndefined();
    }
  });

  it("keeps the three dispatch states distinct and never merges the two parsers", async () => {
    // 1. An ordinary brief keeps the generic flat-label reader.
    const ordinary = await temporaryFile("ordinary.md", [
      "## Company", "Summary: a generic summary", "Name: Generic Co", "Core promise: something",
      "Brand: Generic Co", "Website: generic-client.test",
    ].join("\n"));
    const plain = await importQuestionnaireDocument({ filePath: ordinary });
    expect(candidate(plain, "publicBrandName")?.value).toBe("Generic Co");
    expect(candidate(plain, "website")?.value).toBe("https://generic-client.test");

    // 2. A recognised export that cannot be read fails closed with its own warning, and must not
    //    quietly fall through to the generic reader.
    const unreadable = await temporaryFile("unreadable.md", [
      "## Company", "- **Date:** September 2026", "- **Kicker:** nothing usable",
      "## The Offer", "- **Offer label:** Introducing", "- **Offer name:** Something",
      "## The Big Domino", "- **Statement:** a belief", "## Why This Works", "- **Number:** 01",
      "## Marketing Summary", "- **Label:** Company and offer", "- **Body:** prose",
      "Brand: Should Not Be Read",
    ].join("\n"));
    const failed = await importQuestionnaireDocument({ filePath: unreadable });
    expect(failed.candidates).toEqual([]);
    expect(failed.warnings.join(" ")).toContain("Techify Offer Creator export");
    expect(failed.warnings.join(" ")).not.toContain("No setup facts could be read confidently");
    expect(candidate(failed, "publicBrandName")).toBeUndefined();
  });

  it("reads bold labels in an ordinary brief without inventing labels from bold text", async () => {
    const path = await temporaryFile("bold.md", [
      "- **Brand:** Bold Co",
      "- **Website**: bold-client.test",
      "- **Heads up** read the attached brief",
    ].join("\n"));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(candidate(result, "publicBrandName")?.value).toBe("Bold Co");
    expect(candidate(result, "website")?.value).toBe("https://bold-client.test");
    expect(JSON.stringify(result.candidates)).not.toContain("Heads up");
  });

  it("refuses a call to action when the primary level is not unique", async () => {
    const original = await readFile(fixture, "utf8");
    const path = await temporaryFile("two-primary.md", original.replace("- **Level:** secondary", "- **Level:** primary"));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(candidate(result, "desiredCta")).toBeUndefined();
    expect(candidate(result, "publicBrandName")?.value).toBe("Northwind Automation");
  });

  it("does not treat the earlier numbered Techify offer format as a structured export", async () => {
    const path = await temporaryFile("legacy-offer.md", [
      "## 1. Company Name", "Northwind Automation",
      "## 2. Offer", "A done-for-you handoff engine.",
      "## 11. Big Domino Statement", "Deals die because nobody followed up.",
      "**Bold prose** appears throughout this document.",
    ].join("\n"));
    const result = await importQuestionnaireDocument({ filePath: path });
    expect(result.warnings.join(" ")).not.toContain("Techify Offer Creator export");
  });

  it("rejects a credential hidden behind a bold label", async () => {
    const path = await temporaryFile("bold-secret.md", "- **Brand:** Bold Co\n- **API key:** synthetic-placeholder");
    await expect(importQuestionnaireDocument({ filePath: path })).rejects.toThrow("credential or secret");
  });
});
