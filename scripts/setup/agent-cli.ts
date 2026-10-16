import {
  answerAgentSetup,
  approveAgentSetup,
  reviewAgentSetup,
  startOrResumeAgentSetup,
  validateAgentCredentials,
  type AgentAnswerRequest,
} from "./agent.ts";
import { runAgentConvexSetup, type AgentConvexRequest } from "./convex/agent.ts";

async function readStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

async function stdinJson(): Promise<Record<string, unknown>> {
  const raw = await readStdin();
  if (!raw.trim()) throw new Error("This operation needs a JSON request on standard input.");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error("The setup request is not valid JSON."); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The setup request must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

async function optionalStdinJson(): Promise<Record<string, unknown>> {
  const raw = await readStdin();
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Report the same stable error as required JSON operations.
  }
  throw new Error("The setup request is not valid JSON.");
}

async function main(): Promise<void> {
  const operation = process.argv[2];
  const repositoryRoot = process.cwd();
  let result: unknown;
  if (operation === "start" || operation === "campaign") {
    const documentFlag = process.argv.indexOf("--document");
    result = await startOrResumeAgentSetup({
      repositoryRoot,
      ...(operation === "campaign" ? { beginCampaign: true } : {}),
      ...(documentFlag >= 0 && process.argv[documentFlag + 1]
        ? { documentPath: process.argv[documentFlag + 1] }
        : {}),
    });
  } else if (operation === "credentials") {
    result = await validateAgentCredentials({ repositoryRoot });
  } else if (operation === "database") {
    result = await runAgentConvexSetup(repositoryRoot, await optionalStdinJson() as AgentConvexRequest);
  } else if (operation === "answer") {
    result = await answerAgentSetup({ repositoryRoot, request: await stdinJson() as AgentAnswerRequest });
  } else if (operation === "review") {
    result = await reviewAgentSetup({ repositoryRoot });
  } else if (operation === "approve") {
    const request = await stdinJson();
    result = await approveAgentSetup({
      repositoryRoot,
      reviewToken: String(request.reviewToken ?? ""),
      reviewGeneratedAt: String(request.reviewGeneratedAt ?? ""),
      approvalPhrase: String(request.approvalPhrase ?? ""),
    });
  } else {
    throw new Error("Use one setup operation: start, credentials, database, campaign, answer, review, or approve.");
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : "Setup could not continue safely.";
  process.stderr.write(`${JSON.stringify({ status: "error", message })}\n`);
  process.exitCode = 1;
});
