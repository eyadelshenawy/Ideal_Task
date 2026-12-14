// Helps the app ride out the database waking up. The free Neon database
// sleeps when idle; the first connection after that can take several
// seconds, and Prisma's defaults (5 s to connect) give up too early. This
// file holds the settings and the retry rule; src/lib/prisma.ts applies
// them to every query.
//
// No imports on purpose: the rules here are plain functions, so they can be
// checked on their own without a database.

export interface DbRetrySettings {
  /** Tries per query, the first one included. */
  attempts: number;
  /** Wait before the second try; it doubles each time after that. */
  baseDelayMs: number;
  /** Longest single wait between tries. */
  maxDelayMs: number;
  /** Seconds Prisma waits to open a connection (connection string connect_timeout). */
  connectTimeoutSeconds: number;
  /** Seconds a query waits for a free pooled connection (connection string pool_timeout). */
  poolTimeoutSeconds: number;
}

export const DEFAULT_DB_RETRY_SETTINGS: DbRetrySettings = {
  attempts: 3,
  baseDelayMs: 1000,
  maxDelayMs: 5000,
  connectTimeoutSeconds: 30,
  poolTimeoutSeconds: 40,
};

type Env = Record<string, string | undefined>;

function readInt(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

/** Reads the settings from environment variables, falling back to the defaults above. */
export function dbRetrySettings(env: Env = process.env): DbRetrySettings {
  const d = DEFAULT_DB_RETRY_SETTINGS;
  return {
    attempts: readInt(env, "DB_RETRY_ATTEMPTS", d.attempts, 1, 10),
    baseDelayMs: readInt(env, "DB_RETRY_BASE_DELAY_MS", d.baseDelayMs, 0, 60_000),
    maxDelayMs: readInt(env, "DB_RETRY_MAX_DELAY_MS", d.maxDelayMs, 0, 60_000),
    connectTimeoutSeconds: readInt(env, "DB_CONNECT_TIMEOUT_SECONDS", d.connectTimeoutSeconds, 1, 120),
    poolTimeoutSeconds: readInt(env, "DB_POOL_TIMEOUT_SECONDS", d.poolTimeoutSeconds, 1, 120),
  };
}

/**
 * Adds connect_timeout and pool_timeout to a Postgres connection string,
 * unless the string already sets them (a value set there always wins).
 * Returns the string unchanged if it can't be read.
 */
export function withDbTimeouts(url: string | undefined, s: DbRetrySettings): string | undefined {
  if (!url) return url;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (!u.searchParams.has("connect_timeout")) u.searchParams.set("connect_timeout", String(s.connectTimeoutSeconds));
  if (!u.searchParams.has("pool_timeout")) u.searchParams.set("pool_timeout", String(s.poolTimeoutSeconds));
  return u.toString();
}

// Errors where the query never reached the database, so trying again is
// safe even for a write:
//   P1001 can't reach the database server, P2024 no free pooled connection,
//   and an initialisation error (the first connection failed).
const NOT_SENT_CODES = new Set(["P1001", "P2024"]);
// Errors where the connection broke or timed out after the query may have
// been sent; a write could have gone through, so only reads are retried:
//   P1002 server reached but timed out, P1017 server closed the connection.
const MAYBE_SENT_CODES = new Set(["P1002", "P1017"]);

// Prisma operations that only read.
const READ_OPERATIONS = new Set([
  "findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "findMany",
  "count", "aggregate", "groupBy", "queryRaw", "$queryRaw", "$queryRawUnsafe",
]);

export function isReadOperation(operation: string | undefined): boolean {
  return !!operation && READ_OPERATIONS.has(operation);
}

function errorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { code?: unknown; errorCode?: unknown };
  if (typeof e.code === "string") return e.code;
  if (typeof e.errorCode === "string") return e.errorCode;
  return undefined;
}

/** True when the error means the database was asleep, waking or briefly unreachable. */
export function isTransientDbError(err: unknown, readOnly = true): boolean {
  if (!err || typeof err !== "object") return false;
  const code = errorCode(err);
  if (code && NOT_SENT_CODES.has(code)) return true;
  if (code && MAYBE_SENT_CODES.has(code)) return readOnly;
  // Failed first connection: Prisma doesn't always attach a code to this one.
  if ((err as { name?: unknown }).name === "PrismaClientInitializationError") return true;
  return false;
}

/** Wait before try number `nextAttempt` (2, 3, …): base, base×2, … capped at maxDelayMs. */
export function retryDelayMs(nextAttempt: number, s: DbRetrySettings): number {
  return Math.min(s.maxDelayMs, s.baseDelayMs * 2 ** Math.max(0, nextAttempt - 2));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn`, trying again with a growing wait when the database is waking.
 * Any other error, or the last failed try, is thrown as it is. Logs only the
 * operation name and the error code, never query data or connection details.
 */
export async function withDbRetry<T>(
  fn: () => Promise<T>,
  opts: { label: string; readOnly: boolean; settings?: DbRetrySettings; wait?: (ms: number) => Promise<void> },
): Promise<T> {
  const s = opts.settings ?? dbRetrySettings();
  const wait = opts.wait ?? sleep;
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await fn();
      if (attempt > 1) console.warn(`db: ${opts.label} succeeded on try ${attempt}`);
      return result;
    } catch (err) {
      if (attempt >= s.attempts || !isTransientDbError(err, opts.readOnly)) throw err;
      const delay = retryDelayMs(attempt + 1, s);
      console.warn(
        `db: ${opts.label} failed (${errorCode(err) ?? (err as { name?: string }).name ?? "error"}), ` +
          `try ${attempt} of ${s.attempts}; trying again in ${delay} ms`,
      );
      await wait(delay);
    }
  }
}
