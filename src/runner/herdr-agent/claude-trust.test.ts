import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { claudeGlobalConfigPath, claudeProjectPath, trustClaudeWorkspace } from "./claude-trust"

const dirs: string[] = []

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hs-claude-trust-"))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("claudeGlobalConfigPath", () => {
  test("CLAUDE_CONFIG_DIR があればその下の .claude.json を使う", () => {
    expect(claudeGlobalConfigPath({ CLAUDE_CONFIG_DIR: "/cfg/claude" })).toBe(
      "/cfg/claude/.claude.json",
    )
  })

  test("CLAUDE_CONFIG_DIR がなければ home の .claude.json を使う", () => {
    expect(claudeGlobalConfigPath({})).toBe(join(homedir(), ".claude.json"))
  })
})

describe("claudeProjectPath", () => {
  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", args, { cwd, stdio: "ignore" })
  }

  test("git worktree はメインのリポジトリのパスにまとめる", () => {
    const root = realpathSync(makeDir())
    const repo = join(root, "repo")
    const worktree = join(repo, ".git", "worktree", "herdr", "issue-1")
    mkdirSync(repo)
    git(repo, "init", "-q")
    git(
      repo,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    )
    git(repo, "worktree", "add", "-q", "-b", "issue-1", worktree)

    expect(claudeProjectPath(worktree)).toBe(repo)
    expect(claudeProjectPath(repo)).toBe(repo)
  })

  test("git のリポジトリでなければ workspace のパスをそのまま使う", () => {
    const dir = realpathSync(makeDir())

    expect(claudeProjectPath(dir)).toBe(dir)
  })
})

describe("trustClaudeWorkspace", () => {
  test("既存の設定と project の値を残したまま trust を承認済みにする", () => {
    const configPath = join(makeDir(), ".claude.json")
    writeFileSync(
      configPath,
      JSON.stringify({
        numStartups: 3,
        projects: {
          "/repo/other": { hasTrustDialogAccepted: true },
          "/repo/wt": { allowedTools: ["Bash"], hasTrustDialogAccepted: false },
        },
      }),
    )

    trustClaudeWorkspace("/repo/wt", configPath)

    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
      numStartups: 3,
      projects: {
        "/repo/other": { hasTrustDialogAccepted: true },
        "/repo/wt": {
          allowedTools: ["Bash"],
          hasTrustDialogAccepted: true,
          hasCompletedProjectOnboarding: true,
        },
      },
    })
  })

  test("設定ファイルがなければ作成する", () => {
    const configPath = join(makeDir(), "nested", ".claude.json")

    trustClaudeWorkspace("/repo/wt", configPath)

    expect(existsSync(configPath)).toBeTrue()
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
      projects: {
        "/repo/wt": { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true },
      },
    })
  })

  test("既存の設定ファイルの権限を保つ", () => {
    const configPath = join(makeDir(), ".claude.json")
    writeFileSync(configPath, "{}", { mode: 0o600 })

    trustClaudeWorkspace("/repo/wt", configPath)

    expect(statSync(configPath).mode & 0o777).toBe(0o600)
  })

  test("新しく作る設定ファイルは本人だけが読み書きできる", () => {
    const configPath = join(makeDir(), ".claude.json")

    trustClaudeWorkspace("/repo/wt", configPath)

    expect(statSync(configPath).mode & 0o777).toBe(0o600)
  })

  test("設定ファイルが symlink ならリンク先を書き換えて symlink を残す", () => {
    const dir = makeDir()
    const targetPath = join(dir, "real.json")
    const linkPath = join(dir, ".claude.json")
    writeFileSync(targetPath, "{}", { mode: 0o600 })
    symlinkSync(targetPath, linkPath)

    trustClaudeWorkspace("/repo/wt", linkPath)

    expect(lstatSync(linkPath).isSymbolicLink()).toBeTrue()
    expect(JSON.parse(readFileSync(targetPath, "utf8")).projects["/repo/wt"]).toMatchObject({
      hasTrustDialogAccepted: true,
    })
  })
})
