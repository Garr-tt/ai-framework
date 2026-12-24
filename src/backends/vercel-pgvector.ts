import { PgVectorBackendBase, type PgVectorBackendOptions } from "./pgvector-base.js";

/**
 * Vercel Postgres (Neon / pgvector) storage backend.
 * Reads POSTGRES_URL or VERCEL_POSTGRES_URL when connectionString is omitted.
 */
export class VercelPgVectorBackend extends PgVectorBackendBase {
  constructor(options: PgVectorBackendOptions = {}) {
    super("vercel-pgvector", "Vercel Postgres (pgvector)", {
      ...options,
      connectionString:
        options.connectionString ??
        process.env.POSTGRES_URL ??
        process.env.VERCEL_POSTGRES_URL ??
        "",
      ssl: options.ssl ?? true,
    });
  }
}
