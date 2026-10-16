import { createHash } from "node:crypto";
import { apifyContractDrift } from "../reviewed-apify-contracts";

export const APIFY_V2_BASE_URL = "https://api.apify.com/v2";

export type ProviderRunStatus = "prepared" | "attempted" | "complete" | "failed" | "needs_review";

export type ProviderRunSnapshot = {
  providerRunId: string;
  provider: "apify";
  operation: string;
  requestId: string;
  requestSha256: string;
  actorId: string | null;
  buildId: string | null;
  status: ProviderRunStatus;
  externalRunId: string | null;
  datasetId: string | null;
  recordCap: number;
  costCapMicroUsd: number;
  requestedCount: number;
  estimatedCostMicroUsd: number;
  candidateSourceKeys?: string[] | null;
  actualCount: number | null;
  actualCostMicroUsd: number | null;
  providerStatusRaw: string | null;
  capBreached: boolean;
  errorCode: string | null;
  /** Sanitized provider error details only. Never a raw response body. */
  providerDiagnosticJson?: string | null;
  reused?: boolean;
};

export type PrepareProviderRunInput = {
  provider: "apify";
  operation: string;
  requestId: string;
  requestSha256: string;
  actorId: string;
  buildId: string;
  recordCap: number;
  costCapMicroUsd: number;
  requestedCount: number;
  estimatedCostMicroUsd: number;
  candidateSourceKeys?: string[];
};

export interface ProviderRunStateClient {
  prepareProviderRequest(input: PrepareProviderRunInput): Promise<ProviderRunSnapshot>;
  getProviderRequest(requestId: string): Promise<ProviderRunSnapshot | null>;
  markProviderRequestAttempted(providerRunId: string): Promise<ProviderRunSnapshot>;
  recordProviderRequestExternalRun(input: {
    providerRunId: string;
    externalRunId: string;
    datasetId?: string;
    providerStatusRaw?: string;
  }): Promise<ProviderRunSnapshot>;
  completeProviderRequest(input: {
    providerRunId: string;
    externalRunId?: string;
    datasetId?: string;
    actualCount: number;
    actualCostMicroUsd: number;
    providerStatusRaw?: string;
  }): Promise<ProviderRunSnapshot>;
  failProviderRequest(input: {
    providerRunId: string;
    errorCode: string;
    actualCount: number;
    actualCostMicroUsd: number;
    providerStatusRaw?: string;
    providerDiagnosticJson?: string;
  }): Promise<ProviderRunSnapshot>;
  markProviderRequestNeedsReview(input: {
    providerRunId: string;
    reasonCode: string;
    providerStatusRaw?: string;
    /** Whatever the provider did state, so a half-known outcome is not charged in full. */
    actualCount?: number;
    actualCostMicroUsd?: number;
  }): Promise<ProviderRunSnapshot>;
}

export type ApifyTransport = (url: string, init: RequestInit) => Promise<Response>;

export type ApifyClientOptions = {
  apiToken: string;
  timeoutMs?: number;
  transport?: ApifyTransport;
  now?: () => number;
  /** Test fixtures may bypass live public metadata drift checks. Production must use the default. */
  contractAudit?: "enforce" | "skip_for_test";
};

export type ApifyStatus = "READY" | "RUNNING" | "SUCCEEDED" | "FAILED" | "TIMING-OUT" | "TIMED-OUT" | "ABORTING" | "ABORTED";

type ApifyRun = {
  id: string;
  status: ApifyStatus;
  datasetId: string | null;
  usageTotalUsd: number | null;
  outputItems: number | null;
  payPerEventBilling: {
    primaryEventCount: number;
    /** Harvest bills profile and profile-with-email as two mutually exclusive events. */
    harvestProfileEventCount: number;
    oneTimeEventsSettled: boolean;
    billedCostMicroUsd: number | null;
  } | null;
  /** The immutable build the provider says it ran. Checked against the approved one. */
  buildId: string | null;
  /** When the run ended, in epoch milliseconds, or null while it runs or if unreported. */
  finishedAt: number | null;
};

