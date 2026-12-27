import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseTranscript } from "../src/db/transcripts.ts"

const dir = mkdtempSync(join(tmpdir(), "reconvo-transcripts-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function fixture(name: string, rows: unknown[]) {
  const path = join(dir, name + ".jsonl")
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n"))
  return path
}

const timestamp = "2026-02-01T17:25:12Z"
const cwd = "/path/with-dashes"
const meta = { timestamp, type: "session_meta", payload: { id: "thread", cwd, git: { branch: "dev" }, forked_from_id: "parent" } }
const event = (type: string, message: string) => ({ timestamp, type: "event_msg", payload: { type, message } })
const response = (role: string, text: string) => ({
  timestamp, type: "response_item",
  payload: { type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] },
})

describe("Claude transcripts", () => {
  test("preserves short prompts, visible text and usage, excluding private/tool blocks", async () => {
    const base = { timestamp, sessionId: "session", cwd, gitBranch: "main" }
    const [session] = await parseTranscript(fixture("blocks", [
      { ...base, type: "user", uuid: "root", parentUuid: null, message: { content: "ok" } },
      { ...base, type: "user", message: { content: [{ type: "tool_result", content: "skip" }] } },
      { ...base, type: "user", isMeta: true, message: { content: "skip" } },
      { ...base, type: "user", isCompactSummary: true, message: { content: "skip" } },
      { ...base, type: "user", message: { content: "[1]" } },
      { ...base, type: "assistant", message: {
        model: "example", usage: { output_tokens: 42, cache_read_input_tokens: 12, cache_creation_input_tokens: 5 },
        content: [
          { type: "thinking", thinking: "skip" }, { type: "text", text: "one" },
          { type: "tool_use", input: { text: "skip" } }, { type: "text", text: "two" },
        ],
      } },
      { ...base, type: "custom-title", customTitle: "My title" },
    ]), "claude-code")
    expect(session).toMatchObject({ id: "session", title: "My title", branch: "main", directory: cwd, rootUuid: "root" })
    expect(session.messages.map(m => m.content)).toEqual(["ok", "[1]", "one\ntwo"])
    expect(session.messages[2]).toMatchObject({ model: "example", outputTokens: 42, cacheRead: 12, cacheWrite: 5 })
  })

  test("keeps a fork's inherited messages in the child and ignores repeated UUIDs", async () => {
    const id = "ab123456-1234-1234-1234-1234567890ab"
    const inherited = { type: "user", timestamp, sessionId: "parent", cwd: "/parent", uuid: "old", message: { content: "hello" } }
    const sessions = await parseTranscript(fixture(id, [
      inherited, inherited,
      { type: "user", timestamp, sessionId: id, cwd, uuid: "new", message: { content: "more" } },
    ]), "claude-code")
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ id, directory: cwd })
    expect(sessions[0].messages.map(m => m.content)).toEqual(["hello", "more"])
  })

  test("still accepts multi-session string-content fixtures", async () => {
    const sessions = await parseTranscript(join(import.meta.dir, "../fixtures/claude-code/test-session.jsonl"), "claude-code")
    expect(sessions.map(s => s.messages.length)).toEqual([4, 2])
  })
})

describe("Codex transcripts", () => {
  test("merges event/response mirrors, preserving intentional repeats and event-only turns", async () => {
    const [s] = await parseTranscript(fixture("mixed", [
      meta, { ...meta, payload: { id: "parent", cwd: "/wrong" } },
      { timestamp, type: "turn_context", payload: { model: "model-x" } },
      event("user_message", "y"), response("user", "y"), response("user", "y"), event("user_message", "y"),
      event("agent_message", "yes"), response("assistant", "yes"),
      event("user_message", "another"), response("assistant", "fine"),
    ]), "codex")
    expect(s).toMatchObject({ id: "thread", directory: cwd, branch: "dev", parentId: "parent", title: "y" })
    expect(s.messages.map(m => m.content)).toEqual(["y", "y", "yes", "another", "fine"])
    expect(s.messages[2]).toMatchObject({ role: "assistant", model: "model-x", timestampMs: Date.parse(timestamp) })
  })

  test("omits setup, tool outputs and reasoning while streaming large multibyte lines", async () => {
    const long = "ü☀️".repeat(100_000)
    const [s] = await parseTranscript(fixture("long", [
      meta, response("developer", "skip"), response("user", "# AGENTS.md instructions for /tmp\nskip"),
      response("user", "# AGENTS.md instructions\n<INSTRUCTIONS>skip</INSTRUCTIONS>"),
      response("user", "<environment_context>skip</environment_context>"),
      { timestamp, type: "response_item", payload: { type: "function_call_output", output: long } },
      { timestamp, type: "response_item", payload: { type: "reasoning", text: "skip" } },
      response("user", "hi"), response("assistant", long),
    ]), "codex")
    expect(s.messages.map(m => m.content)).toEqual(["hi", long])
  })

  test("reads zstd rollouts", async () => {
    const path = join(dir, "compressed.jsonl.zst")
    const { zstdCompressSync } = Bun as unknown as { zstdCompressSync(data: Buffer): Uint8Array }
    writeFileSync(path, zstdCompressSync(Buffer.from([meta, response("user", "hello")].map(r => JSON.stringify(r)).join("\n"))))
    const [s] = await parseTranscript(path, "codex")
    expect(s.messages[0].content).toBe("hello")
  })

  test("rejects truncated JSON so an incremental refresh can retry without quoting private content", async () => {
    const path = join(dir, "broken.jsonl")
    writeFileSync(path, JSON.stringify(meta) + '\n{"secret":"sensitive')
    await expect(parseTranscript(path, "codex")).rejects.toThrow(/^Malformed JSONL at line 2$/)
  })
})
