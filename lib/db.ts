import { Pool, type PoolClient, type QueryResultRow } from "pg";

let pool: Pool | undefined;

export function database() {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required.");
    pool = new Pool({ connectionString, max: 12, connectionTimeoutMillis: 5000 });
    pool.on("error", (error) => console.error("Database connection lost:", error.message));
  }
  return pool;
}

export async function query<Row extends QueryResultRow>(statement: string, values: unknown[] = []) {
  return (await database().query<Row>(statement, values)).rows;
}

export async function transaction<T>(operation: (client: PoolClient) => Promise<T>) {
  const client = await database().connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