function payPerEventBilling(data: Record<string, unknown>): ApifyRun["payPerEventBilling"] {
  const pricing = typeof data.pricingInfo === "object" && data.pricingInfo !== null && !Array.isArray(data.pricingInfo)
    ? data.pricingInfo as Record<string, unknown>
    : {};
  if (pricing.pricingModel !== "PAY_PER_EVENT") return null;
  const perEvent = typeof pricing.pricingPerEvent === "object" && pricing.pricingPerEvent !== null
    && !Array.isArray(pricing.pricingPerEvent)
    ? pricing.pricingPerEvent as Record<string, unknown>
    : {};
  const events = typeof perEvent.actorChargeEvents === "object" && perEvent.actorChargeEvents !== null
    && !Array.isArray(perEvent.actorChargeEvents)
    ? perEvent.actorChargeEvents as Record<string, unknown>
    : {};
  const counts = typeof data.chargedEventCounts === "object" && data.chargedEventCounts !== null
    && !Array.isArray(data.chargedEventCounts)
    ? data.chargedEventCounts as Record<string, unknown>
    : {};
  let primaryEventCount = 0;
  let harvestProfileEventCount = 0;
  let oneTimeEventsSettled = true;
  let billedCostMicroUsd: number | null = 0;
  for (const [name, raw] of Object.entries(events)) {
    const event = typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : {};
    const count = counts[name] === undefined ? 0 : optionalCount(counts[name]) ?? 0;
    if (event.isPrimaryEvent === true) primaryEventCount += count;
    if (name === "profile" || name === "profile_with_email") harvestProfileEventCount += count;
    if (event.isOneTimeEvent === true && count < 1) oneTimeEventsSettled = false;
    if (count > 0) {
      const price = optionalNonnegative(event.eventPriceUsd);
      if (price === null || billedCostMicroUsd === null) billedCostMicroUsd = null;
      else billedCostMicroUsd += usdToMicroUsd(price) * count;
    }
  }
  if (Object.entries(counts).some(([name, count]) => !Object.hasOwn(events, name) && Number(count) > 0)) {
    billedCostMicroUsd = null;
  }
  return { primaryEventCount, harvestProfileEventCount, oneTimeEventsSettled, billedCostMicroUsd };
}

export class ApifyProofError extends Error {
  constructor(
    public readonly code: string,
    public readonly diagnostic?: ApifySafeDiagnostic,
  ) {
    super(code);
    this.name = "ApifyProofError";
  }
}

export type ApifySafeDiagnostic = {
  httpStatus: number;
  errorType: string | null;
  message: string | null;
  approvalUrl?: string;
};

function safeApprovalUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed = new URL(value.replace(/[),.;]+$/, ""));
    if (parsed.protocol !== "https:" || parsed.hostname !== "console.apify.com"
      || !parsed.pathname.startsWith("/actors/")) return undefined;
    const approve = parsed.searchParams.get("approvePermissions") === "true"
      ? "?approvePermissions=true"
      : "";
    return `${parsed.origin}${parsed.pathname}${approve}`;
  } catch {
    return undefined;
  }
}

function safeErrorText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const redacted = value
    .replace(/https?:\/\/[^\s]+/gi, "[link]")
    .replace(/\bBearer\s+[^\s]+/gi, "Bearer [redacted]")
    .replace(/\bapify_api_[A-Za-z0-9_-]+\b/g, "[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return redacted ? redacted.slice(0, 300) : null;
}

function safeErrorType(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{0,99}$/.test(normalized) ? normalized : null;
}

