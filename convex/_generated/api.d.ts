/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as campaigns from "../campaigns.js";
import type * as events from "../events.js";
import type * as funnel from "../funnel.js";
import type * as health from "../health.js";
import type * as infrastructure from "../infrastructure.js";
import type * as leads from "../leads.js";
import type * as lib_audit from "../lib/audit.js";
import type * as lib_infrastructure from "../lib/infrastructure.js";
import type * as lib_leadUpload from "../lib/leadUpload.js";
import type * as lib_providerRegistry from "../lib/providerRegistry.js";
import type * as lib_readiness from "../lib/readiness.js";
import type * as lib_sha256 from "../lib/sha256.js";
import type * as lib_sourcingEnvelope from "../lib/sourcingEnvelope.js";
import type * as lib_stats from "../lib/stats.js";
import type * as lib_validation from "../lib/validation.js";
import type * as messages from "../messages.js";
import type * as metrics from "../metrics.js";
import type * as model from "../model.js";
import type * as personalization from "../personalization.js";
import type * as pipeline from "../pipeline.js";
import type * as providerRuns from "../providerRuns.js";
import type * as replies from "../replies.js";
import type * as reports from "../reports.js";
import type * as sourcingRecovery from "../sourcingRecovery.js";
import type * as verifications from "../verifications.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  campaigns: typeof campaigns;
  events: typeof events;
  funnel: typeof funnel;
  health: typeof health;
  infrastructure: typeof infrastructure;
  leads: typeof leads;
  "lib/audit": typeof lib_audit;
  "lib/infrastructure": typeof lib_infrastructure;
  "lib/leadUpload": typeof lib_leadUpload;
  "lib/providerRegistry": typeof lib_providerRegistry;
  "lib/readiness": typeof lib_readiness;
  "lib/sha256": typeof lib_sha256;
  "lib/sourcingEnvelope": typeof lib_sourcingEnvelope;
  "lib/stats": typeof lib_stats;
  "lib/validation": typeof lib_validation;
  messages: typeof messages;
  metrics: typeof metrics;
  model: typeof model;
  personalization: typeof personalization;
  pipeline: typeof pipeline;
  providerRuns: typeof providerRuns;
  replies: typeof replies;
  reports: typeof reports;
  sourcingRecovery: typeof sourcingRecovery;
  verifications: typeof verifications;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
