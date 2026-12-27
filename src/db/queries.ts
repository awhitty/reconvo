import { query } from "./index.ts"
import type { Session, Message, SearchHit, SessionStats, DailyActivity } from "../types.ts"

interface Filters {
  source?: string
  scopePaths?: string[]
  sinceMs?: number
  limit?: number
  includeArchived?: boolean
}

type Row = {
  id: string; source: Session["source"]; directory: string; branch: string | null
  title: string; parent_id: string | null; started_at: number; last_at: number
  message_count: number; source_path: string | null
}

function session(r: Row): Session {
  return {
    id: r.id, source: r.source, directory: r.directory, branch: r.branch,
    title: r.title ?? "(no title)", parentId: r.parent_id,
    startedAt: Number(r.started_at), lastAt: Number(r.last_at),
    messageCount: Number(r.message_count), archived: r.source_path === null,
  }
}

function filter(opts: Filters, messages = false) {
  const params: unknown[] = []
  const conditions = ["s.message_count > 0"]
  if (!opts.includeArchived) conditions.push("s.source_path IS NOT NULL")
  if (opts.source) {
    conditions.push("s.source = ?")
    params.push(opts.source)
  }
  if (opts.scopePaths?.length) {
    const paths = opts.scopePaths.map(path => {
      params.push(path, path.endsWith("/") ? path : path + "/")
      return "s.directory = ? OR starts_with(s.directory, ?)"
    })
    conditions.push("(" + paths.join(" OR ") + ")")
  }
  if (opts.sinceMs !== undefined) {
    conditions.push(messages ? "m.timestamp_ms >= ?" : "s.last_at >= ?")
    params.push(opts.sinceMs)
  }
  return { where: conditions.join(" AND "), params }
}

export async function listSessions(opts: Filters = {}): Promise<Session[]> {
  const { where, params } = filter(opts)
  const rows = await query<Row>(`SELECT s.* FROM session s WHERE ${where}
    ORDER BY s.last_at DESC, s.id LIMIT ?`, ...params, opts.limit ?? 50)
  return rows.map(session)
}

function snippet(content: string, keywords: string[]): string {
  if (content.length <= 120) return content
  const lower = content.toLowerCase()
  const matches = keywords.map(k => lower.indexOf(k.toLowerCase())).filter(i => i >= 0)
  const start = Math.max(0, Math.min(...matches, content.length) - 45)
  return (start ? "…" : "") + content.slice(start, start + 300) + (content.length > start + 300 ? "…" : "")
}

export async function searchSessions(keywords: string[], opts: Filters & { role?: string } = {}): Promise<SearchHit[]> {
  const { where, params } = filter(opts, true)
  const match = keywords.map(() => "contains(lower(m.content), lower(?))").join(" OR ")
  if (opts.role) params.push(opts.role)
  const rows = await query<Row & { content: string; role: Message["role"]; timestamp_ms: number; position: number }>(
    `WITH hits AS (
       SELECT m.*, count(*) OVER (PARTITION BY m.session_id) AS total_hits
       FROM message m JOIN session s ON m.session_id=s.id
       WHERE ${where} ${opts.role ? "AND m.role=?" : ""} AND (${match})
       QUALIFY row_number() OVER (PARTITION BY m.session_id ORDER BY m.timestamp_ms, m.position) = 1
     )
     SELECT s.*, h.content, h.role, h.timestamp_ms, h.position
     FROM hits h JOIN session s ON h.session_id=s.id
     ORDER BY h.total_hits DESC, s.last_at DESC, s.id LIMIT ?`,
    ...params, ...keywords, opts.limit ?? 20)
  return rows.map(r => ({
    session: session(r), snippet: snippet(r.content, keywords), position: Number(r.position),
    role: r.role, timestamp: Number(r.timestamp_ms),
  }))
}

