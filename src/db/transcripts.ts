import { spawn } from "node:child_process"
import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import { basename, dirname } from "node:path"
import type { Transform } from "node:stream"
import * as zlib from "node:zlib"
import { cleanMarkup } from "../util/fmt.ts"

type Role = "user" | "assistant"
export type ParsedMessage = {
  role: Role
  content: string
  timestampMs: number
  model?: string
  outputTokens?: number
  cacheRead?: number
  cacheWrite?: number
}
export type ParsedSession = {
  id: string
  source: "claude-code" | "codex" | "opencode"
  directory: string
  branch: string | null
  title: string
  parentId?: string | null
  rootUuid?: string | null
  startedAt: number
  lastAt: number
  messages: ParsedMessage[]
}

type RecordData = Record<string, any>
type Source = "claude-code" | "codex"

const CHUNK_SIZE = 256 * 1024

async function* chunks(path: string): AsyncGenerator<Buffer> {
  if (!path.endsWith(".zst")) {
    yield* createReadStream(path, { highWaterMark: CHUNK_SIZE })
    return
  }
  const decompress = (zlib as { createZstdDecompress?: (opts: { chunkSize: number }) => Transform }).createZstdDecompress
  if (decompress) {
    const input = createReadStream(path, { highWaterMark: CHUNK_SIZE })
    const decoder = decompress({ chunkSize: CHUNK_SIZE })
    input.on("error", error => decoder.destroy(error))
    try {
      yield* input.pipe(decoder)
    } finally {
      input.destroy()
      decoder.destroy()
    }
    return
  }
  // Node versions without zstd support can use the command-line decoder.
  const child = spawn("zstd", ["-dc", "--", path], { stdio: ["ignore", "pipe", "ignore"] })
  const finished = new Promise<boolean>(resolve => {
    child.once("error", () => resolve(false))
    child.once("close", code => resolve(code === 0))
  })
  try {
    yield* child.stdout
    if (!await finished) throw new Error("Cannot decompress transcript. Check zstd installation and file integrity.")
  } finally {
    if (child.exitCode === null) child.kill()
  }
}

