#!/usr/bin/env bun
/** reconvo — unified conversation search across Claude Code, Codex and OpenCode. */

import { spawnSync } from "node:child_process"
import { parseArgs } from "node:util"
import { runIndex } from "./db/indexer.ts"
import { close, getIndexPath } from "./db/index.ts"
import * as Q from "./db/queries.ts"
import { detect, scope } from "./context/git.ts"
import { ansi } from "./util/ansi.ts"
import { agoLong, col, truncatePlain, parseSince } from "./util/fmt.ts"
import { sessionTag, type Session, type Source } from "./types.ts"

const { dim: DIM, bold: BOLD, reset: RESET, cyan: CYAN } = ansi

class UsageError extends Error {}

function fail(msg: string): never {
  throw new UsageError(msg)
}

const bool = { type: "boolean" } as const
const str = { type: "string" } as const
const options = {
  all: bool, json: bool, global: bool, force: bool, verbose: { ...bool, short: "v" },
  source: str, since: str, role: str, limit: str, from: str, to: str,
  around: str, radius: str, head: str, tail: str,
}
const scoped = ["all", "source", "since"]
const list = [...scoped, "limit"]
const allowed: Record<string, string[]> = {
  index: ["force", "json"],
  sessions: [...list, "json"],
  search: [...list, "json", "role"],
  files: [...list, "json"],
  stats: [...scoped, "json"],
  browse: list,
  pick: [...list, "json"],
  read: ["from", "to", "around", "radius", "role", "json"],
  skim: ["head", "tail", "role", "json"],
  resume: [],
  skill: ["global"],
}

function parseSource(value?: string): Source | undefined {
  if (value === undefined) return
  if (value === "claude" || value === "claude-code") return "claude-code"
  if (value === "opencode" || value === "oc") return "opencode"
  if (value === "codex") return "codex"
  fail("Invalid --source. Expected claude, codex or opencode.")
}

function integer(name: string, value?: string, min = 0): number | undefined {
  if (value === undefined) return
  const n = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min) {
    fail(`--${name} requires an integer >= ${min}`)
  }
  return n
}

// Reject invalid input before starting any index work.
function parse(cmd: string, args: string[]) {
  if (!Object.hasOwn(allowed, cmd)) fail(`Unknown command: ${cmd}\nRun 'reconvo help' for usage.`)
  const { values, positionals, tokens } = parseArgs({ args, options, tokens: true, allowPositionals: true })
  const seen = new Set<string>()
  for (const token of tokens) {
    if (token.kind !== "option") continue
    const key = token.name
    if (!allowed[cmd].includes(key) && !(key === "verbose" && cmd !== "skill")) {
      fail(`--${key} is not supported by ${cmd}`)
    }
    if (seen.has(key)) fail(`Duplicate flag: --${key}`)
    seen.add(key)
  }
  const target = positionals[0]
  if (cmd === "search") {
    if (!target || positionals.some(word => !word)) fail("Usage: reconvo search <query> [options]")
  } else if (["read", "skim", "resume", "files"].includes(cmd)) {
    if (!target || positionals.length !== 1) {
      fail(`Usage: reconvo ${cmd} <${cmd === "files" ? "path" : "session-id"}> [options]`)
    }
  } else if (positionals.length > (cmd === "skill" ? 1 : 0)) {
    fail(`Unexpected argument for ${cmd}`)
  }
  if (values.role !== undefined && !["user", "assistant"].includes(values.role)) {
    fail("Invalid --role. Expected user or assistant.")
  }
  const sinceMs = values.since === undefined ? undefined : parseSince(values.since)
  if (values.since !== undefined && !Number.isSafeInteger(sinceMs)) {
    fail("Invalid --since. Examples: 2h, 3d, 1w, today, yesterday, 2026-03-10")
  }
  const from = integer("from", values.from)
  const to = integer("to", values.to)
  const around = integer("around", values.around)
  const radius = integer("radius", values.radius)
  if (from !== undefined && to !== undefined && from > to) fail("--to must be >= --from")
  if (around === undefined && radius !== undefined) fail("--radius requires --around")
  if (around !== undefined && (from !== undefined || to !== undefined)) fail("--around conflicts with --from and --to")
  return {
    ...values, positionals, target, source: parseSource(values.source), sinceMs,
    limit: integer("limit", values.limit, 1), from, to, around, radius,
    head: integer("head", values.head), tail: integer("tail", values.tail),
  }
}

