import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { z } from "zod"

export const modelSelectionSchema = z.object({
  agent: z.enum(["opencode", "claude", "codex"]),
  model: z.string().trim().min(1),
})

export type ModelSelection = z.infer<typeof modelSelectionSchema>

function workflowSelectionsDirectory(cwd: string): string {
  return resolve(cwd, ".workaholic/workflow-models")
}

export function modelSelectionPath(cwd: string, workflow?: string): string {
  if (workflow === undefined) return resolve(cwd, ".workaholic/model-selection.json")
  const key = createHash("sha256").update(resolve(cwd, workflow)).digest("hex")
  return join(workflowSelectionsDirectory(cwd), `${key}.json`)
}

export async function listWorkflowSelections(cwd: string) {
  const directory = workflowSelectionsDirectory(cwd)
  const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []
    throw error
  })
  const selections = await Promise.all(
    entries
      .filter((entry) => /^[a-f0-9]{64}\.json$/.test(entry))
      .map((entry) => readModelSelection(join(directory, entry))),
  )
  return selections
    .filter((selection) => selection?.workflow)
    .sort((left, right) => (left?.workflow ?? "").localeCompare(right?.workflow ?? ""))
}

const storedSelectionSchema = modelSelectionSchema.extend({ workflow: z.string().optional() })
type StoredSelection = z.infer<typeof storedSelectionSchema>

export async function readModelSelection(path: string): Promise<StoredSelection | null> {
  const content = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null
    throw error
  })
  return content === null ? null : storedSelectionSchema.parse(JSON.parse(content))
}

export async function writeModelSelection(path: string, selection: StoredSelection): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporaryPath = `${path}.${crypto.randomUUID()}.tmp`
  try {
    await writeFile(temporaryPath, `${JSON.stringify(selection)}\n`, { mode: 0o600 })
    await rename(temporaryPath, path)
  } finally {
    await rm(temporaryPath, { force: true })
  }
}
