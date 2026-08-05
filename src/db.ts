// src/db.ts — Postgres client (replaces Supabase SDK)
import pg from "pg"
import { env } from "./env.js"
import { log } from "./logger.js"

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  ssl: env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false },
})

pool.on("error", (err) => {
  log.error("db", "unexpected pool error", err)
})

export async function query<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  const result = await pool.query(sql, params)
  return result.rows as T[]
}

export async function queryOne<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T | null> {
  const rows = await query<T>(sql, params)
  return rows[0] ?? null
}

export async function execute(sql: string, params: unknown[] = []): Promise<number> {
  const result = await pool.query(sql, params)
  return result.rowCount ?? 0
}

export { pool }
