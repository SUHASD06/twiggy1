import fs from "node:fs";
import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import * as schema from "./schema.js";
import { env } from "../env.js";

export type TwiggyDb = NodePgDatabase<typeof schema>;

let dbInstance: TwiggyDb | null = null;
let rawExecutor: ((sql: string) => Promise<void>) | null = null;
let closeFn: (() => Promise<void>) | null = null;
let driverName: "pg" | "pglite" = "pglite";

async function openPersistentPglite(dir: string): Promise<PGlite> {
  fs.mkdirSync(dir, { recursive: true });
  const client = new PGlite(dir);
  try {
    await client.waitReady;
    return client;
  } catch (err) {
    await client.close().catch(() => undefined);
    const brokenDir = `${dir}.broken-${Date.now()}`;
    try {
      fs.renameSync(dir, brokenDir);
    } catch {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    console.error(
      `Embedded database at ${dir} could not be opened. Starting a fresh database. (${err instanceof Error ? err.message : String(err)})`,
    );
    fs.mkdirSync(dir, { recursive: true });
    const fresh = new PGlite(dir);
    await fresh.waitReady;
    return fresh;
  }
}

export async function initDatabase(options?: {
  databaseUrl?: string;
  pgliteDir?: string;
  inMemory?: boolean;
}): Promise<TwiggyDb> {
  if (dbInstance) return dbInstance;

  const url = options?.databaseUrl ?? env.DATABASE_URL;
  if (url && !options?.inMemory) {
    const pool = new pg.Pool({
      connectionString: url,
      max: 10,
      ssl: url.includes("sslmode=require") || url.includes("neon.tech") ? { rejectUnauthorized: false } : undefined,
    });
    dbInstance = drizzlePg(pool, { schema });
    rawExecutor = async (sqlText: string) => {
      await pool.query(sqlText);
    };
    closeFn = async () => {
      await pool.end();
    };
    driverName = "pg";
    return dbInstance;
  }

  let client: PGlite;
  if (options?.inMemory) {
    client = new PGlite();
    await client.waitReady;
  } else {
    client = await openPersistentPglite(options?.pgliteDir ?? env.PGLITE_DIR);
  }
  dbInstance = drizzlePglite(client, { schema }) as unknown as TwiggyDb;
  rawExecutor = async (sqlText: string) => {
    await client.exec(sqlText);
  };
  closeFn = async () => {
    await client.close();
  };
  driverName = "pglite";
  return dbInstance;
}

export function getDb(): TwiggyDb {
  if (!dbInstance) {
    throw new Error("Database not initialized. Call initDatabase() first.");
  }
  return dbInstance;
}

export function getDbDriver(): "pg" | "pglite" {
  return driverName;
}

export async function execRawSql(sqlText: string): Promise<void> {
  if (!rawExecutor) {
    throw new Error("Database not initialized. Call initDatabase() first.");
  }
  await rawExecutor(sqlText);
}

export async function closeDatabase(): Promise<void> {
  if (closeFn) {
    await closeFn();
  }
  dbInstance = null;
  rawExecutor = null;
  closeFn = null;
}

export { schema };
export type { UserRow, RestaurantRow, DishRow, CartRow, OrderRow } from "./schema.js";

