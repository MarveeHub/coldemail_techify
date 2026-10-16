/**
 * The few runtime surfaces the SOP build uses that the setup wizard does not. This project
 * declares what it uses by hand rather than pulling in the whole Node type surface, so a new
 * capability is a deliberate line here rather than an accident.
 */
declare module "node:buffer" {
  export const Buffer: {
    from(data: Uint8Array): { toString(encoding: "base64"): string };
  };
}

declare module "node:url" {
  /** Turns a `file:` URL into a path in the host's own form, which `URL.pathname` does not. */
  export function fileURLToPath(url: string | URL): string;
}
