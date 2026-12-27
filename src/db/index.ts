import duckdb from "duckdb"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

const path = process.env.RECONVO_INDEX ?? join(homedir(), ".local", "share", "reconvo", "index.duckdb")
export function getIndexPath(): string { return path }

// Bun can emit separate copies of this module in the lazy TUI and CLI bundles.
// Two writable handles in one process bypass DuckDB's inter-process file lock.
type Handle = { db: duckdb.Database; conn: duckdb.Connection }
const state = ((globalThis as { __reconvoDbState?: { opening?: Promise<Handle> } }).__reconvoDbState ??= {})

async function open(): Promise<Handle> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = await new Promise<duckdb.Database>((resolve, reject) => {
    const db = new duckdb.Database(":memory:", { threads: "4" }, err => err ? reject(err) : resolve(db))
  })
  const conn = db.connect()
  const start = Date.now()
  let warned = false
  for (;;) {
    try {
      await execute(conn, `ATTACH '${path.replace(/'/g, "''")}' AS reconvo; USE reconvo`)
      return { db, conn }
    } catch (err) {
      // Readers cannot coexist with another process's writer either. Never
      // delete a database on an open error: it may contain irreplaceable history.
      const busy = err instanceof Error && /could not set lock|conflicting lock/i.test(err.message)
      const elapsed = Date.now() - start
      if (!busy || elapsed > 120000) {
        await release({ db, conn })
        if (!busy) throw err
        throw new Error("Index still busy after 120s. Retry when the other reconvo command finishes.")
      }
      if (!warned && elapsed > 1500) {
        process.stderr.write("Waiting for another process to release the reconvo index…\n")
        warned = true
      }
      await delay(Math.min(300, 25 + elapsed / 4) + Math.random() * 40)
    }
  }
}

export async function query<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
  const { conn } = await (state.opening ??= open())
  return new Promise((resolve, reject) => {
    conn.all(sql, ...params, (err, rows) => err ? reject(err) : resolve((rows ?? []) as T[]))
  })
}

function execute(conn: duckdb.Connection, sql: string): Promise<void> {
  return new Promise((resolve, reject) => conn.exec(sql, err => err ? reject(err) : resolve()))
}

async function release({ db, conn }: Handle): Promise<void> {
  await new Promise<void>((resolve, reject) => conn.close(err => err ? reject(err) : resolve()))
  await new Promise<void>((resolve, reject) => db.close(err => err ? reject(err) : resolve()))
}

export async function close(): Promise<void> {
  if (!state.opening) return
  const opening = state.opening
  state.opening = undefined
  const handle = await opening
  // Native statements may outlive close() until GC. Explicit DETACH releases
  // the file lock immediately while the TUI waits for input.
  try {
    await execute(handle.conn, "USE memory; DETACH reconvo")
  } finally {
    await release(handle)
  }
}

export async function transaction<T>(fn: () => Promise<T>): Promise<T> {
  await query("BEGIN TRANSACTION")
  try {
    const result = await fn()
    await query("COMMIT")
    return result
  } catch (err) {
    await query("ROLLBACK").catch(() => {})
    throw err
  }
}

export async function ensureSchema(): Promise<void> {
  const tables = await query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema='main'")
  const names = new Set(tables.map(t => t.table_name))
  if (names.has("source_manifest")) return

  await transaction(async () => {
    const legacy = names.has("session")
    if (legacy) {
      // Rebuild old ART indexes from table scans. A fresh manifest makes all
      // available files reparse. Unmatched legacy sessions stay archive-only.
      await query("CREATE TEMP TABLE old_sessions AS SELECT * FROM session")
      await query(`CREATE TEMP TABLE old_messages AS
        SELECT * EXCLUDE(position), row_number() OVER
          (PARTITION BY session_id ORDER BY timestamp_ms, position) - 1 AS position
        FROM (SELECT session_id, role, content, timestamp_ms, min(position) AS position,
                     model, output_tokens, cache_read, cache_write
              FROM message GROUP BY ALL)`)
      await query("DROP TABLE message")
      await query("DROP TABLE session")
      await query("DROP TABLE IF EXISTS source_file")
    }
    await query("CREATE TABLE source_manifest (path VARCHAR PRIMARY KEY, fingerprint VARCHAR NOT NULL)")
    await query(`CREATE TABLE session (
      id VARCHAR PRIMARY KEY, source VARCHAR NOT NULL, directory VARCHAR NOT NULL,
      branch VARCHAR, title VARCHAR, parent_id VARCHAR, root_uuid VARCHAR,
      started_at BIGINT, last_at BIGINT, message_count INTEGER NOT NULL,
      source_path VARCHAR)`)
    await query(`CREATE TABLE message (
      session_id VARCHAR NOT NULL, role VARCHAR NOT NULL, content VARCHAR NOT NULL,
      timestamp_ms BIGINT, position INTEGER NOT NULL, model VARCHAR,
      output_tokens BIGINT DEFAULT 0, cache_read BIGINT DEFAULT 0, cache_write BIGINT DEFAULT 0)`)
    if (legacy) {
      await query("INSERT INTO message BY NAME SELECT * FROM old_messages")
      await query(`INSERT INTO session BY NAME
        SELECT s.* EXCLUDE(message_count), coalesce(m.n, 0) AS message_count
        FROM old_sessions s LEFT JOIN
          (SELECT session_id, count(*) AS n FROM message GROUP BY session_id) m
        ON s.id=m.session_id`)
      await query("DROP TABLE old_sessions")
      await query("DROP TABLE old_messages")
    }
    await query("CREATE INDEX idx_message_session ON message(session_id)")
  })
}
