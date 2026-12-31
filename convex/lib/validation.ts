export function assertBatchSize(rows: readonly unknown[], label: string): void {
  if (rows.length === 0 || rows.length > 500) {
    throw new Error(`${label} batch must contain 1-500 records`);
  }
}

/**
 * Provider request IDs carry the campaign slug twice (once directly, once inside the batch
 * key) plus a stage and subject. A long but valid campaign name pushed the job-check request
 * to 201 characters, so the old 200 limit refused it after the paid search had already run.
 */
export const REQUEST_ID_MAX_LENGTH = 400;

export function normalizedText(value: string, label: string, max = 500): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > max) throw new Error(`${label} is invalid`);
  return normalized;
}

export function optionalText(
  value: string | undefined,
  label: string,
  max = 500,
): string | undefined {
  if (value === undefined) return undefined;
  return normalizedText(value, label, max);
}

export function normalizedEmail(value: string): string {
  const email = normalizedText(value, "email", 320).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("invalid email");
  return email;
}

export function normalizedDomain(value: string): string {
  const domain = normalizedText(value, "domain", 253).toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) throw new Error("invalid domain");
  return domain;
}

export function assertTimestamp(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be a Unix-millisecond timestamp`);
}

export function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a nonnegative integer`);
}

export function assertNonNegativeNumber(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be nonnegative`);
}

export function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer`);
}

export function assertCurrency(value: string): string {
  const currency = value.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("currency must be a three-letter ISO code");
  return currency;
}

export function assertRange(
  min: number | undefined,
  max: number | undefined,
  label: string,
  integer: boolean,
): void {
  if (min !== undefined) {
    if (integer) assertNonNegativeInteger(min, `${label} min`);
    else assertNonNegativeNumber(min, `${label} min`);
  }
  if (max !== undefined) {
    if (integer) assertNonNegativeInteger(max, `${label} max`);
    else assertNonNegativeNumber(max, `${label} max`);
  }
  if (min !== undefined && max !== undefined && min > max) throw new Error(`${label} min exceeds max`);
}

export function assertReasonCode(value: string): string {
  const code = normalizedText(value, "reason code", 100);
  if (!/^[a-z0-9][a-z0-9_.:-]*$/i.test(code)) throw new Error("invalid reason code");
  return code;
}

export function assertSha256(value: string): string {
  const hash = value.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("invalid SHA-256");
  return hash;
}

export function assertPublicUrl(value: string): string {
  const url = normalizedText(value, "source URL", 2048);
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("source URL must be HTTP(S)");
  return url;
}

export function assertMetricDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("metricDate must be YYYY-MM-DD");
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) throw new Error("invalid metricDate");
  return value;
}

export function withoutUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}
