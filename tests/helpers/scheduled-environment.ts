import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * The environment a Railway firing actually needs, recovered from the runtime's own code.
 *
 * Shared rather than restated, because the bug this exists to prevent was a restatement: the
 * documentation listed six variables, the tests checked that the documentation listed those
 * six, and the seventh — the Convex deploy key the environment check reads — was missing from
 * both. Every test that asserts something about the client's Railway variables now starts from
 * this function, so there is one place that can be wrong and it is derived from the code.
 *
 * It uses only the Node surface this project already declares, so it needs nothing added to
 * the shared runtime declarations.
 */

export const SCHEDULED_ENTRY = resolve(process.cwd(), "pipeline/src/scheduled-cli.ts");

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Every local module the scheduled entry point can reach, including type-only imports. */
export async function reachableModules(entry: string = SCHEDULED_ENTRY): Promise<string[]> {
  const seen = new Set<string>();
  const pending = [entry];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    const source = await readFile(current, "utf8");
    const specifiers = [
      ...source.matchAll(/from\s+"(\.[^"]+)"/g),
      ...source.matchAll(/import\s*\(\s*"(\.[^"]+)"/g),
    ].map((match) => match[1]!);
    for (const specifier of specifiers) {
      // `resolve(file, "..")` is the directory, which keeps this to the declared path surface.
      const base = resolve(current, "..", specifier);
      for (const candidate of [`${base}.ts`, resolve(base, "index.ts")]) {
        if (await exists(candidate)) { pending.push(candidate); break; }
      }
    }
  }
  return [...seen].sort();
}

/**
 * The environment variable names a source file reads.
 *
 * Deliberately syntactic, and deliberately biased toward over-reporting. It understands the
 * two shapes this runtime uses — `required(environment, "X")` and `environment.X` — and a name
 * it reports in error fails loudly and is easy to explain, whereas one it misses is exactly the
 * defect this guards against.
 */
export function environmentReads(source: string): string[] {
  const names = new Set<string>();
  for (const match of source.matchAll(/required\(\s*[A-Za-z_$][\w$.]*\s*,\s*"([A-Z][A-Z0-9_]*)"\s*\)/g)) {
    names.add(match[1]!);
  }
  for (const match of source.matchAll(/(?:^|[^\w$.])(?:\w+\.)?environment(?:Variables)?\.([A-Z][A-Z0-9_]{2,})/gm)) {
    names.add(match[1]!);
  }
  return [...names];
}

/**
 * Every variable a client must set on the Railway service, sorted.
 *
 * The result is compared with the deployment contract so code and setup guidance stay aligned.
 */
export async function scheduledRuntimeVariables(): Promise<string[]> {
  const names = new Set<string>();
  for (const module of await reachableModules()) {
    for (const name of environmentReads(await readFile(module, "utf8"))) {
      names.add(name);
    }
  }
  return [...names].sort();
}