type Args = ReturnType<typeof parse>

async function filters(args: Args) {
  const ctx = args.all ? null : await detect()
  return {
    source: args.source, sinceMs: args.sinceMs, scopePaths: ctx ? scope(ctx) : undefined,
    limit: args.limit, includeArchived: !!args.all,
  }
}

async function index(args: Args, auto: boolean): Promise<void> {
  const stats = await runIndex({ force: args.force, verbose: args.verbose })
  const summary = `Indexed ${stats.sessionsIndexed} sessions from ${stats.filesIndexed} files ` +
    `(${stats.filesChecked} checked) in ${(stats.elapsed / 1000).toFixed(1)}s`
  if (auto) {
    if (args.verbose || stats.filesIndexed > 0) console.error(summary)
  } else if (args.json) {
    console.log(JSON.stringify({ ...stats, indexPath: getIndexPath() }))
  } else {
    console.log(summary)
    console.log(`Index: ${getIndexPath()}`)
  }
  if (stats.errors.length) {
    console.error(`reconvo: ${stats.errors.length} indexing error(s). Results may be incomplete.`)
    for (const error of stats.errors.slice(0, args.verbose ? undefined : 3)) console.error(error)
    if (!auto) process.exitCode = 1
  }
}

function displayId(s: Session): string {
  // Codex groups nearby sessions under the same time-derived prefix.
  return s.source === "codex" ? s.id : s.id.slice(0, 8)
}

async function listSessions(args: Args, path?: string): Promise<void> {
  const opts = await filters(args)
  const results = path ? await Q.searchByFile(path, opts) : await Q.listSessions(opts)
  if (args.json) {
    console.log(JSON.stringify(results, null, 2))
    return
  }
  if (results.length === 0) {
    console.log(path ? `No sessions found for "${path}".` : "No sessions found.")
    if (!args.all) console.log(`${DIM}(try --all to search all projects and archives)${RESET}`)
    return
  }
  for (const s of results) {
    const age = agoLong(s.lastAt)
    const dirName = s.directory.split("/").pop() ?? s.directory
    const branch = s.branch ? `${DIM}${s.branch}${RESET} ` : ""
    console.log(
      `${sessionTag(s)}${col(dirName, 18)} ${branch}${col(s.title, 40)} ${DIM}${col(age, 8)} ${s.messageCount} msgs  ${displayId(s)}${RESET}`,
    )
  }
}

async function cmdSearch(args: Args): Promise<void> {
  const keywords = args.positionals
  const results = await Q.searchSessions(keywords, { ...await filters(args), role: args.role })

  if (args.json) {
    console.log(JSON.stringify(results, null, 2))
    return
  }

  if (results.length === 0) {
    console.log(`No results for "${keywords.join(" ")}"`)
    if (!args.all) console.log(`${DIM}(try --all to search all projects)${RESET}`)
    return
  }

  for (const hit of results) {
    const s = hit.session
    const dirName = s.directory.split("/").pop() ?? s.directory
    const age = agoLong(s.lastAt)
    const src = sessionTag(s)
    const roleColor = hit.role === "user" ? CYAN : DIM

    console.log(`${src}${BOLD}${dirName}${RESET}  ${DIM}${age}  ${displayId(s)}  [${hit.position}]${RESET}`)
    console.log(`  ${roleColor}${hit.role}${RESET}: ${truncatePlain(hit.snippet.replace(/\s+/g, " "), 120)}`)
    console.log()
  }
}

async function cmdRead(args: Args): Promise<void> {
  const { from, to, around, radius, role } = args
  const messages = await Q.readMessages(args.target, { from, to, around, radius, role })
  if (args.json) {
    console.log(JSON.stringify(messages, null, 2))
    return
  }

  if (messages.length === 0) {
    fail(`No messages found for session: ${args.target}`)
  }

  for (const m of messages) {
    const roleColor = m.role === "user" ? CYAN : DIM
    const age = agoLong(m.timestamp)
    console.log(`${DIM}[${m.position}]${RESET} ${roleColor}${m.role}${RESET}  ${DIM}${age}${RESET}`)
    console.log(m.content)
    console.log()
  }
}

