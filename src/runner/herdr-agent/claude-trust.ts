import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"

export function claudeGlobalConfigPath(env: Record<string, string | undefined>): string {
  return join(env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json")
}

export function claudeProjectPath(workspacePath: string): string {
  try {
    const commonDir = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: workspacePath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim()
    return basename(commonDir) === ".git" ? dirname(commonDir) : workspacePath
  } catch {
    return workspacePath
  }
}

export function trustClaudeWorkspace(workspacePath: string, configPath: string): void {
  const exists = existsSync(configPath)
  const targetPath = exists ? realpathSync(configPath) : configPath
  const mode = exists ? statSync(targetPath).mode & 0o777 : 0o600
  const config: Record<string, unknown> = exists ? JSON.parse(readFileSync(targetPath, "utf8")) : {}
  const projects = (config.projects ?? {}) as Record<string, Record<string, unknown>>
  projects[workspacePath] = {
    ...projects[workspacePath],
    hasTrustDialogAccepted: true,
    hasCompletedProjectOnboarding: true,
  }
  config.projects = projects

  mkdirSync(dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.herdr-symphony-${process.pid}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { mode })
  chmodSync(tmpPath, mode)
  renameSync(tmpPath, targetPath)
}
