declare const process: {
  argv: string[];
  env: Record<string, string | undefined>;
  cwd(): string;
  execPath: string;
  platform: string;
  exitCode?: number;
};

declare module "node:fs/promises" {
  export function readFile(path: string, encoding: "utf8"): Promise<string>;
  export function access(path: string): Promise<void>;
  export function readdir(path: string): Promise<string[]>;
  export function readdir(path: string, options: { recursive: true }): Promise<string[]>;
  export function writeFile(path: string, data: string, encoding: "utf8"): Promise<void>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  export function rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
  export function rename(from: string, to: string): Promise<void>;
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
}

declare module "node:os" {
  export function tmpdir(): string;
}

declare module "node:child_process" {
  export function spawnSync(
    command: string,
    args: string[],
    options: {
      encoding: "utf8";
      stdio?: Array<"ignore" | "pipe" | "inherit">;
    },
  ): { status: number | null; stdout: string; stderr: string; error?: Error; signal?: string | null };
  export function execFile(
    file: string,
    args: string[],
    options: { cwd: string; encoding: "utf8" },
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ): void;
}

declare module "node:crypto" {
  export function createHash(algorithm: "sha256"): {
    update(value: string): { digest(encoding: "hex"): string };
  };
}
