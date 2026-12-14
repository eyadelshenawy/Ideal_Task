import { PrismaClient } from "@prisma/client";
import { dbRetrySettings, isReadOperation, withDbRetry, withDbTimeouts } from "./dbRetry";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

function createClient(): PrismaClient {
  const settings = dbRetrySettings();
  // Longer connect and pool waits than Prisma's defaults, so the first query
  // after the database has been asleep doesn't give up while it wakes.
  const client = new PrismaClient({ datasourceUrl: withDbTimeouts(process.env.DATABASE_URL, settings) });

  // Try a query again when the database is briefly unreachable (see
  // dbRetry.ts for which errors count and when a write is safe to repeat).
  // Queries inside a transaction are left alone: repeating one on its own
  // could run it outside the transaction. Middleware is used rather than a
  // client extension because only middleware says whether a query is part of
  // a transaction; it is available in Prisma 5, which this app uses.
  client.$use((params, next) => {
    if (params.runInTransaction) return next(params);
    const label = `${params.model ?? "raw"}.${params.action}`;
    return withDbRetry(() => next(params), { label, readOnly: isReadOperation(params.action), settings });
  });
  return client;
}

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
