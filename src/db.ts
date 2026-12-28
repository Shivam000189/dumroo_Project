import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";

export async function openDb(dbPath = "clinical.duckdb"): Promise<{
  instance: DuckDBInstance;
  conn: DuckDBConnection;
}> {
  const instance = await DuckDBInstance.create(dbPath);
  const conn = await instance.connect();
  return { instance, conn };
}

export async function queryAll<T = Record<string, unknown>>(
  conn: DuckDBConnection,
  sql: string
): Promise<T[]> {
  const reader = await conn.runAndReadAll(sql);
  return reader.getRowObjectsJson() as T[];
}

export function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
