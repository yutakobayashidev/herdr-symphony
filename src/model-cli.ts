import { rm } from "node:fs/promises"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import {
  listWorkflowSelections,
  modelSelectionPath,
  modelSelectionSchema,
  readModelSelection,
  writeModelSelection,
} from "./storage/model-selection"
import { formatError } from "./utils/error"

const help = [
  "Usage: herdr-symphony model set --agent <opencode|claude|codex> --model <id> [--workflow <path>]",
  "       herdr-symphony model show [--workflow <path>]",
  "       herdr-symphony model reset [--workflow <path>]",
  "",
  "Run this command from Symphony's working directory.",
  "The selection applies to new sessions for issues without a Model value.",
  "Without --workflow, set and reset affect the shared default.",
  "Codex requires a workflow using herdr_core.",
].join("\n")

export async function runModelCli(
  args: string[],
  cwd: string,
  stdout: (chunk: string) => void,
  stderr: (chunk: string) => void,
): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    stdout(`${help}\n`)
    return 0
  }

  const [command, ...options] = args
  try {
    if (command !== "set" && command !== "show" && command !== "reset") {
      throw new Error("Use model set, model show, or model reset. See model --help.")
    }
    const { values } = parseArgs({
      args: options,
      options: {
        workflow: { type: "string" },
        agent: { type: "string" },
        model: { type: "string" },
      },
    })
    if (command !== "set" && (values.agent !== undefined || values.model !== undefined)) {
      throw new Error("--agent and --model are available with model set.")
    }
    if (values.workflow !== undefined && !values.workflow.trim()) {
      throw new Error("--workflow requires a path.")
    }
    const workflow = values.workflow === undefined ? undefined : resolve(cwd, values.workflow)
    const path = modelSelectionPath(cwd, workflow)
    if (command === "set") {
      const selection = modelSelectionSchema.safeParse(values)
      if (!selection.success) {
        throw new Error("Provide --agent <opencode|claude|codex> and a non-empty --model <id>.")
      }
      await writeModelSelection(path, { ...selection.data, workflow })
    } else if (command === "reset") {
      await rm(path, { force: true })
    }

    const scoped = workflow === undefined ? null : await readModelSelection(path)
    const shared = await readModelSelection(modelSelectionPath(cwd))
    const selection = scoped ?? shared
    const source = scoped ? `workflow ${workflow}` : "shared"
    stdout(
      selection
        ? `Runtime default (${source}): ${selection.agent} ${selection.model}\n`
        : `Runtime default: unset. Using WORKFLOW.md defaults\n`,
    )
    if (workflow === undefined) {
      for (const entry of await listWorkflowSelections(cwd)) {
        if (entry) stdout(`Workflow override: ${entry.workflow} — ${entry.agent} ${entry.model}\n`)
      }
    }
    return 0
  } catch (error) {
    stderr(`${formatError(error)}\n`)
    return 1
  }
}
