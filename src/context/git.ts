import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

export interface GitContext {
  root: string
  siblings: string[]
}

export async function detect(cwd: string = process.cwd()): Promise<GitContext | null> {
  let root: string
  try {
    const { stdout } = await run("git", ["-C", cwd, "rev-parse", "--show-toplevel"])
    root = stdout.replace(/\n$/, "")
  } catch {
    return null
  }

  // NUL-separated paths survive spaces, non-ASCII names and git's quoting rules.
  const raw = await run("git", ["-C", cwd, "worktree", "list", "--porcelain", "-z"])
    .then(({ stdout }) => stdout, () => "")
  const siblings = raw.split("\0")
    .filter(line => line.startsWith("worktree "))
    .map(line => line.slice("worktree ".length))

  return { root, siblings }
}

export function scope(ctx: GitContext): string[] {
  // Never include their shared parent. It may contain many unrelated repos.
  return [...new Set([ctx.root, ...ctx.siblings])]
}
