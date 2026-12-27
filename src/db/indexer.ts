import { existsSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { ensureSchema, query, transaction } from "./index.ts"
import { parseTranscript, type ParsedSession } from "./transcripts.ts"

type SourceFile = { path: string; source: ParsedSession["source"]; fingerprint: string }
export interface IndexStats {
  filesChecked: number
  filesIndexed: number
  sessionsIndexed: number
  elapsed: number
  errors: string[]
}

function fingerprint(path: string): string {
  const s = statSync(path, { bigint: true })
  return `${s.ino}:${s.size}:${s.mtimeNs}`
}

function discover(): SourceFile[] {
  const files: SourceFile[] = []
  const claude = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects")
  const codex = process.env.CODEX_HOME || join(homedir(), ".codex")
  function walk(dir: string, source: "claude-code" | "codex", depth = 0) {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        // Claude nests tool logs and subagents below project/<id>/.
        if (source === "codex" || depth === 0) walk(path, source, depth + 1)
      } else if (entry.isFile() && /\.jsonl(?:\.zst)?$/.test(entry.name)) {
        try {
          files.push({ source, path, fingerprint: fingerprint(path) })
        } catch (err) {
          // Codex may compress or archive a file between readdir and stat.
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
        }
      }
    }
  }
  walk(claude, "claude-code")
  walk(join(codex, "sessions"), "codex")
  walk(join(codex, "archived_sessions"), "codex")
  const path = process.env.OPENCODE_DB ?? join(homedir(), ".local/share/opencode/opencode.db")
  if (existsSync(path)) {
    const wal = path + "-wal"
    files.push({ source: "opencode", path,
      fingerprint: fingerprint(path) + (existsSync(wal) ? ":" + fingerprint(wal) : "") })
  }
  return files
}

async function readOpenCode(path: string): Promise<ParsedSession[]> {
  try {
    await query("LOAD sqlite_scanner")
  } catch {
    await query("INSTALL sqlite_scanner")
    await query("LOAD sqlite_scanner")
  }
  await query(`ATTACH '${path.replace(/'/g, "''")}' AS oc (TYPE sqlite, READ_ONLY)`)
  try {
    const rows = await query<{
      id: string; parent_id: string | null; directory: string; title: string
      time_created: number; time_updated: number; mtime: number
      role: "user" | "assistant"; content: string
    }>(`SELECT s.id, s.parent_id, s.directory, coalesce(s.title,s.slug) AS title,
               s.time_created, s.time_updated, m.time_created AS mtime,
               json_extract_string(m.data, '$.role') AS role,
               json_extract_string(p.data, '$.text') AS content
        FROM oc.session s JOIN oc.message m ON m.session_id=s.id
        JOIN oc.part p ON p.message_id=m.id
        WHERE s.time_archived IS NULL AND json_extract_string(p.data, '$.type')='text'
        ORDER BY m.time_created, p.time_created, p.id`)
    const sessions = new Map<string, ParsedSession>()
    for (const r of rows) {
      if (!r.content || !["user", "assistant"].includes(r.role)) continue
      if (!sessions.has(r.id)) sessions.set(r.id, {
        id: r.id, source: "opencode", directory: r.directory, title: r.title || "(no title)",
        parentId: r.parent_id, branch: null, startedAt: Number(r.time_created),
        lastAt: Number(r.time_updated), messages: [],
      })
      sessions.get(r.id)!.messages.push({ role: r.role, content: r.content, timestampMs: Number(r.mtime) })
    }
    return [...sessions.values()]
  } finally {
    await query("DETACH oc")
  }
}

