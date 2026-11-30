import { spawn } from "node:child_process"
import type { ResultOf } from "gql.tada"
import type { Issue, TrackerConfig } from "../domain/types"
import { isActiveState } from "../orchestrator/scheduling"
import { normalizeState } from "../utils/normalize"
import { withRetry } from "../utils/retry"
import {
  type GraphqlPayload,
  type GraphqlRunner,
  type GraphqlVariables,
  issueBodyQuery,
  itemsByIdsQuery,
  type ProjectItemNode,
  projectFieldsQuery,
  projectItemsQuery,
  request,
  updateDraftIssueBodyMutation,
  updateIssueBodyMutation,
  updateItemStateMutation,
  viewerQuery,
} from "./github/graphql"
import type { IssueTrackerClient } from "./types"

export type { GraphqlPayload } from "./github/graphql"

export type ProjectField = {
  id: string
  name: string
  type: string
  options?: Array<{ id: string; name: string }>
}

type RateLimit = { cost: number; remaining: number; resetAt: string } | null

export class GitHubProjectClient implements IssueTrackerClient {
  private resolvedOwner: string | null = null
  private readonly runQuery: GraphqlRunner

  constructor(
    private readonly config: TrackerConfig,
    runQuery?: GraphqlRunner,
    private readonly writeLog?: (line: string) => void,
  ) {
    this.runQuery =
      runQuery ?? ((query, variables) => runGhGraphql(query, variables, this.writeLog))
  }

  async fetchProjectFields(): Promise<ProjectField[]> {
    this.debugLog("tracker fetchProjectFields start")
    const owner = await this.resolveOwner()

    const project = await this.fetchProjectWithFields(owner)

    const fields: ProjectField[] = []
    for (const node of project.fields.nodes ?? []) {
      if (node && "id" in node) {
        fields.push({
          id: node.id,
          name: node.name,
          type: node.__typename,
          options: "options" in node ? node.options : undefined,
        })
      }
    }

    this.debugLog(`tracker fetchProjectFields done count=${fields.length}`)
    return fields
  }

  async fetchCandidateIssues(activeStates?: string[]): Promise<Issue[]> {
    this.debugLog("tracker fetchCandidateIssues start")
    if (activeStates && activeStates.length > 0) {
      return this.fetchItemsByActiveStates(activeStates)
    }
    return this.fetchAllItems()
  }

  private async fetchItemsByActiveStates(activeStates: string[]): Promise<Issue[]> {
    const issues: Issue[] = []
    const seen = new Set<string>()
    for (const state of activeStates) {
      const filter = buildStatusFilter(state)
      this.debugLog(`tracker fetchItemsByActiveStates state=${state} filter=${filter}`)
      const pageIssues = await this.fetchItemsWithFilter(filter)
      for (const issue of pageIssues) {
        if (seen.has(issue.id)) {
          continue
        }
        seen.add(issue.id)
        issues.push(issue)
      }
    }
    this.debugLog(`tracker fetchItemsByActiveStates done count=${issues.length}`)
    return issues
  }

  async fetchIssuesByStates(states: string[]): Promise<Issue[]> {
    this.debugLog(`tracker fetchIssuesByStates start states=${states.join(",")}`)
    const all = await this.fetchAllItems()
    return all.filter((item) =>
      states.some((state) => normalizeState(state) === normalizeState(item.state)),
    )
  }

  async fetchIssueStatesByIds(ids: string[]): Promise<Issue[]> {
    if (ids.length === 0) {
      this.debugLog("tracker fetchIssueStatesByIds ids=0")
      return []
    }

    this.debugLog(`tracker fetchIssueStatesByIds start ids=${ids.length}`)
    const data = await request(this.runQuery, itemsByIdsQuery, { ids })
    this.logRateLimit(data.rateLimit)
    const issues: Issue[] = []
    for (const node of data.nodes) {
      if (!node || !("id" in node)) {
        continue
      }
      issues.push(normalizeProjectItem(node, node.project.url))
    }

    this.debugLog(`tracker fetchIssueStatesByIds done count=${issues.length}`)
    return issues
  }

