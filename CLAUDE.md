# reconvo

Local conversation search across Claude Code, Codex and OpenCode. Bun builds the
Node CLI. TypeScript is strict. Keep the TUI in raw ANSI.

## Data path

- `src/db/transcripts.ts` streams Claude and Codex JSONL and compressed rollouts.
- `src/db/indexer.ts` discovers files and reads OpenCode SQLite. Commit each
  file's sessions, messages and manifest fingerprint in one transaction.
- `src/db/index.ts` owns the persistent DuckDB handle and migration. Share the
  handle across lazy bundle imports. Detach before waiting for input or resume.
- `src/db/queries.ts` serves the CLI and TUI. Index-only sessions are archives.
  Never auto-delete an index on failure. Preserve the database and WAL together.

## Verification

Run `bun run typecheck`, `bun run test` and `bun run build`. Exercise the
built Node bundle. Use temporary sources and an isolated index like
`test/cli.test.ts`. Keep personal transcripts out of fixtures and logs.
