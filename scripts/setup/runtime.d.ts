declare const process: {
  argv: string[];
  env: Record<string, string | undefined>;
  cwd(): string;
  execPath: string;
  platform: string;
  exitCode?: number;
  pid: number;
  stdin: {
    [Symbol.asyncIterator](): AsyncIterator<string>;
    isTTY?: boolean;
    off(event: "data", listener: (data: string) => void): void;
    on(event: "data", listener: (data: string) => void): void;
    pause(): void;
    resume(): void;
    setEncoding(encoding: "utf8"): void;
    setRawMode?(enabled: boolean): void;
  };
  stdout: {
    isTTY?: boolean;
    write(value: string): void;
  };
  stderr: {
    write(value: string): void;
  };
  version: string;
};

declare module "node:module" {
  export function createRequire(url: string): (specifier: string) => unknown;
}

declare module "node:child_process" {
  type DataListener = (chunk: Uint8Array) => void;
  type ErrorListener = (error: Error) => void;
  type CloseListener = (exitCode: number | null) => void;

  export function spawn(
    command: string,
    args: string[],
    options: {
      cwd?: string;
      detached?: boolean;
      env?: Record<string, string | undefined>;
      stdio?: "ignore" | Array<"ignore" | "pipe" | "inherit">;
      windowsHide?: boolean;
    },
  ): {
    stdout: { on(event: "data", listener: DataListener): void };
    stderr: { on(event: "data", listener: DataListener): void };
    on(event: "error", listener: ErrorListener): void;
    once(event: "error", listener: ErrorListener): void;
    once(event: "close", listener: CloseListener): void;
    kill(): void;
    unref(): void;
  };

  export function spawnSync(
    command: string,
    args: string[],
    options: {
      cwd?: string;
      encoding: "utf8";
      env?: Record<string, string | undefined>;
      input?: string;
      shell?: boolean;
      timeout?: number;
      stdio?: Array<"ignore" | "pipe" | "inherit">;
    },
  ): { status: number | null; stdout: string; stderr: string; error?: Error; signal?: string | null };
}

declare module "node:fs" {
  export const constants: { W_OK: number; COPYFILE_EXCL: number };
}

declare module "node:fs/promises" {
  export function access(path: string, mode?: number): Promise<void>;
  export function chmod(path: string, mode: number): Promise<void>;
  export function copyFile(source: string, destination: string, mode?: number): Promise<void>;
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  export function readFile(path: string, encoding: "utf8"): Promise<string>;
  export function readFile(path: string): Promise<Uint8Array>;
  export function realpath(path: string): Promise<string>;
  export function readdir(path: string): Promise<string[]>;
  export function rename(oldPath: string, newPath: string): Promise<void>;
  export function rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<void>;
  export function stat(path: string): Promise<{ isDirectory(): boolean; isFile(): boolean; mode: number; size: number }>;
  export function writeFile(
    path: string,
    data: string,
    options?: { encoding?: "utf8"; flag?: string; mode?: number },
  ): Promise<void>;
}

declare module "node:crypto" {
  export function createHash(algorithm: "sha256"): {
    update(value: string | Uint8Array): { digest(encoding: "hex"): string };
  };
  export function randomUUID(): string;
  export function randomBytes(size: number): { toString(encoding: "hex"): string };
}

declare module "node:os" {
  export function homedir(): string;
}

declare module "node:path" {
  export function basename(path: string): string;
  export function dirname(path: string): string;
  export function extname(path: string): string;
  export function resolve(...paths: string[]): string;
}

declare module "node:readline/promises" {
  export function createInterface(options: {
    input: typeof process.stdin;
    output: typeof process.stdout;
  }): {
    question(prompt: string): Promise<string>;
    close(): void;
  };
}
