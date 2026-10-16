import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Bring a client's repository up to the latest published template.
 *
 * A repository created with "Use this template" shares no history with the template, so it
 * cannot pull. Instead every file the template publishes is compared three ways: the version
 * the client started from (the tag named in `template.json`), the latest published version,
 * and the client's own committed copy.
 *
 * - The template changed a file the client never touched: the file is replaced, added or removed.
 * - The client changed a file the template did not: the client's version is kept.
 * - Both changed it: the two changes are merged line by line, as Git merges branches. Where they
 *   touch the same lines the file is left with standard conflict markers to resolve.
 * - The template removed or replaced a file the client changed or removed, or a binary file both
 *   changed: the client's version is kept and the file is listed for review.
 *
 * Campaign files, `techify.config.json`, `.env` and local setup state are never part of the
 * template, so they are never read or touched. The update refuses to start over uncommitted
 * work, so everything it writes can be reviewed with `git diff` and discarded with Git.
 *
 * Without `--apply` this only reports what would change.
 */

const BASE_REF = "refs/template/base";
const LATEST_REF = "refs/template/latest";

export class TemplateUpdateError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function git(root, args, options = {}) {
  return execFileSync("git", args, {
    cwd: root, encoding: options.buffer ? undefined : "utf8",
    stdio: ["pipe", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024,
  });
}

async function templateInfo(root) {
  let info;
  try {
    info = JSON.parse(await readFile(resolve(root, "template.json"), "utf8"));
  } catch {
    throw new TemplateUpdateError("template_info_missing", "template.json is missing or unreadable.");
  }
  if (typeof info.version !== "string" || !/^\d+\.\d+\.\d+$/.test(info.version)
    || typeof info.repository !== "string" || !info.repository.trim()) {
    throw new TemplateUpdateError("template_info_invalid", "template.json needs a version and a repository.");
  }
  return info;
}

/** Path to blob id for every file in a commit. */
function tree(root, ref) {
  const entries = new Map();
  for (const record of git(root, ["ls-tree", "-r", "-z", ref]).split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    const [, type, sha] = record.slice(0, tab).split(" ");
    if (type === "blob") entries.set(record.slice(tab + 1), sha);
  }
  return entries;
}

function blob(root, sha) {
  return sha === null ? Buffer.alloc(0) : git(root, ["cat-file", "blob", sha], { buffer: true });
}

/**
 * Merge the client's and the template's changes to one file. Returns the merged content and
 * whether conflict markers remain, or null where Git cannot merge the file (binary content).
 */
async function mergeFile(root, scratch, { was, now, mine }, labels) {
  const [minePath, wasPath, nowPath] = ["mine", "base", "latest"].map((name) => resolve(scratch, name));
  await writeFile(minePath, blob(root, mine));
  await writeFile(wasPath, blob(root, was));
  await writeFile(nowPath, blob(root, now));
  const args = ["merge-file", "-p", "-L", labels[0], "-L", labels[1], "-L", labels[2], minePath, wasPath, nowPath];
  try {
    return { content: git(root, args, { buffer: true }), conflicted: false };
  } catch (error) {
    // Exit status is the number of conflicting hunks; a negative status (255) is a refusal.
    if (error.status > 0 && error.status < 128 && error.stdout?.length) {
      return { content: error.stdout, conflicted: true };
    }
    return null;
  }
}

export async function updateTemplate({ root = process.cwd(), apply = false } = {}) {
  // Compare content, not `git status`: a Windows editor's CRLF save of an LF file is reported
  // as modified by status although Git has nothing to commit for it. With nothing uncommitted,
  // the last commit is exactly the client's current copy of every file.
  if (git(root, ["diff", "--name-only", "HEAD"]).trim()
    || git(root, ["ls-files", "--others", "--exclude-standard"]).trim()) {
    throw new TemplateUpdateError("worktree_not_clean",
      "Save and commit your current work before updating the template.");
  }
  const current = await templateInfo(root);
  try {
    git(root, ["fetch", "--no-tags", "--quiet", current.repository,
      `+refs/tags/v${current.version}:${BASE_REF}`, `+refs/heads/main:${LATEST_REF}`]);
  } catch {
    throw new TemplateUpdateError("template_fetch_failed",
      `Could not download version ${current.version} and the latest template from ${current.repository}.`);
  }
  const latestInfo = JSON.parse(git(root, ["show", `${LATEST_REF}:template.json`]));
  const base = tree(root, BASE_REF);
  const latest = tree(root, LATEST_REF);
  const local = tree(root, "HEAD");
  const paths = [...new Set([...base.keys(), ...latest.keys()])].sort();
  const labels = ["your version", `template ${current.version}`, `template ${latestInfo.version}`];

  const plan = { add: [], update: [], remove: [], merged: [], conflicts: [], review: [], keptClientChanges: [] };
  const writes = new Map();
  const scratch = await mkdtemp(resolve(tmpdir(), "template-update-"));
  try {
    for (const path of paths) {
      const was = base.get(path) ?? null;
      const now = latest.get(path) ?? null;
      const mine = local.get(path) ?? null;
      if (was === now) {
        if (mine !== was) plan.keptClientChanges.push(path);
        continue;
      }
      if (mine === now) continue;
      if (mine === was) {
        if (now === null) plan.remove.push(path);
        else {
          (was === null ? plan.add : plan.update).push(path);
          writes.set(path, blob(root, now));
        }
        continue;
      }
      const merge = mine !== null && now !== null ? await mergeFile(root, scratch, { was, now, mine }, labels) : null;
      if (merge === null) {
        plan.review.push(path);
        continue;
      }
      (merge.conflicted ? plan.conflicts : plan.merged).push(path);
      writes.set(path, merge.content);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  // Each release commit is titled with its version and lists its changes in the body.
  const notes = git(root, ["log", "--reverse", "--format=%B%x1e", `${BASE_REF}..${LATEST_REF}`])
    .split("\x1e").map((message) => message.trim()).filter(Boolean)
    .flatMap((message) => message.split("\n").filter((line) => line.trim())
      .map((line, index) => (index === 0 ? line : `  ${line.trim()}`)));
  const result = {
    from: current.version, to: latestInfo.version,
    upToDate: writes.size + plan.remove.length + plan.review.length === 0,
    notes,
    ...plan, applied: false,
  };
  if (!apply || writes.size + plan.remove.length === 0) return result;
  for (const [path, content] of writes) {
    const target = resolve(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  for (const path of plan.remove) await rm(resolve(root, path), { force: true });
  return { ...result, applied: true };
}

function report(result) {
  const lines = [`Template version: ${result.from} -> ${result.to}`];
  if (result.upToDate) return [...lines, "Already up to date. Nothing to change."].join("\n");
  if (result.notes.length) lines.push("What changed:", ...result.notes);
  lines.push(`Files to add: ${result.add.length}, update: ${result.update.length}, remove: ${result.remove.length}`);
  const list = (heading, paths) => {
    if (paths.length) lines.push(heading, ...paths.map((path) => `  ${path}`));
  };
  list("Your changes merged with the template's changes:", result.merged);
  list("Changed on the same lines here and in the template (resolve the conflict markers):", result.conflicts);
  list("Your version kept; the template removed or replaced it (review):", result.review);
  list("Your own changes kept (the template did not change these files):", result.keptClientChanges);
  if (!result.applied) lines.push("Preview only. Run again with --apply to update.");
  else if (result.conflicts.length) lines.push("Update applied. Resolve the conflicts, then test, commit and push.");
  else lines.push("Update applied. Review, test, commit and push.");
  return lines.join("\n");
}

async function main() {
  try {
    const result = await updateTemplate({ apply: process.argv.includes("--apply") });
    process.stdout.write(`${report(result)}\n`);
    if (result.applied && result.conflicts.length) process.exitCode = 2;
  } catch (error) {
    const code = error instanceof TemplateUpdateError ? error.code : "template_update_failed";
    process.stderr.write(`${code}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main();
