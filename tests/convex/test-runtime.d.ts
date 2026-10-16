// Minimal ambient declarations for the Convex test project, mirroring the
// hand-written runtime shims in pipeline/src/node-runtime.d.ts and
// scripts/setup/runtime.d.ts. The repository does not depend on @types/node.

declare const process: {
  env: Record<string, string | undefined>;
};

declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function readdirSync(path: string): string[];
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
}

interface ImportMeta {
  dirname: string;
  glob(pattern: string): Record<string, () => Promise<unknown>>;
}