  async moveIssueToState(issueId: string, state: string): Promise<void> {
    this.debugLog(`tracker moveIssueToState issue=${issueId} state=${state}`)
    const owner = await this.resolveOwner()
    const project = await this.fetchProjectWithFields(owner)

    const statusField = project.fields.nodes?.find(
      (field) => field?.__typename === "ProjectV2SingleSelectField" && field.name === "Status",
    )
    if (!statusField || !("options" in statusField)) {
      throw new Error("github_project_status_field_not_found")
    }

    const normalizedTarget = normalizeState(state)
    const option = statusField.options.find(
      (item) => normalizeState(item.name) === normalizedTarget,
    )
    if (!option) {
      throw new Error(`github_project_status_option_not_found:${state}`)
    }

    await request(this.runQuery, updateItemStateMutation, {
      projectId: project.id,
      itemId: issueId,
      fieldId: statusField.id,
      optionId: option.id,
    })
    this.debugLog(`tracker moveIssueToState done issue=${issueId} option=${option.id}`)
  }

  async updateItemDescription(issue: Issue, description: string): Promise<void> {
    if (!issue.issueNodeId) {
      this.debugLog(
        `tracker updateItemDescription skipped issue=${issue.id} reason=no_issue_node_id`,
      )
      return
    }

    const isDraftIssue = issue.identifier.startsWith("draft:")
    this.debugLog(`tracker updateItemDescription start issue=${issue.id} isDraft=${isDraftIssue}`)

    if (isDraftIssue) {
      await request(this.runQuery, updateDraftIssueBodyMutation, {
        draftIssueId: issue.issueNodeId,
        body: description,
      })
    } else {
      await request(this.runQuery, updateIssueBodyMutation, {
        issueId: issue.issueNodeId,
        body: description,
      })
    }

    this.debugLog(`tracker updateItemDescription done issue=${issue.id}`)
  }

  async fetchIssueDescription(issue: Issue): Promise<string | null> {
    if (!issue.issueNodeId) {
      return issue.description
    }

    const isDraftIssue = issue.identifier.startsWith("draft:")
    if (isDraftIssue) {
      this.debugLog(`tracker fetchIssueDescription fallback draft issue=${issue.id}`)
      const issues = await this.fetchIssueStatesByIds([issue.id])
      const found = issues.find((item) => item.id === issue.id)
      return found?.description ?? issue.description
    }

    this.debugLog(`tracker fetchIssueDescription start issue=${issue.id}`)
    const data = await request(this.runQuery, issueBodyQuery, { id: issue.issueNodeId })
    const body = data.node && "body" in data.node ? data.node.body : null
    this.debugLog(`tracker fetchIssueDescription done issue=${issue.id} hasBody=${body != null}`)
    return body ?? null
  }

  private async fetchAllItems(): Promise<Issue[]> {
    return this.fetchItemsWithFilter("")
  }

  private async fetchItemsWithFilter(filter: string): Promise<Issue[]> {
    const issues: Issue[] = []
    let after: string | null = null
    const owner = await this.resolveOwner()

    while (true) {
      this.debugLog(
        `tracker query operation=project_items filter=${filter || "none"} after=${after || "start"}`,
      )
      const data: ResultOf<typeof projectItemsQuery> = await request(
        this.runQuery,
        projectItemsQuery,
        {
          owner,
          number: this.config.github_project?.number ?? 0,
          after,
          filter,
        },
      )

      this.logRateLimit(data.rateLimit)

      const project =
        data.repositoryOwner && "projectV2" in data.repositoryOwner
          ? data.repositoryOwner.projectV2
          : null
      if (!project) {
        throw new Error("github_project_not_found")
      }

      const nodes = compact(project.items.nodes)
      issues.push(...nodes.map((node) => normalizeProjectItem(node, project.url)))
      this.debugLog(
        `tracker items page count=${nodes.length} hasNextPage=${project.items.pageInfo.hasNextPage}`,
      )

      if (!project.items.pageInfo.hasNextPage) {
        break
      }

      const cursor = project.items.pageInfo.endCursor
      if (!cursor) {
        throw new Error("github_project_missing_cursor")
      }
      after = cursor
    }

    this.debugLog(
      `tracker fetchItemsWithFilter done count=${issues.length} filter=${filter || "none"}`,
    )
    return issues
  }

