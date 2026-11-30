import { type FragmentOf, initGraphQLTada, type TadaDocumentNode } from "gql.tada"
import { print } from "graphql"
import type { introspection } from "./graphql-env"

export const graphql = initGraphQLTada<{
  introspection: introspection
  scalars: {
    BigInt: string
    Date: string
    DateTime: string
    URI: string
  }
}>()

export const projectItemFragment = graphql(`
  fragment ProjectItemFields on ProjectV2Item @_unmask {
    id
    fullDatabaseId
    content {
      __typename
      ... on DraftIssue {
        id
        title
        body
      }
      ... on Issue {
        id
        number
        title
        body
        state
        url
        createdAt
        updatedAt
        repository {
          nameWithOwner
        }
        labels(first: 50) {
          nodes {
            name
          }
        }
        blockedBy(first: 50) {
          nodes {
            id
            number
            title
            state
            repository {
              nameWithOwner
            }
          }
        }
        closedByPullRequestsReferences(first: 10) {
          nodes {
            state
          }
        }
      }
    }
    fieldValues(first: 20) {
      nodes {
        ... on ProjectV2ItemFieldSingleSelectValue {
          name
          field {
            ... on ProjectV2SingleSelectField {
              name
            }
          }
        }
        ... on ProjectV2ItemFieldTextValue {
          text
          field {
            ... on ProjectV2FieldCommon {
              name
            }
          }
        }
        ... on ProjectV2ItemFieldDateValue {
          date
          field {
            ... on ProjectV2FieldCommon {
              name
            }
          }
        }
      }
    }
  }
`)

export const projectItemsQuery = graphql(
  `
    query ProjectItems($owner: String!, $number: Int!, $after: String, $filter: String!) {
      rateLimit {
        cost
        remaining
        resetAt
      }
      repositoryOwner(login: $owner) {
        ... on ProjectV2Owner {
          projectV2(number: $number) {
            url
            items(first: 20, after: $after, query: $filter) {
              pageInfo {
                hasNextPage
                endCursor
              }
              nodes {
                ...ProjectItemFields
              }
            }
          }
        }
      }
    }
  `,
  [projectItemFragment],
)

export const itemsByIdsQuery = graphql(
  `
    query ProjectItemsByIds($ids: [ID!]!) {
      rateLimit {
        cost
        remaining
        resetAt
      }
      nodes(ids: $ids) {
        ... on ProjectV2Item {
          ...ProjectItemFields
          project {
            url
          }
        }
      }
    }
  `,
  [projectItemFragment],
)

export const viewerQuery = graphql(`
  query Viewer {
    viewer {
      login
    }
  }
`)

export const projectFieldsQuery = graphql(`
  query ProjectFields($owner: String!, $number: Int!) {
    repositoryOwner(login: $owner) {
      ... on ProjectV2Owner {
        projectV2(number: $number) {
          id
          fields(first: 50) {
            nodes {
              __typename
              ... on ProjectV2FieldCommon {
                id
                name
              }
              ... on ProjectV2SingleSelectField {
                options {
                  id
                  name
                }
              }
            }
          }
        }
      }
    }
  }
`)

export const updateItemStateMutation = graphql(`
  mutation UpdateProjectItemState(
    $projectId: ID!
    $itemId: ID!
    $fieldId: ID!
    $optionId: String!
  ) {
    updateProjectV2ItemFieldValue(
      input: {
        projectId: $projectId
        itemId: $itemId
        fieldId: $fieldId
        value: { singleSelectOptionId: $optionId }
      }
    ) {
      projectV2Item {
        id
      }
    }
  }
`)

export const updateIssueBodyMutation = graphql(`
  mutation UpdateIssueBody($issueId: ID!, $body: String) {
    updateIssue(input: { id: $issueId, body: $body }) {
      issue {
        id
      }
    }
  }
`)

export const updateDraftIssueBodyMutation = graphql(`
  mutation UpdateDraftIssueBody($draftIssueId: ID!, $body: String) {
    updateProjectV2DraftIssue(input: { draftIssueId: $draftIssueId, body: $body }) {
      draftIssue {
        id
      }
    }
  }
`)

export const issueBodyQuery = graphql(`
  query IssueBody($id: ID!) {
    node(id: $id) {
      ... on Issue {
        body
      }
    }
  }
`)

export type ProjectItemNode = FragmentOf<typeof projectItemFragment>

export type GraphqlVariables = Record<string, unknown>

export type GraphqlPayload = {
  data?: unknown
  errors?: unknown[]
}

export type GraphqlRunner = (query: string, variables: GraphqlVariables) => Promise<GraphqlPayload>

export async function request<Result, Variables extends GraphqlVariables>(
  run: GraphqlRunner,
  document: TadaDocumentNode<Result, Variables>,
  variables: Variables,
): Promise<Result> {
  const payload = await run(print(document), variables)
  if (payload.data == null) {
    throw new Error("github_graphql_no_data")
  }
  return payload.data as Result
}