export function sanitizeApifyError(args: {
  httpStatus: number;
  body: unknown;
  requestPath?: string;
}): ApifySafeDiagnostic {
  const body = typeof args.body === "object" && args.body !== null && !Array.isArray(args.body)
    ? args.body as Record<string, unknown>
    : {};
  const nested = typeof body.error === "object" && body.error !== null && !Array.isArray(body.error)
    ? body.error as Record<string, unknown>
    : {};
  const data = typeof nested.data === "object" && nested.data !== null && !Array.isArray(nested.data)
    ? nested.data as Record<string, unknown>
    : {};
  const errorType = safeErrorType(nested.type ?? body.type);
  const rawMessage = nested.message ?? body.message;
  const message = safeErrorText(rawMessage);
  const candidates = [data.approvalUrl, nested.approvalUrl, nested.url, body.approvalUrl, body.url];
  if (typeof rawMessage === "string") candidates.push(...(rawMessage.match(/https?:\/\/[^\s]+/gi) ?? []));
  let approvalUrl = candidates.map(safeApprovalUrl).find((value) => value !== undefined);
  if (!approvalUrl && errorType === "full-permission-actor-not-approved" && args.requestPath) {
    const actor = /^\/acts\/([^/]+)\//.exec(args.requestPath)?.[1];
    if (actor && /^[A-Za-z0-9_-]+~[A-Za-z0-9_-]+$/.test(actor)) {
      approvalUrl = `https://console.apify.com/actors/${actor}`;
    }
  }
  return {
    httpStatus: args.httpStatus,
    errorType,
    message,
    ...(approvalUrl ? { approvalUrl } : {}),
  };
}

export function serializedApifyDiagnostic(error: unknown): string | undefined {
  if (!(error instanceof ApifyProofError) || !error.diagnostic) return undefined;
  return JSON.stringify(error.diagnostic);
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ApifyProofError("apify_response_invalid");
  }
  return value as Record<string, unknown>;
}

function boundedId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || !/^[A-Za-z0-9_-]+$/.test(value.trim())) {
    throw new ApifyProofError(`apify_${label}_invalid`);
  }
  return value.trim();
}

function optionalNonnegative(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ApifyProofError("apify_response_invalid");
  }
  return value;
}

function optionalCount(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new ApifyProofError("apify_response_invalid");
  return value as number;
}

function usdToMicroUsd(value: number): number {
  const result = Math.round(value * 1_000_000);
  if (!Number.isSafeInteger(result) || result < 0) throw new ApifyProofError("apify_cost_invalid");
  return result;
}

function microUsdForQuery(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) throw new ApifyProofError("apify_cost_cap_invalid");
  const whole = Math.floor(value / 1_000_000);
  const fraction = String(value % 1_000_000).padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}

function parseRun(value: unknown): ApifyRun {
  const root = record(value);
  const data = record(root.data);
  const status = data.status;
  if (typeof status !== "string" || !new Set<ApifyStatus>([
    "READY", "RUNNING", "SUCCEEDED", "FAILED", "TIMING-OUT", "TIMED-OUT", "ABORTING", "ABORTED",
  ]).has(status as ApifyStatus)) {
    throw new ApifyProofError("apify_response_invalid");
  }
  const stats = data.stats === undefined || data.stats === null ? {} : record(data.stats);
  return {
    id: boundedId(data.id, "run_id"),
    status: status as ApifyStatus,
    datasetId: data.defaultDatasetId === undefined || data.defaultDatasetId === null
      ? null
      : boundedId(data.defaultDatasetId, "dataset_id"),
    usageTotalUsd: optionalNonnegative(data.usageTotalUsd),
    outputItems: optionalCount(stats.outputItems),
    payPerEventBilling: payPerEventBilling(data),
    buildId: data.buildId === undefined || data.buildId === null
      ? null
      : boundedId(data.buildId, "build_id"),
    finishedAt: typeof data.finishedAt === "string" && Number.isFinite(Date.parse(data.finishedAt))
      ? Date.parse(data.finishedAt)
      : null,
  };
}