  private async fetchProjectWithFields(owner: string) {
    const data = await request(this.runQuery, projectFieldsQuery, {
      owner,
      number: this.config.github_project?.number ?? 0,
    })
    const project =
      data.repositoryOwner && "projectV2" in data.repositoryOwner
        ? data.repositoryOwner.projectV2
        : null
    if (!project) {
      throw new Error("github_project_not_found")
    }
    return project
  }

  private logRateLimit(rateLimit: RateLimit): void {
    if (rateLimit) {
      this.debugLog(
        `tracker rateLimit cost=${rateLimit.cost} remaining=${rateLimit.remaining} resetAt=${rateLimit.resetAt}`,
      )
    }
  }

  private async resolveOwner(): Promise<string> {
    if (this.resolvedOwner) {
      this.debugLog(`tracker resolveOwner cached=${this.resolvedOwner}`)
      return this.resolvedOwner
    }

    const configOwner = this.config.github_project?.owner
    if (configOwner && configOwner !== "@me") {
      this.resolvedOwner = configOwner
      this.debugLog(`tracker resolveOwner configured=${this.resolvedOwner}`)
      return this.resolvedOwner
    }

    this.debugLog("tracker resolveOwner @me")
    this.debugLog("tracker query operation=viewer")
    const data = await request(this.runQuery, viewerQuery, {})
    const login = data.viewer.login.trim()
    if (!login) {
      throw new Error("github_viewer_login_not_found")
    }
    this.resolvedOwner = login
    this.debugLog(`tracker resolveOwner resolved=${this.resolvedOwner}`)
    return this.resolvedOwner
  }

  private debugLog(line: string): void {
    this.writeLog?.(line)
  }

  shouldRun(issue: Issue, activeStates: string[]): boolean {
    return isActiveState(issue.state, activeStates)
  }
}

export function quoteFilterValue(value: string): string {
  if (/^[A-Za-z0-9_.-]+$/.test(value)) {
    return value
  }
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
}

export function buildStatusFilter(state: string): string {
  return `Status:${quoteFilterValue(state)}`
}

export function normalizeProjectItem(node: ProjectItemNode, projectUrl: string): Issue {
  const fields = collectFields(node.fieldValues.nodes)
  const status = fields.Status ?? "Backlog"
  const priority = normalizePriority(fields.Priority ?? null)

  if (node.content?.__typename === "Issue") {
    const issue = node.content
    return {
      id: node.id,
      identifier: `${issue.repository.nameWithOwner}#${issue.number}`,
      title: issue.title,
      description: issue.body || null,
      priority,
      state: status,
      repository: issue.repository.nameWithOwner,
      fields,
      url: issue.url,
      labels: compact(issue.labels?.nodes).map((label) => label.name.toLowerCase()),
      blockedBy: compact(issue.blockedBy.nodes).map((dependency) => ({
        id: dependency.id,
        identifier: `${dependency.repository.nameWithOwner}#${dependency.number}`,
        state: dependency.state,
      })),
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
      issueNodeId: issue.id,
      hasOpenPullRequest: compact(issue.closedByPullRequestsReferences?.nodes).some(
        (pullRequest) => pullRequest.state === "OPEN",
      ),
    }
  }

  const draftTitle = node.content?.__typename === "DraftIssue" ? node.content.title : node.id
  const draftBody = node.content?.__typename === "DraftIssue" ? node.content.body : null
  const draftId = node.fullDatabaseId ?? "0"
  const draftIssueNodeId = node.content?.__typename === "DraftIssue" ? node.content.id : null

  return {
    id: node.id,
    identifier: `draft:${draftId}`,
    title: draftTitle,
    description: draftBody || null,
    priority,
    state: status,
    repository: null,
    fields,
    url: `${projectUrl}?pane=issue&itemId=${draftId}`,
    labels: [],
    blockedBy: [],
    createdAt: null,
    updatedAt: null,
    issueNodeId: draftIssueNodeId,
  }
}

