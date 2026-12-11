import { cp, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const ROOT = process.cwd();
const OUTPUT = resolve(ROOT, ".starter-export");

const TOP_LEVEL_ALLOWLIST = new Set([
  ".dockerignore", ".env.example", ".gitattributes", ".gitignore", ".nvmrc", ".railway",
  "AGENTS.md", "CLAUDE.md", "Dockerfile", "RAILWAY.md", "README.md", "RENDER.md",
  "convex", "docs", "package-lock.json", "package.json", "pipeline", "scripts",
  "skills", "template.json", "tests", "vitest.config.mts",
]);

const EXCLUDED_RELATIVE_PATHS = new Set([
  "scripts/campaigns",
]);

const TEXT_EXTENSIONS = new Set([
  "", ".css", ".d.ts", ".html", ".js", ".json", ".md", ".mjs", ".py", ".sh",
  ".ts", ".tsx", ".txt", ".yml", ".yaml",
]);

const FORBIDDEN_CONTENT = [
  { label: "old repository name", pattern: new RegExp(["techify", "cold", "email", "starter"].join("-"), "i") },
  { label: "excluded QA campaign", pattern: new RegExp(["qa", "apify", "live", "test"].join("-"), "i") },
  { label: "named client", pattern: new RegExp(`\\b${["Ma", "tt"].join("")}\\b`, "i") },
  { label: "Windows machine path", pattern: /[A-Za-z]:\\(?:Users|GitHub)\\/ },
  { label: "macOS user path", pattern: /\/Users\/[^/\s]+\// },
];

function portable(path) {
  return relative(ROOT, path).split(sep).join("/");
}

function extension(path) {
  const name = basename(path);
  if (name.endsWith(".d.ts")) return ".d.ts";
  const at = name.lastIndexOf(".");
  return at < 0 ? "" : name.slice(at).toLowerCase();
}

function excluded(path) {
  const rel = portable(path);
  const segments = rel.split("/");
  if (segments.includes("__pycache__") || rel.endsWith(".pyc")) return true;
  for (const excludedPath of EXCLUDED_RELATIVE_PATHS) {
    if (rel === excludedPath || rel.startsWith(`${excludedPath}/`)) return true;
  }
  return false;
}

async function copyAllowed(path) {
  if (excluded(path)) return;
  const rel = portable(path);
  const destination = resolve(OUTPUT, rel);
  const info = await stat(path);
  if (info.isDirectory()) {
    await mkdir(destination, { recursive: true });
    for (const name of await readdir(path)) await copyAllowed(join(path, name));
    return;
  }
  await mkdir(dirname(destination), { recursive: true });
  await cp(path, destination, { force: false });
}

async function scan(path, findings) {
  const info = await stat(path);
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await scan(join(path, name), findings);
    return;
  }
  if (!TEXT_EXTENSIONS.has(extension(path))) return;
  const text = await readFile(path, "utf8");
  for (const rule of FORBIDDEN_CONTENT) {
    if (rule.pattern.test(text)) findings.push(`${portable(path)}: ${rule.label}`);
  }
}

async function main() {
  await rm(OUTPUT, { recursive: true, force: true });
  await mkdir(OUTPUT, { recursive: true });

  for (const name of TOP_LEVEL_ALLOWLIST) await copyAllowed(resolve(ROOT, name));

  const findings = [];
  await scan(OUTPUT, findings);
  if (findings.length > 0) {
    throw new Error(`Template export safety scan failed:\n${findings.map((item) => `- ${item}`).join("\n")}`);
  }

  process.stdout.write(`Template exported safely to ${OUTPUT}\n`);
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