async function cmdSkim(args: Args): Promise<void> {
  const result = await Q.skimSession(args.target, args.head, args.tail, args.role)
  if (args.json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }

  for (const m of result.head) {
    const roleColor = m.role === "user" ? CYAN : DIM
    console.log(`${DIM}[${m.position}]${RESET} ${roleColor}${m.role}${RESET}`)
    console.log(m.content)
    console.log()
  }

  if (result.skipped > 0) {
    console.log(`${DIM}... ${result.skipped} messages skipped ...${RESET}`)
    console.log()
  }

  for (const m of result.tail) {
    const roleColor = m.role === "user" ? CYAN : DIM
    console.log(`${DIM}[${m.position}]${RESET} ${roleColor}${m.role}${RESET}`)
    console.log(m.content)
    console.log()
  }

  console.log(`${DIM}${result.total} total messages${RESET}`)
}

async function cmdStats(args: Args): Promise<void> {
  const { scopePaths, source, sinceMs, includeArchived } = await filters(args)
  const result = await Q.getStats(scopePaths, source, sinceMs, includeArchived)
  if (args.json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }

  console.log(`${BOLD}Model Usage${RESET}`)
  for (const m of result.models) {
    console.log(
      `  ${col(m.model, 30)} ${col(String(m.turns) + " turns", 12)} ${DIM}out: ${(m.outputTokens / 1e6).toFixed(1)}M  cache_r: ${(m.cacheRead / 1e9).toFixed(1)}B  cache_w: ${(m.cacheWrite / 1e6).toFixed(1)}M${RESET}`,
    )
  }

  console.log()
  console.log(`${BOLD}Daily Activity${RESET}`)
  for (const d of result.daily.slice(-14)) {
    console.log(
      `  ${col(d.day, 12)} ${col(d.sessions + " sessions", 14)} ${DIM}${d.userMsgs} user  ${d.assistantTurns} asst${RESET}`,
    )
  }
}

async function cmdPick(args: Args): Promise<void> {
  const sessions = await Q.listSessions({ ...await filters(args), limit: args.limit ?? 200 })
  await close()
  if (sessions.length === 0) {
    process.stderr.write("No sessions found.\n")
    process.exitCode = 1
    return
  }

  const { pick } = await import("./pick.ts")
  const selected = await pick(sessions)

  if (selected) {
    console.log(JSON.stringify({
      source: selected.source,
      id: selected.id,
      directory: selected.directory,
    }))
  } else {
    process.exitCode = 130
  }
}

async function cmdSkill(args: Args): Promise<void> {
  const sub = args.target
  const scope: "global" | "project" = args.global ? "global" : "project"

  const { installSkill, uninstallSkill, isSkillInstalled, getSkillPath } = await import("./skill.ts")

  if (sub === "install") {
    const path = installSkill(scope)
    console.log(`Installed ${BOLD}reconvo${RESET} skill (${scope}) → ${DIM}${path}${RESET}`)
  } else if (sub === "uninstall") {
    const path = uninstallSkill(scope)
    if (path) {
      console.log(`Uninstalled ${BOLD}reconvo${RESET} skill (${scope})`)
    } else {
      console.log(`${DIM}not installed (${scope})${RESET}`)
    }
  } else if (sub === "status" || !sub) {
    const globalInstalled = isSkillInstalled("global")
    const projectInstalled = isSkillInstalled("project")
    const mark = (b: boolean) => b ? "✓" : "·"
    console.log(`${mark(globalInstalled)}  global   ${DIM}${getSkillPath("global")}${RESET}`)
    console.log(`${mark(projectInstalled)}  project  ${DIM}${getSkillPath("project")}${RESET}`)
  } else {
    fail(`Usage: reconvo skill <install|uninstall|status> [--global]\nDefault scope is project.`)
  }
}