// Tool outputs (including base64 images) can dwarf the rest of a rollout.
// Only fast-skip recognized non-message records in the standard serialized
// format. Unknown layouts and unterminated lines take the JSON parser path.
function irrelevant(prefix: string, source: Source): boolean {
  if (source === "claude-code") {
    return /^\{"type":"(?:api-request-blob|api-request|data-flow-records|file-history-snapshot|queue-operation|progress)"/.test(prefix)
  }
  const match = /^\{"timestamp":"[^"]+",(?:"ordinal":\d+,)?"type":"([^"]+)","payload":\{"type":"([^"]+)"/.exec(prefix)
  if (!match) return false
  if (match[1] === "response_item") return match[2] !== "message"
  if (match[1] === "event_msg") return match[2] !== "user_message" && match[2] !== "agent_message"
  return false
}

async function records(path: string, source: Source, accept: (item: RecordData) => void) {
  let lineNumber = 0
  const pending: Buffer[] = []
  function processLine(end: Buffer) {
    lineNumber++
    const first = pending[0] ?? end
    const last = end.length ? end : pending[pending.length - 1]
    if (last?.[last.length - 1] === 125 && irrelevant(first.toString("utf8", 0, 256), source)) {
      pending.length = 0
      return
    }
    const text = (pending.length ? Buffer.concat([...pending, end]) : end).toString("utf8")
    pending.length = 0
    if (!text.trim()) return
    let record
    try {
      record = JSON.parse(text)
      if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error()
    } catch {
      // Do not include the parser's error text, which can quote private data.
      throw new Error(`Malformed JSONL at line ${lineNumber}`)
    }
    accept(record)
  }
  for await (const chunk of chunks(path)) {
    let start = 0
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      processLine(chunk.subarray(start, end))
      start = end + 1
    }
    if (start < chunk.length) pending.push(chunk.subarray(start))
  }
  if (pending.length) processLine(Buffer.alloc(0))
}

function timestamp(value: unknown, fallback: number): number {
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN
  return Number.isFinite(ms) ? ms : fallback
}

function visibleText(content: unknown, role: Role, source: Source): string {
  const blocks = Array.isArray(content) ? content : [content]
  const text = []
  for (const block of blocks) {
    const part = typeof block === "string" ? block
      : block?.type === "text" || block?.type === (role === "user" ? "input_text" : "output_text") ? block.text : undefined
    if (typeof part !== "string" || !part.trim()) continue
    if (role === "user") {
      if (source === "codex" && /^(?:# AGENTS\.md instructions(?: for |\r?\n)|<(?:environment_context|user_instructions|turn_aborted|subagent_notification|permissions instructions|skills_instructions|collaboration_mode)>|<\/?image>$)/.test(part.trimStart())) continue
      if (source === "claude-code" && /^(?:<(?:task-notification|local-command-(?:caveat|stdout|stderr)|bash-std(?:out|err)|teammate-message\b)|\[Request interrupted by user)/.test(part)) continue
    }
    text.push(part)
  }
  const result = text.join("\n").replace(/\x00/g, "")
  return source === "claude-code" && role === "user"
    ? result.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "") : result
}

function add(session: ParsedSession, message: ParsedMessage) {
  session.messages.push(message)
  session.startedAt = Math.min(session.startedAt, message.timestampMs)
  session.lastAt = Math.max(session.lastAt, message.timestampMs)
  if (!session.title && message.role === "user") {
    session.title = cleanMarkup(message.content.slice(0, 2000)).slice(0, 200)
  }
}

async function claude(path: string, fallback: number): Promise<ParsedSession[]> {
  const sessions = new Map<string, ParsedSession>()
  const titles = new Map<string, string>()
  const seen = new Set<string>()
  const filename = basename(path).replace(/\.jsonl(?:\.zst)?$/, "")
  // Claude forks contain rows copied from their parent, with the original
  // sessionId. Replaying those into the parent would truncate its history.
  const fileId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(filename) ? filename : undefined
  await records(path, "claude-code", row => {
    if (row.type === "custom-title" && typeof row.customTitle === "string") {
      titles.set(row.sessionId, row.customTitle)
      return
    }
    const role = row.type
    if (role !== "user" && role !== "assistant") return
    if (row.isMeta || row.isCompactSummary || row.isVirtual) return
    const id = fileId ?? row.sessionId
    if (!id || typeof id !== "string") throw new Error("Missing Claude session ID")
    if (row.uuid && seen.has(row.uuid)) return
    if (row.uuid) seen.add(row.uuid)
    const ts = timestamp(row.timestamp, fallback)
    let session = sessions.get(id)
    if (!session) {
      session = { id, source: "claude-code", directory: "", branch: null,
        title: "", startedAt: ts, lastAt: ts, messages: [] }
      sessions.set(id, session)
    }
    if (!session.rootUuid && row.parentUuid === null) session.rootUuid = row.uuid
    if (row.sessionId === id || !row.sessionId) {
      session.directory ||= row.cwd
      session.branch ||= row.gitBranch
    }
    const m = row.message
    const content = visibleText(m?.content, role, "claude-code")
    if (!content.trim()) return
    const message: ParsedMessage = { role, content, timestampMs: ts }
    if (role === "assistant") {
      message.model = m.model
      message.outputTokens = m.usage?.output_tokens
      message.cacheRead = m.usage?.cache_read_input_tokens
      message.cacheWrite = m.usage?.cache_creation_input_tokens
    }
    add(session, message)
  })
  for (const session of sessions.values()) {
    session.directory ||= dirname(path)
    session.branch ||= null
    session.title = titles.get(session.id) || session.title || "(no title)"
  }
  return [...sessions.values()].filter(s => s.messages.length)
}

async function codex(path: string, fallback: number): Promise<ParsedSession[]> {
  const session: ParsedSession = { id: "", source: "codex", directory: "", branch: null,
    title: "", startedAt: Infinity, lastAt: 0, messages: [] }
  let model: string | undefined
  // Older rollouts emit both event_msg and response_item for the same turn.
  // Pair copies without collapsing repeated prompts from the same stream.
  const pending = new Map<string, number>()
  await records(path, "codex", row => {
    const p = row.payload
    if (!p) return
    if (row.type === "session_meta") {
      // Child rollouts can include their parent's entire metadata record.
      if (session.id) return
      session.id = p.id || p.session_id
      session.directory = p.cwd
      session.branch = p.git?.branch ?? null
      session.parentId = p.parent_thread_id ?? p.forked_from_id ?? p.source?.subagent?.thread_spawn?.parent_thread_id ?? null
      session.startedAt = timestamp(p.timestamp ?? row.timestamp, Infinity)
      return
    }
    if (row.type === "turn_context") {
      session.directory ||= p.cwd
      model = p.model
      pending.clear()
      return
    }
    let role: Role
    let content: string
    if (row.type === "response_item" && p.type === "message" && (p.role === "user" || p.role === "assistant")) {
      role = p.role
      content = visibleText(p.content, role, "codex")
    } else if (row.type === "event_msg" && (p.type === "user_message" || p.type === "agent_message")) {
      role = p.type === "user_message" ? "user" : "assistant"
      content = visibleText(p.message, role, "codex")
    } else return
    if (!content.trim()) return
    const key = role + ":" + content.trim()
    // A positive balance counts unmatched response items, negative events.
    const balance = pending.get(key) ?? 0
    const delta = row.type === "response_item" ? 1 : -1
    pending.set(key, balance + delta)
    if (balance * delta < 0) return
    const message: ParsedMessage = { role, content, timestampMs: timestamp(row.timestamp, fallback) }
    if (role === "assistant") message.model = p.model ?? model
    add(session, message)
  })
  if (!session.messages.length) return []
  if (!session.id) throw new Error("Missing Codex session metadata")
  session.directory ||= dirname(path)
  session.title ||= "(no title)"
  return [session]
}

export async function parseTranscript(path: string, source: Source): Promise<ParsedSession[]> {
  const fallback = Math.floor((await stat(path)).mtimeMs)
  return source === "claude-code" ? claude(path, fallback) : codex(path, fallback)
}
