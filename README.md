# reconvo

Search local Claude Code, Codex and OpenCode conversations from the terminal.

```text
Claude Code   ~/.claude/projects/*/*.jsonl          ┐
Codex         ~/.codex/{sessions,archived_sessions} ├─→ DuckDB ─→ search, browse, read
OpenCode      ~/.local/share/opencode/opencode.db   ┘
```

## Install

```bash
npm install -g reconvo
```

Upgrading from 0.5.0 or earlier? [Back up your index](#history-and-recovery) before the first query. Version 0.6.0 migrates it automatically.

### From source

```bash
git clone https://github.com/awhitty/reconvo.git
cd reconvo
bun install
bun run build
bun link
```

The built CLI runs on Node. Use Node with native Zstandard support or install
`zstd` on PATH to read compressed Codex transcripts. OpenCode uses DuckDB's
SQLite extension, which may download on first use.

## Usage

```bash
reconvo                                  # interactive browser
reconvo sessions --since 1w              # recent sessions in this Git repo
reconvo search "auth middleware" --all   # literal phrase across projects and archives
reconvo search auth --source codex --role user --json
reconvo files src/db/index.ts --json     # mentions in conversation text
reconvo skim 510c7782                    # first and last messages
reconvo read 510c7782 --around 12        # context for a search hit
reconvo stats --source claude --json
reconvo pick                             # select a session, emit JSON
reconvo resume 510c7782                  # open in the original tool and directory
reconvo index --verbose                  # check and refresh sources explicitly
```

Within a Git repo, scope includes its worktrees and their subdirectories.
Outside Git, searches span available projects. `--all` includes history whose
original files are gone. Use a full ID or unique prefix for read, skim and resume.

Search is case-insensitive. Separate query arguments match **any** term.
Each hit includes a zero-based position for `read --around`. The browser
uses `j/k` to navigate, `tab` to change views, `/` to filter, `a` to
toggle project scope, `enter` to resume, `c` to copy the ID and `q` to quit.

| Flag | Applies to |
|------|------------|
| `--source claude\|codex\|opencode` | sessions, search, files, stats, browse, pick |
| `--since 2h\|3d\|1w\|today\|yesterday\|2026-03-10` | sessions by last activity, search/files/stats by message time, browse and pick |
| `--role user\|assistant` | search, read, skim |
| `--limit N` | sessions, search, files, browse, pick |
| `--from N --to M` | read positions from N up to but excluding M |
| `--around N --radius R` | read a window around N, default radius 3 |
| `--head N --tail M` | skim |
| `--json` | index, sessions, search, files, read, skim, stats |

## History and recovery

**Keep a backup of `~/.local/share/reconvo/index.duckdb` and its adjacent
`.wal` file if present.** With all reconvo processes stopped, copy them
together into a private directory before upgrading. The index contains
conversation text and may hold the only surviving copies of old messages.
A source file that disappears leaves its sessions marked `[archive]`
(`archived: true` in JSON). They remain readable by ID and discoverable
with `--all`. Original tools may no longer be able to resume them.
Codex's own archived rollout files are still source files.

Queries check all source fingerprints, including the OpenCode SQLite WAL.
`index --force` reparses all available files and preserves index-only sessions.
A failed refresh reports the file and retries on the next query. An explicit
`index` exits nonzero on errors. Use `--verbose` for individual filenames.

The index covers text turns, excluding tool payloads, reasoning and setup
messages. Stats count indexed messages. Token counts cover only usage reported
on those messages. Codex turn-level token totals are unavailable here.

Set `RECONVO_INDEX`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `OPENCODE_DB`
to override the index file and source locations. Use a separate index for
each independent set of sources.

## Development

```bash
bun run test        # includes the bundled Node CLI against temporary data
bun run typecheck
bun run build
```

[MIT](LICENSE)