export async function resolveSession(prefix: string): Promise<Session | null> {
  const rows = await query<Row>(`SELECT * FROM session WHERE starts_with(id, ?)
    ORDER BY (id = ?) DESC LIMIT 2`, prefix, prefix)
  if (!rows.length) return null
  if (rows.length > 1 && rows[0].id !== prefix) throw new Error("Ambiguous session ID. Use a longer prefix.")
  return session(rows[0])
}

export async function readMessages(
  prefix: string,
  opts: { from?: number; to?: number; around?: number; radius?: number; role?: string } = {},
): Promise<Message[]> {
  const s = await resolveSession(prefix)
  if (!s) throw new Error("Session not found: " + prefix)
  let { from, to } = opts
  if (opts.around !== undefined) {
    const radius = opts.radius ?? 3
    from = Math.max(0, opts.around - radius)
    to = opts.around + radius + 1
  }
  const conditions = ["session_id = ?"]
  const params: unknown[] = [s.id]
  if (from !== undefined) { conditions.push("position >= ?"); params.push(from) }
  if (to !== undefined) { conditions.push("position < ?"); params.push(to) }
  if (opts.role) { conditions.push("role = ?"); params.push(opts.role) }
  const rows = await query<{role: Message["role"]; content: string; timestamp_ms: number; position: number}>(
    `SELECT role, content, timestamp_ms, position FROM message
     WHERE ${conditions.join(" AND ")} ORDER BY position`, ...params)
  return rows.map(r => ({
    sessionId: s.id, role: r.role, content: r.content,
    timestamp: Number(r.timestamp_ms), position: Number(r.position),
  }))
}

export async function skimSession(prefix: string, head = 3, tail = 3, role?: string) {
  const all = await readMessages(prefix, { role })
  if (all.length <= head + tail) return { head: all, tail: [], skipped: 0, total: all.length }
  return { head: all.slice(0, head), tail: tail ? all.slice(-tail) : [],
    skipped: all.length - head - tail, total: all.length }
}

export async function getStats(scopePaths?: string[], source?: string, sinceMs?: number, includeArchived = false):
Promise<{ models: SessionStats[]; daily: DailyActivity[] }> {
  const { where, params } = filter({ scopePaths, source, sinceMs, includeArchived }, true)
  const models = await query<{model: string; turns: number; output_tokens: number; cache_read: number; cache_write: number}>(
    `SELECT m.model, count(*) AS turns, sum(m.output_tokens) AS output_tokens,
      sum(m.cache_read) AS cache_read, sum(m.cache_write) AS cache_write
     FROM message m JOIN session s ON m.session_id=s.id
     WHERE m.model IS NOT NULL AND m.role='assistant' AND ${where}
     GROUP BY m.model ORDER BY turns DESC`, ...params)
  const daily = await query<{day: string; sessions: number; user_msgs: number; asst_turns: number}>(
    `SELECT strftime(to_timestamp(m.timestamp_ms / 1000), '%Y-%m-%d') AS day,
       count(DISTINCT m.session_id) AS sessions,
       count(*) FILTER (WHERE m.role='user') AS user_msgs,
       count(*) FILTER (WHERE m.role='assistant') AS asst_turns
     FROM message m JOIN session s ON m.session_id=s.id WHERE ${where}
     GROUP BY day ORDER BY day`, ...params)
  return {
    models: models.map(m => ({ model: m.model, turns: Number(m.turns), outputTokens: Number(m.output_tokens),
      cacheRead: Number(m.cache_read), cacheWrite: Number(m.cache_write) })),
    daily: daily.map(d => ({ day: d.day, sessions: Number(d.sessions), userMsgs: Number(d.user_msgs),
      assistantTurns: Number(d.asst_turns) })),
  }
}

export async function searchByFile(filePath: string, opts: Filters = {}): Promise<Session[]> {
  const { where, params } = filter(opts, true)
  const rows = await query<Row>(
    `SELECT DISTINCT s.* FROM session s JOIN message m ON m.session_id=s.id
     WHERE ${where} AND contains(lower(m.content), lower(?))
     ORDER BY s.last_at DESC, s.id LIMIT ?`, ...params, filePath, opts.limit ?? 20)
  return rows.map(session)
}
