// Exercise the published Node bundle. Bun can emit independent module copies
// for lazy imports, so tests against TypeScript alone miss double-open bugs.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
const work = mkdtempSync(join(tmpdir(), "reconvo-"))
const cli = join(work, "cli.js")
const node = Bun.which("node")!

beforeAll(() => {
  execFileSync(process.execPath, ["run", "build.ts", work], { cwd: root })
  symlinkSync(join(root, "node_modules"), join(work, "node_modules"), "dir")
  writeFileSync(join(work, "package.json"), '{"type":"module"}')
})
afterAll(() => rmSync(work, { recursive: true, force: true }))

function sandbox() {
  const home = mkdtempSync(join(work, "case-"))
  const repo = join(home, "demo-app")
  const claude = join(home, ".claude", "projects", repo.replaceAll("/", "-"))
  const codex = join(home, ".codex", "sessions", "2026", "01", "01")
  const db = join(home, "index.duckdb")
  const env = { ...process.env, PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"),
    RECONVO_INDEX: db, OPENCODE_DB: join(home, "missing.db") }
  mkdirSync(claude, { recursive: true })
  mkdirSync(codex, { recursive: true })
  execFileSync("git", ["init", "-q", repo])
  const cwd = execFileSync("git", ["-C", repo, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
  const run = (...args: string[]) => spawnSync(node, [cli, ...args], { env, cwd, encoding: "utf8" })
  const json = (...args: string[]) => {
    const r = run(...args, "--json")
    if (r.status !== 0) throw new Error(r.stderr)
    return JSON.parse(r.stdout)
  }
  const line = (sessionId: string, content: string, directory = cwd) => JSON.stringify({
    type: "user", timestamp: "2026-02-01T00:00:00Z", sessionId, cwd: directory, message: { role: "user", content },
  }) + "\n"
  return { db, claude, codex, cwd, env, run, json, line }
}

test("search, sessions, files and stats go through the real index", () => {
  const t = sandbox()
  copyFileSync(join(root, "fixtures/claude-code/test-session.jsonl"), join(t.claude, "fixture.jsonl"))
  const sessions = t.json("sessions", "--all")
  expect(sessions.map((s: any) => s.messageCount)).toEqual([2, 4])
  expect(sessions[0].title).toContain("pagination")
  expect(t.json("search", "auth", "pagination", "--all")).toHaveLength(2)
  expect(t.json("files", "auth/middleware.ts", "--all")).toHaveLength(1)
  expect(t.json("stats", "--all").models[0]).toMatchObject({ outputTokens: 650, turns: 3 })
})

test("literal project boundary, a short turn, ambiguous prefixes and a change beyond file five", () => {
  const t = sandbox()
  for (let i = 0; i < 7; i++) {
    writeFileSync(join(t.claude, i + ".jsonl"), t.line("shared-" + i, "ok", i === 0 ? t.cwd + "-other" : t.cwd))
  }
  expect(t.json("sessions")).toHaveLength(6)
  expect(t.run("read", "shared-").stderr).toContain("Ambiguous")
  expect(t.run("skim", "shared-").status).toBe(1)
  const path = join(t.claude, "6.jsonl")
  appendFileSync(path, t.line("shared-6", "x".repeat(400) + " needle_100%"))
  const hits = t.json("search", "needle_100%")
  expect(hits[0].snippet).toContain("needle_100%")
  expect(hits[0].position).toBe(1)
  expect(t.json("search", "needleA100")).toHaveLength(0)
  expect(t.json("index").filesIndexed).toBe(0)
  unlinkSync(path)
  expect(t.json("search", "needle")).toHaveLength(0)
  expect(t.json("search", "needle", "--all")[0].session.archived).toBe(true)
  expect(t.json("index", "--force").filesIndexed).toBe(6)
  expect(t.json("read", "shared-6")).toHaveLength(2)
  expect(t.run("resume", "shared-6").stderr).toContain("archived copy")
})

test("failed refresh is visible and leaves the old version for a successful retry", () => {
  const t = sandbox()
  const path = join(t.claude, "test.jsonl")
  writeFileSync(path, t.line("test", "original"))
  t.json("index")
  writeFileSync(path, t.line("test", "changed") + '{"private":"secret')
  const failure = t.run("index")
  expect(failure.status).toBe(1)
  expect(failure.stderr).not.toContain("secret")
  expect(t.json("read", "test")[0].content).toBe("original")
  writeFileSync(path, t.line("test", "changed"))
  expect(t.json("read", "test").map((m: any) => m.content)).toEqual(["changed"])
})

test("Codex message blocks, role filters, position windows and resume dispatch", () => {
  const t = sandbox()
  const id = "01234567-0123-4567-89ab-abcdefabcdef"
  const rows = [
    { type: "session_meta", payload: { id, cwd: t.cwd } },
    { type: "event_msg", payload: { type: "user_message", message: "Hello" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello there" }] } },
  ]
  writeFileSync(join(t.codex, "rollout.jsonl"), rows.map(r => JSON.stringify(r)).join("\n"))
  const hit = t.json("search", "hello", "--role", "assistant", "--source", "codex")[0]
  expect(hit.session).toMatchObject({ id, source: "codex", directory: t.cwd, messageCount: 2 })
  expect(t.json("read", id, "--around", String(hit.position), "--radius", "0")).toHaveLength(1)
  expect(t.json("search", "hello", "--source", "claude")).toHaveLength(0)
  expect(t.run("search", "hello", "--source", "typo").status).toBe(1)
  const bin = join(t.cwd, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "codex"), '#!/bin/sh\necho "$PWD $1 $2"\nexit 42\n', { mode: 0o755 })
  t.env.PATH = bin + ":" + process.env.PATH
  const result = t.run("resume", id)
  expect(result.status).toBe(42)
  expect(result.stdout.trim()).toBe(t.cwd + " resume " + id)
})

test("overlapping CLI writers share a complete index", async () => {
  const t = sandbox()
  writeFileSync(join(t.claude, "a.jsonl"), t.line("one", "concurrent"))
  const readers = Array.from({ length: 6 }, () => Bun.spawn([node, cli, "search", "concurrent", "--json"],
    { env: t.env, cwd: t.cwd, stdout: "pipe", stderr: "pipe" }))
  await Promise.all(readers.map(async child => {
    expect(await child.exited).toBe(0)
    expect(await new Response(child.stdout).json()).toHaveLength(1)
  }))
  expect(t.json("read", "one")).toHaveLength(1)
})

test("an unreadable index is never unlinked automatically", () => {
  const t = sandbox()
  writeFileSync(t.db, "keep this archive")
  expect(t.run("index").status).toBe(1)
  expect(readFileSync(t.db, "utf8")).toBe("keep this archive")
})

test("legacy migration preserves index-only history and eliminates duplicate positions", () => {
  const t = sandbox()
  execFileSync(node, ["-e", `
    const db = new (require("duckdb").Database)(process.env.RECONVO_INDEX)
    db.exec(\`
      CREATE TABLE session AS SELECT 'old' AS id, 'claude-code' AS source, '/old' AS directory,
        NULL::VARCHAR AS branch, 'archive' AS title, NULL::VARCHAR AS parent_id,
        1000 AS started_at, 2000 AS last_at, 1 AS message_count, NULL::VARCHAR AS root_uuid;
      CREATE TABLE message AS SELECT 'old' AS session_id, 'user' AS role, 'preserved' AS content,
        1000 AS timestamp_ms, 0 AS position, NULL::VARCHAR AS model, 0 AS output_tokens, 0 AS cache_read, 0 AS cache_write
        FROM range(2);
    \`, err => { if (err) throw err; db.close() })
  `], { cwd: root, env: t.env })
  expect(t.json("read", "old")).toHaveLength(1)
  expect(t.json("sessions", "--all")[0]).toMatchObject({ archived: true, messageCount: 1 })
})
