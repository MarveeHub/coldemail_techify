import { chmod, copyFile } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const source = resolve(root, ".env.example");
const destination = resolve(root, ".env");

async function main(): Promise<void> {
  let created = false;
  try {
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    created = true;
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
  }
  await chmod(destination, 0o600);
  process.stdout.write(`${JSON.stringify({
    status: created ? "created" : "already_exists",
    file: ".env",
    requiredClientEntries: ["INSTANTLY_API_KEY", "APIFY_API_TOKEN"],
    // Needed only to buy new inboxes; the user's own inboxes already in Instantly do not need it.
    optionalClientEntries: ["INBOX_INSIDERS_API_KEY"],
    message: created
      ? "The local credential file is ready. The client can open .env in the editor and replace the Instantly and Apify placeholders, and the Inbox Insiders placeholder if they will buy new inboxes."
      : "The existing local credential file was preserved. Do not overwrite it. The client can open .env in the editor and complete any missing provider entries.",
  }, null, 2)}\n`);
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : "The local credential file could not be prepared.";
  process.stderr.write(`${JSON.stringify({ status: "error", message })}\n`);
  process.exitCode = 1;
});
