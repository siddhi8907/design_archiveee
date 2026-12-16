import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { vector } from "@electric-sql/pglite-pgvector";
import pg from "pg";

export type Row = Record<string, any>;

export interface Queryable {
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const SCHEMA = fs.readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

/**
 * PostgreSQL server when `url` is given, otherwise embedded PGlite in `dir`
 * (in memory when `dir` is omitted too).
 */
export async function openDb(options: { url?: string; dir?: string } = {}): Promise<Db> {
  return options.url ? openServer(options.url) : openEmbedded(options.dir);
}

async function openServer(url: string): Promise<Db> {
  const pool = new pg.Pool({ connectionString: url });
  await pool.query(SCHEMA);
  return {
    query: async (sql, params) => (await pool.query(sql, params)).rows,
    tx: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const result = await fn({ query: async (sql, params) => (await client.query(sql, params)).rows as any });
        await client.query("commit");
        return result;
      } catch (err) {
        await client.query("rollback").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function openEmbedded(dir?: string): Promise<Db> {
  const unlock = dir ? lockDirectory(dir) : () => {};
  try {
    const db = await PGlite.create({ dataDir: dir, extensions: { vector, pg_trgm } });
    await db.exec(SCHEMA);
    return {
      query: async (sql, params) => (await db.query(sql, params as any[])).rows as any,
      tx: (fn) =>
        db.transaction((t) => fn({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any })),
      close: async () => {
        await db.close();
        unlock();
      },
    };
  } catch (err) {
    unlock();
    throw err;
  }
}

/** PGlite allows one process per data directory; a second one would corrupt it. */
function lockDirectory(dir: string): () => void {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const lock = `${dir}.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
      const release = () => fs.rmSync(lock, { force: true });
      process.once("exit", release);
      return () => {
        process.off("exit", release);
        release();
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const pid = Number(fs.readFileSync(lock, "utf8"));
      if (isAlive(pid)) {
        throw new Error(
          `The embedded database is in use by process ${pid} (probably the running server). ` +
            "Stop it first, use the HTTP API, or set DATABASE_URL to a PostgreSQL server.",
        );
      }
      fs.rmSync(lock, { force: true });
    }
  }
  throw new Error(`Could not lock ${dir}`);
}

function isAlive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