function compact<T>(nodes: ReadonlyArray<T | null> | null | undefined): T[] {
  return (nodes ?? []).filter((node): node is T => node != null)
}

type FieldValueNode = NonNullable<NonNullable<ProjectItemNode["fieldValues"]["nodes"]>[number]>

function collectFields(
  nodes: ProjectItemNode["fieldValues"]["nodes"],
): Record<string, string | null> {
  const fields: Record<string, string | null> = {}

  for (const node of nodes ?? []) {
    if (!node || !("field" in node)) {
      continue
    }
    const fieldName = node.field && "name" in node.field ? node.field.name.trim() : undefined
    if (!fieldName) {
      continue
    }

    const value = readFieldValue(node)
    if (value !== null) {
      fields[fieldName] = value
    }
  }

  return fields
}

function readFieldValue(node: FieldValueNode): string | null {
  const candidates = [
    "text" in node ? node.text : null,
    "name" in node ? node.name : null,
    "date" in node ? node.date : null,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim()
    }
  }

  return null
}

function normalizePriority(value: string | null): number | null {
  if (!value) {
    return null
  }

  const normalized = value.trim().toUpperCase()
  if (normalized === "P0") {
    return 1
  }
  if (normalized === "P1") {
    return 2
  }
  if (normalized === "P2") {
    return 3
  }
  if (normalized === "P3") {
    return 4
  }
  return null
}

export function buildGhArgs(query: string, variables: GraphqlVariables): string[] {
  const args = ["api", "graphql", "-f", `query=${query}`]
  for (const [key, value] of Object.entries(variables)) {
    if (value == null || (typeof value === "string" && value.length === 0)) {
      continue
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        args.push("-F", `${key}[]=${item}`)
      }
    } else {
      args.push("-F", `${key}=${value}`)
    }
  }
  return args
}

async function runGhGraphqlOnce(
  query: string,
  variables: GraphqlVariables,
  writeLog?: (line: string) => void,
): Promise<GraphqlPayload> {
  const args = buildGhArgs(query, variables)

  writeLog?.(
    `tracker gh command=gh args=${args.filter((arg) => !arg.startsWith("query=")).join(" ")}`,
  )

  return new Promise((resolve, reject) => {
    const child = spawn("gh", args, { stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk)
    })

    child.on("close", (code) => {
      if (code !== 0) {
        writeLog?.(`tracker gh result exit=${code ?? 1} stderr=${stderr.trim() || "-"}`)
        reject(new Error(`gh_graphql_failed:${stderr.trim()}`))
        return
      }

      try {
        writeLog?.(`tracker gh result exit=0 stderr=${stderr.trim() || "-"}`)
        const parsed = JSON.parse(stdout) as GraphqlPayload
        if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
          reject(new Error(`gh_graphql_errors:${JSON.stringify(parsed.errors)}`))
          return
        }
        resolve(parsed)
      } catch (error) {
        reject(error)
      }
    })

    child.on("error", (error) => {
      writeLog?.(`tracker gh error ${String(error)}`)
      reject(error)
    })
  })
}

async function runGhGraphql(
  query: string,
  variables: GraphqlVariables,
  writeLog?: (line: string) => void,
): Promise<GraphqlPayload> {
  return withRetry(() => runGhGraphqlOnce(query, variables, writeLog), {
    times: 2,
    baseDelayMs: 1000,
    onRetry: (error, attempt) => {
      writeLog?.(
        `tracker gh retry attempt=${attempt + 1} error=${error instanceof Error ? error.message : String(error)}`,
      )
    },
  })
}
