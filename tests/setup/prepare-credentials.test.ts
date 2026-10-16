import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const script = resolve("scripts/setup/prepare-credentials.ts");

describe("IDE credential-file preparation", () => {
  it("creates .env once and never overwrites client values", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "techify-credentials-"));
    await writeFile(resolve(root, ".env.example"), "INSTANTLY_API_KEY=<YOUR_KEY>\n");

    const first = await run(process.execPath, [script], { cwd: root });
    expect(JSON.parse(first.stdout)).toMatchObject({ status: "created", file: ".env" });
    expect(await readFile(resolve(root, ".env"), "utf8")).toContain("<YOUR_KEY>");

    await writeFile(resolve(root, ".env"), "INSTANTLY_API_KEY=client-value\n");
    const second = await run(process.execPath, [script], { cwd: root });
    expect(JSON.parse(second.stdout)).toMatchObject({ status: "already_exists" });
    expect(await readFile(resolve(root, ".env"), "utf8")).toBe("INSTANTLY_API_KEY=client-value\n");
  });
});