/**
 * A build reference the run API accepts, derived from the immutable build we approved.
 *
 * The two are not interchangeable. The campaign approves an immutable build id, which is the
 * only thing that identifies one exact set of code forever; the run API's `build` parameter
 * instead takes a tag or a version number. Sending the id was rejected outright by the live
 * API, so it is resolved here — and the resolution is verified rather than trusted.
 */
export type ApprovedBuildReference = {
  /** The immutable build the campaign approved. Never derived, always the input. */
  buildId: string;
  /** The version number that names exactly that build, for the `build` parameter. */
  reference: string;
};

/** Version numbers only. A tag such as `latest` moves, so it can never be a pin. */
const BUILD_VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const FORBIDDEN_BUILD_REFERENCES = new Set(["latest", "beta", "alpha", "dev", "version-0", "version-1"]);

function actorPathId(actorId: string): string {
  const match = /^([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/.exec(actorId);
  if (!match) throw new ApifyProofError("apify_actor_id_invalid");
  return `${match[1]}~${match[2]}`;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => [key, stable(child)]));
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

/**
 * The request fingerprint, shared with bounded sourcing so both paths identify a call by
 * the same rule: key order never matters, but any change to a value does.
 */
export function canonicalRequestSha256(value: unknown): string {
  return sha256(value);
}

/**
 * Which call produced a rejection. Actor identity can only be judged on the request
 * that creates the run: a 404 while polling means our own run vanished after it may
 * already have spent, which is never a statement about the actor's availability.
 */
type RequestPhase = "start" | "in_flight";

function rejectionCode(status: number, phase: RequestPhase): string {
  // Once a run exists, no rejection about it can be attributed to the actor and no
  // claim can be made about what it spent. Every in-flight refusal, authentication
  // included, becomes one uncertain outcome for a human to reconcile.
  if (phase !== "start") return "apify_in_flight_request_rejected";
  // Authentication is a credential problem, never actor availability.
  if (status === 401) return "apify_authentication_failed";
  if (status === 404) return "apify_actor_not_found";
  if (status === 403) return "apify_actor_forbidden";
  return "apify_request_rejected";
}

/**
 * Non-blocking Actor control, for runs too long to sit in one process.
 *
 * A scheduled container cannot be asked to hold a connection open for a quarter of an
 * hour, and if it is killed the run it paid for becomes unfindable. So a run is started
 * and returned as soon as its identity is known, its identity is written down, and it is
 * polled from a completely different process later.
 */
export class ApifyBatchClient {
  private readonly apiToken: string;
  protected readonly timeoutMs: number;
  private readonly transport: ApifyTransport;
  protected readonly now: () => number;
  private readonly contractAudit: "enforce" | "skip_for_test";

  constructor(options: ApifyClientOptions) {
    if (!options.apiToken.trim()) throw new ApifyProofError("apify_token_missing");
    this.apiToken = options.apiToken;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1_000 || this.timeoutMs > 15 * 60_000) {
      throw new ApifyProofError("apify_timeout_invalid");
    }
    this.transport = options.transport ?? fetch;
    this.now = options.now ?? Date.now;
    this.contractAudit = options.contractAudit ?? "enforce";
  }

  /** A fresh deadline for one short exchange. */
  protected startDeadline(): number {
    return this.now() + this.timeoutMs;
  }

  /**
   * Turn the approved immutable build id into the reference the run API accepts.
   *
   * Every check here exists because the alternative is starting the wrong code. The build must
   * exist, must have built successfully, must belong to the Actor the campaign approved, and
   * must yield a version number rather than a moving tag. Nothing falls back to `latest`: a
   * campaign that approved one exact build gets that build or gets a refusal.
   *
   * Uses metadata reads only, which are free and start nothing.
   */
  protected async resolveApprovedBuild(
    actorId: string,
    buildId: string,
    deadline: number,
  ): Promise<ApprovedBuildReference> {
    const approved = boundedId(buildId, "build_id");
    const build = record(record(
      await this.pollRequest(`/actor-builds/${approved}`, deadline),
    ).data);
    if (boundedId(build.id, "build_id") !== approved) {
      throw new ApifyProofError("apify_build_identity_mismatch");
    }
    if (build.status !== "SUCCEEDED") throw new ApifyProofError("apify_build_not_successful");
    const reference = typeof build.buildNumber === "string" ? build.buildNumber.trim() : "";
    if (!BUILD_VERSION_PATTERN.test(reference) || FORBIDDEN_BUILD_REFERENCES.has(reference.toLowerCase())) {
      throw new ApifyProofError("apify_build_reference_invalid");
    }
    // The build must belong to the approved Actor. Without this, a build id from an entirely
    // different Actor would resolve to a version number and run that other Actor's code.
    const actor = record(record(await this.pollRequest(`/acts/${actorPathId(actorId)}`, deadline)).data);
    if (boundedId(actor.id, "actor_id") !== boundedId(build.actId, "actor_id")) {
      throw new ApifyProofError("apify_build_actor_mismatch");
    }
    if (this.contractAudit === "enforce"
      && apifyContractDrift(actorId, approved, actor, build).length > 0) {
      throw new ApifyProofError("apify_contract_drift");
    }
    return { buildId: approved, reference };
  }

  /**
   * Refuse a run that is not the approved build.
   *
   * `null` means the provider did not say yet, which is not agreement and not disagreement;
   * the caller keeps checking. Only a stated, different build is a refusal.
   */
  protected assertApprovedBuild(approved: string, reported: string | null): boolean {
    if (reported === null) return false;
    if (reported !== approved) throw new ApifyProofError("apify_build_identity_mismatch");
    return true;
  }

  /** A run-creating request, whose rejections may be attributed to the Actor. */
  protected async startRequest(path: string, init: RequestInit, deadline: number): Promise<unknown> {
    return (await this.request(path, init, deadline, "start")).body;
  }

  /** A request about a run that already exists, whose rejections never are. */
  protected async pollRequest(path: string, deadline: number): Promise<unknown> {
    return (await this.request(path, { method: "GET" }, deadline)).body;
  }

  private async request(
    path: string,
    init: RequestInit,
    deadline: number,
    phase: RequestPhase = "in_flight",
  ): Promise<{ response: Response; body: unknown }> {
    const remaining = deadline - this.now();
    if (remaining <= 0) throw new ApifyProofError("apify_timeout");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    let response: Response;
    try {
      response = await this.transport(`${APIFY_V2_BASE_URL}${path}`, {
        ...init,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.apiToken}`,
          ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted || this.now() >= deadline) throw new ApifyProofError("apify_timeout");
      throw new ApifyProofError("apify_connection_failed");
    } finally {
      clearTimeout(timer);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ApifyProofError("apify_response_invalid");
    }
    if (!response.ok) {
      const diagnostic = sanitizeApifyError({ httpStatus: response.status, body, requestPath: path });
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        throw new ApifyProofError(rejectionCode(response.status, phase), diagnostic);
      }
      throw new ApifyProofError("apify_provider_unavailable", diagnostic);
    }
    return { response, body };
  }

  async readCompletedDataset(datasetId: string, recordCap: number): Promise<Array<Record<string, unknown>>> {
    return await this.readDataset(boundedId(datasetId, "dataset_id"), recordCap, this.now() + this.timeoutMs);
  }

  private async readDataset(datasetId: string, recordCap: number, deadline: number): Promise<Array<Record<string, unknown>>> {
    if (!Number.isSafeInteger(recordCap) || recordCap < 1) throw new ApifyProofError("apify_record_cap_invalid");
    const query = new URLSearchParams({ format: "json", limit: String(recordCap + 1) });
    const body = (await this.request(`/datasets/${datasetId}/items?${query.toString()}`, { method: "GET" }, deadline)).body;
    if (!Array.isArray(body) || body.some((item) => typeof item !== "object" || item === null || Array.isArray(item))) {
      throw new ApifyProofError("apify_dataset_invalid");
    }
    return body as Array<Record<string, unknown>>;
  }

  /**
   * Start a run and return as soon as its identity is known. Deliberately does not wait
   * for output: the caller's next act must be to persist what came back.
   */
  async startActorRun(args: {
    actorId: string;
    buildId: string;
    actorInput: Record<string, unknown>;
    costCapMicroUsd: number;
  }): Promise<{
    runId: string; datasetId: string | null; providerStatus: ApifyStatus;
    buildId: string | null; approvedBuildId: string;
  }> {
    const deadline = this.startDeadline();
    // Resolved and checked before anything is started, using free metadata reads.
    const approvedBuild = await this.resolveApprovedBuild(args.actorId, args.buildId, deadline);
    const query = new URLSearchParams({
      build: approvedBuild.reference,
      waitForFinish: "0",
      maxTotalChargeUsd: microUsdForQuery(args.costCapMicroUsd),
    });
    const started = await this.startRequest(
      `/acts/${actorPathId(args.actorId)}/runs?${query.toString()}`,
      { method: "POST", body: JSON.stringify(args.actorInput) },
      deadline,
    );
    const run = parseRun(started);
    this.assertApprovedBuild(approvedBuild.buildId, run.buildId);
    return {
      runId: run.id, datasetId: run.datasetId, providerStatus: run.status,
      buildId: run.buildId, approvedBuildId: approvedBuild.buildId,
    };
  }

  /**
   * The current state of a run this campaign already started and recorded.
   *
   * Never starts anything. A run that is still going returns `running`, which is a clean
   * answer the caller can act on by stopping and coming back, and never a reason to
   * dispatch again.
   */
  async pollActorRun(runId: string): Promise<{
    runId: string;
    status: ApifyStatus;
    terminal: boolean;
    datasetId: string | null;
    actualCostMicroUsd: number | null;
    actualCount: number | null;
    /** The build the provider reports for this run, for re-checking on reattachment. */
    buildId: string | null;
    payPerEventBilling?: {
      primaryEventCount: number; harvestProfileEventCount: number;
      oneTimeEventsSettled: boolean; billedCostMicroUsd: number | null;
    } | null;
    /** When the run ended, so a caller can tell billing that is late from billing that is missing. */
    finishedAt?: number | null;
  }> {
    const deadline = this.startDeadline();
    const polled = parseRun(await this.pollRequest(`/actor-runs/${boundedId(runId, "run_id")}`, deadline));
    if (polled.id !== boundedId(runId, "run_id")) throw new ApifyProofError("apify_run_identity_mismatch");
    return {
      runId: polled.id,
      status: polled.status,
      terminal: TERMINAL_APIFY_STATUSES.has(polled.status),
      datasetId: polled.datasetId,
      actualCostMicroUsd: polled.usageTotalUsd === null ? null : usdToMicroUsd(polled.usageTotalUsd),
      actualCount: polled.outputItems,
      buildId: polled.buildId,
      payPerEventBilling: polled.payPerEventBilling,
      finishedAt: polled.finishedAt,
    };
  }

  /** Re-check a reattached run against the build the campaign approved. */
  assertRunBuild(approvedBuildId: string, reportedBuildId: string | null): void {
    this.assertApprovedBuild(boundedId(approvedBuildId, "build_id"), reportedBuildId);
  }
}

function resultStatusCode(status: ApifyStatus): string {
  if (status === "TIMED-OUT") return "apify_actor_timed_out";
  if (status === "ABORTED") return "apify_actor_aborted";
  return "apify_actor_failed";
}

export const TERMINAL_APIFY_STATUSES = new Set<ApifyStatus>(["SUCCEEDED", "FAILED", "TIMED-OUT", "ABORTED"]);

export function apifyStatusFailureCode(status: ApifyStatus): string {
  return resultStatusCode(status);
}
