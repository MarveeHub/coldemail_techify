import { spawnSync } from "node:child_process";

const GITHUB_REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function parseGitHubRepository(remote: string): string {
  const normalized = remote.trim().replace(/\/$/, "").replace(/\.git$/, "");
  const match = /github\.com(?::|\/)([^/\s]+\/[^/\s]+)$/.exec(normalized);
  const repository = match?.[1];
  if (!repository || !GITHUB_REPOSITORY.test(repository)) {
    throw new Error("The Git origin must be a GitHub repository before Railway can be planned.");
  }
  return repository;
}

export function currentGitHubRepository(): string {
  const result = spawnSync("git", ["remote", "get-url", "origin"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0 || !result.stdout.trim()) {
    throw new Error("The Git origin could not be read before Railway was planned.");
  }
  return parseGitHubRepository(result.stdout);
}
