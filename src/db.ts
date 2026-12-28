import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";

export interface DbHandle {
  instance: DuckDBInstance;
  conn: DuckDBConnection;
}

export async function openDb(dbPath = "clinical.duckdb"): Promise<DbHandle> {
  const instance = await DuckDBInstance.create(dbPath);
  const conn = await instance.connect();
  return { instance, conn };
}

export function closeDb(db: DbHandle): void {
  db.conn.closeSync();
  db.instance.closeSync();
}

export async function withDb<T>(
  dbPath: string,
  fn: (conn: DuckDBConnection) => Promise<T>
): Promise<T> {
  const db = await openDb(dbPath);
  try {
    return await fn(db.conn);
  } finally {
    closeDb(db);
  }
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
