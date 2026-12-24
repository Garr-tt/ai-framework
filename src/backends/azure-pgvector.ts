import { PgVectorBackendBase, type PgVectorBackendOptions } from "./pgvector-base.js";

/**
 * Azure Database for PostgreSQL Flexible Server (pgvector) storage backend.
 * Reads AZURE_POSTGRES_URL when connectionString is omitted.
 */
export class AzurePgVectorBackend extends PgVectorBackendBase {
  constructor(options: PgVectorBackendOptions = {}) {
    super("azure-pgvector", "Azure Database for PostgreSQL (pgvector)", {
      ...options,
      connectionString:
        options.connectionString ?? process.env.AZURE_POSTGRES_URL ?? "",
      ssl: options.ssl ?? true,
    });
  }
}
