// Build the same executable on macOS and Linux, including in the CLI tests.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const out = process.argv[2] || "dist"
const build = await Bun.build({
  entrypoints: ["src/cli.ts"], target: "node", external: ["duckdb"],
})
if (!build.success) throw new AggregateError(build.logs, "Build failed")
mkdirSync(out, { recursive: true })
const file = join(out, "cli.js")
const js = await build.outputs[0].text()
writeFileSync(file, js.replace(/^#!.*\n/, "#!/usr/bin/env node\nprocess.noDeprecation = true;\n"))
chmodSync(file, 0o755)
