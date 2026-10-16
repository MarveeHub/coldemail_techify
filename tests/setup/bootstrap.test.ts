import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("agent-owned machine bootstrap", () => {
  it("keeps the Windows bootstrap on Node 24 and lockfile installation", async () => {
    const source = await readFile(resolve("scripts/bootstrap/setup-windows.ps1"), "utf8");
    expect(source).toContain("OpenJS.NodeJS.LTS");
    expect(source).toMatch(/\$nodeMajor -ne 24/);
    expect(source).toContain("ci --no-audit --no-fund");
    expect(source).not.toMatch(/\.env|API_KEY|TOKEN|SECRET/);
  });

  it("checks the current Windows session without reinstalling dependencies", () => {
    if (process.platform !== "win32") return;
    const result = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy", "Bypass",
        "-File", resolve("scripts/bootstrap/setup-windows.ps1"),
        "-SkipDependencyInstall",
      ],
      { encoding: "utf8", cwd: process.cwd() },
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    expect(report).toMatchObject({ status: "ready", dependencies: "skipped" });
    expect(report.node).toMatch(/^v24\./);
  });

  it("provides a macOS bootstrap with the same Node and lockfile contract", async () => {
    const source = await readFile(resolve("scripts/bootstrap/setup-macos.sh"), "utf8");
    expect(source).toContain("brew install node@24");
    expect(source).toContain("npm ci --no-audit --no-fund");
    expect(source).not.toMatch(/\.env|API_KEY|TOKEN|SECRET/);
  });
});
