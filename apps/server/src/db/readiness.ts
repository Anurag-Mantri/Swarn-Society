import { Pool } from "pg";

export function createReadinessPool(connectionString: string) {
  // Split the two-second probe budget between acquiring a connection and receiving
  // the query response. Pool.query discards the client when its read deadline expires.
  return new Pool({
    connectionString, max: 1, connectionTimeoutMillis: 1_000, query_timeout: 1_000, statement_timeout: 1_000,
  });
}