// Replace one entire file atomically, including its freshness marker. An
// interrupted parse or failed write must leave the previous version usable.
async function replace(file: SourceFile, sessions: ParsedSession[]) {
  await transaction(async () => {
    await query("UPDATE session SET source_path=NULL WHERE source_path=?", file.path)
    for (const s of sessions) {
      const previous = await query<{source: string; source_path: string | null}>(
        "SELECT source, source_path FROM session WHERE id=?", s.id)
      if (previous[0]) {
        if (previous[0].source !== s.source || previous[0].source_path) {
          throw new Error("Conflicting session ID in another source file")
        }
        await query("DELETE FROM message WHERE session_id=?", s.id)
      }
      await query(`INSERT OR REPLACE INTO session
        (id, source, directory, branch, title, parent_id, root_uuid, started_at, last_at, message_count, source_path)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        s.id, s.source, s.directory, s.branch, s.title, s.parentId ?? null,
        s.rootUuid ?? null, s.startedAt, s.lastAt, s.messages.length, file.path)
      // One bound JSON parameter per batch avoids hand-escaping text and a
      // separate INSERT/transaction round trip for every message.
      for (let i = 0; i < s.messages.length; i += 500) {
        await query(`INSERT INTO message
          SELECT ?, m.role, m.content, m.timestampMs, ? + ord - 1, m.model,
            coalesce(m.outputTokens,0), coalesce(m.cacheRead,0), coalesce(m.cacheWrite,0)
          FROM unnest(from_json(?, '[{"role":"VARCHAR","content":"VARCHAR","timestampMs":"BIGINT",
             "model":"VARCHAR","outputTokens":"BIGINT","cacheRead":"BIGINT","cacheWrite":"BIGINT"}]'))
          WITH ORDINALITY AS batch(m,ord)`, s.id, i, JSON.stringify(s.messages.slice(i, i + 500)))
      }
    }
    await query("INSERT OR REPLACE INTO source_manifest VALUES (?, ?)", file.path, file.fingerprint)
  })
}

export async function runIndex(opts: { force?: boolean; verbose?: boolean } = {}): Promise<IndexStats> {
  const start = Date.now()
  await ensureSchema()
  const files = discover()
  const tracked = await query<{path: string; fingerprint: string}>("SELECT * FROM source_manifest")
  const manifest = new Map(tracked.map(t => [t.path, t.fingerprint]))
  const changed = files.filter(f => opts.force || manifest.get(f.path) !== f.fingerprint)
  for (const f of files) manifest.delete(f.path)
  // Preserve index-only history, but keep it out of normal project searches.
  if (manifest.size) await transaction(async () => {
    for (const path of manifest.keys()) {
      await query("UPDATE session SET source_path=NULL WHERE source_path=?", path)
      await query("DELETE FROM source_manifest WHERE path=?", path)
    }
  })

  const stats: IndexStats = { filesChecked: files.length, filesIndexed: 0, sessionsIndexed: 0, elapsed: 0, errors: [] }
  let lastReport = start
  if (changed.length > 10) process.stderr.write(`Indexing ${changed.length} changed files…\n`)
  for (const file of changed) {
    if (opts.verbose) process.stderr.write(`indexing ${basename(file.path)}…\n`)
    try {
      const sessions = file.source === "opencode"
        ? await readOpenCode(file.path)
        : await parseTranscript(file.path, file.source)
      await replace(file, sessions)
      stats.filesIndexed++
      stats.sessionsIndexed += sessions.length
    } catch (err) {
      const reason = err instanceof Error ? err.message.split("\n")[0] : "indexing failed"
      stats.errors.push(`${basename(file.path)}: ${reason}`)
    }
    if (Date.now() - lastReport > 5000) {
      lastReport = Date.now()
      process.stderr.write(`Indexed ${stats.filesIndexed}/${changed.length} files in ${Math.round((lastReport-start)/1000)}s (${stats.errors.length} errors)\n`)
    }
  }
  if (stats.filesIndexed && changed.some(f => f.source === "claude-code")) await resolveClaudeCodeLineage()
  stats.elapsed = Date.now() - start
  return stats
}

async function resolveClaudeCodeLineage(): Promise<void> {
  await query(`
    UPDATE session SET parent_id = (
      SELECT p.id FROM session p
      WHERE p.root_uuid = session.root_uuid AND p.directory = session.directory
        AND p.id != session.id AND p.source = 'claude-code'
        AND (p.message_count < session.message_count
             OR (p.message_count = session.message_count AND p.started_at < session.started_at))
      ORDER BY p.message_count DESC, p.started_at ASC, p.id LIMIT 1
    ) WHERE source = 'claude-code' AND root_uuid IS NOT NULL
      AND root_uuid IN (
        SELECT root_uuid FROM session WHERE source='claude-code' AND root_uuid IS NOT NULL
        GROUP BY root_uuid, directory HAVING count(*) > 1
      )`)
}