async function resume(session: Session): Promise<void> {
  await close()
  if (session.archived) fail(`Original transcript unavailable. Read the archived copy with reconvo read ${session.id}`)
  const { source, id, directory } = session
  const command = source === "claude-code" ? "claude" : source === "codex" ? "codex" : "opencode"
  const flag = source === "codex" ? "resume" : source === "opencode" ? "--session" : "--resume"
  if (!directory || id.startsWith("-")) fail("Missing session directory or invalid session ID")
  console.error(`${DIM}${source} → ${directory}${RESET}`)
  const { error, status, signal } = spawnSync(command, [flag, id], { stdio: "inherit", cwd: directory })
  if (error) fail(`Could not run ${command} in ${directory}: ${error.message}`)
  if (signal) fail(`${command} exited on ${signal}`)
  process.exitCode = status ?? 1
}

function cmdHelp(): void {
  console.log(`${BOLD}reconvo${RESET} — recall conversations across Claude Code, Codex and OpenCode

${BOLD}Commands:${RESET}
  index              Build/update search index (incremental)
  sessions           List sessions (most recent first)
  search <query>     Search conversations by keyword
  read <id>          Read messages from a session
  skim <id>          Head + tail preview of a session
  stats              Usage dashboard
  files <path>       Find sessions matching a file path
  browse             Interactive TUI navigator
  pick               Interactive session picker (outputs JSON to stdout)
  resume <id>        Open a session in its original tool
  skill <cmd>        Install/uninstall the reconvo agent skill
  help               Show this help

${BOLD}Index flags:${RESET}
  --force            Re-index all available files
  --verbose, -v      Show progress

${BOLD}Read flags:${RESET}
  --from N           Start at message position N
  --to M             Stop before position M
  --around N         Center on position N
  --radius R         Context radius (default: 3)
  --head N --tail M  First N and last M messages (skim)
  --role <role>      Filter search, read or skim to user or assistant

${BOLD}General flags:${RESET}
  --all              Include all projects and index-only archives
  --source <src>     Filter: claude, codex, opencode
  --limit N          Maximum sessions (sessions, search, files, browse, pick)
  --since <expr>     Time filter: 2h, 3d, 1w, today, yesterday, 2026-03-10
  --json             JSON output (index, sessions, search, read, skim, files, stats)

${BOLD}Context:${RESET}
  Inside a git repo, results are scoped to that project.
  Use --all to search everything, including indexed history without source files.
  The index auto-updates before queries.
`)
}

async function main() {
  const args = process.argv.slice(2)
  if (["help", "--help", "-h"].includes(args[0])) return cmdHelp()
  const cmd = !args.length || args[0].startsWith("-") ? "browse" : args.shift()!
  const opts = parse(cmd, args)
  if (cmd === "skill") return cmdSkill(opts)
  if (cmd === "index") return index(opts, false)

  await index(opts, true)
  switch (cmd) {
    case "sessions": return listSessions(opts)
    case "files": return listSessions(opts, opts.target)
    case "search": return cmdSearch(opts)
    case "read": return cmdRead(opts)
    case "skim": return cmdSkim(opts)
    case "stats": return cmdStats(opts)
    case "pick": return cmdPick(opts)
    case "browse": {
      const { browse } = await import("./browse/tui.ts")
      const selected = await browse({ ...await filters(opts), limit: opts.limit ?? 500 })
      if (selected) return resume(selected)
      return
    }
    case "resume": {
      const session = await Q.resolveSession(opts.target)
      if (!session) fail(`No unique session found for: ${opts.target}`)
      return resume(session)
    }
  }
}

// A downstream reader such as head can close a pipe before a long transcript drains.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error
  })
}

try {
  try {
    await main()
  } finally {
    await close()
  }
} catch (e: any) {
  process.exitCode = 1
  console.error(`reconvo: ${e?.message ?? String(e)}`)
  if (process.env.DEBUG && !(e instanceof UsageError)) console.error(e?.stack)
}

// Flush piped output before the forced exit used to avoid Bun's NAPI GC crash.
await Promise.all([process.stdout, process.stderr].map(
  stream => stream.destroyed ? undefined : new Promise<void>(resolve => stream.write("", () => resolve())),
))
process.exit(process.exitCode ?? 0)
