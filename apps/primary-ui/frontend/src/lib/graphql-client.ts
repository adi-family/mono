import {
  useMutation,
  useQuery,
  type UseMutationOptions,
  type UseQueryOptions,
} from "@tanstack/react-query";

import type { TypedDocumentString } from "../graphql/generated/graphql";
import { appApiBase } from "./app-api";
import {
  getCachedNodeVersion,
  isCachedNodeAtLeast,
  NODE_VERSION_TTL_MS,
  nodeSupportsMinVersion,
  resetNodeVersionCache,
} from "./node-version";

export interface GraphqlErrorDetail {
  message: string;
  locations?: Array<{ line: number; column: number }>;
  path?: Array<string | number>;
  extensions?: Record<string, unknown>;
}

interface GraphqlResponsePayload<TResult> {
  data?: TResult | null;
  errors?: GraphqlErrorDetail[];
  error?: string;
}

export class GraphqlApiError extends Error {
  readonly status: number;
  readonly errors: GraphqlErrorDetail[];

  constructor(message: string, status: number, errors: GraphqlErrorDetail[] = []) {
    super(message);
    this.name = "GraphqlApiError";
    this.status = status;
    this.errors = errors;
  }
}

export function graphqlEndpoint(source?: string): string {
  return `${appApiBase(source)}/graphql`;
}

/** First ADI releases that expose `/api/graphql`. Older paired nodes use REST directly. */
export const GRAPHQL_MIN_VERSION = {
  regular: "1.59.0",
  enterprise: "2026.41.0",
} as const;

const REMOTE_UNAVAILABLE_TTL_MS = NODE_VERSION_TTL_MS;
const remoteGraphqlUnavailableUntil = new Map<string, number>();

/**
 * Whether a GraphQL error from a paired remote node means that node's older `adi-app`
 * does not expose `/api/graphql` yet (`viewer.rs` wraps a remote 404 as 502 naming the path).
 */
export function isRemoteGraphqlUnavailable(source: string | undefined, cause: unknown): boolean {
  if (source === undefined || !(cause instanceof GraphqlApiError)) return false;
  if (cause.status === 404) return true;
  return cause.status === 502 && cause.message.includes("/api/graphql");
}

/** Clear cached remote GraphQL availability and node version probes (primarily for tests). */
export function resetRemoteGraphqlCache(): void {
  remoteGraphqlUnavailableUntil.clear();
  resetNodeVersionCache();
}

/** Remember that a paired remote node does not expose `/api/graphql` for the TTL window. */
export function markRemoteGraphqlUnavailable(source: string): void {
  remoteGraphqlUnavailableUntil.set(source, Date.now() + REMOTE_UNAVAILABLE_TTL_MS);
}

/** Whether a paired remote node is currently cached as lacking `/api/graphql`. */
export function isCachedRemoteGraphqlUnavailable(source: string | undefined): boolean {
  if (source === undefined) return false;
  if (isCachedNodeAtLeast(source, GRAPHQL_MIN_VERSION) === false) return true;
  const until = remoteGraphqlUnavailableUntil.get(source);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  remoteGraphqlUnavailableUntil.delete(source);
  return false;
}

/**
 * Execute a codegen-typed GraphQL document against `/api/graphql` (or a paired node's proxy).
 */
export async function graphqlRequest<TResult, TVariables>(
  source: string | undefined,
  document: TypedDocumentString<TResult, TVariables>,
  variables?: TVariables,
  signal?: AbortSignal,
): Promise<TResult> {
  if (source !== undefined) {
    if (isCachedRemoteGraphqlUnavailable(source)) {
      throw new GraphqlApiError(`${source} has no /api/graphql endpoint`, 502);
    }
    if (!(await nodeSupportsMinVersion(source, GRAPHQL_MIN_VERSION))) {
      markRemoteGraphqlUnavailable(source);
      const version = getCachedNodeVersion(source);
      throw new GraphqlApiError(
        `${source}${version ? ` (v${version})` : ""} requires ADI >= v${GRAPHQL_MIN_VERSION.regular} (or Enterprise >= v${GRAPHQL_MIN_VERSION.enterprise}) for /api/graphql`,
        502,
      );
    }
  }

  const payload =
    variables === undefined
      ? { query: document.toString() }
      : { query: document.toString(), variables };

  const response = await fetch(graphqlEndpoint(source), {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });

  let parsed: GraphqlResponsePayload<TResult> | null = null;
  try {
    parsed = (await response.json()) as GraphqlResponsePayload<TResult>;
  } catch {
    parsed = null;
  }

  const gqlErrors = Array.isArray(parsed?.errors) ? parsed.errors : [];
  if (!response.ok) {
    const message =
      gqlErrors[0]?.message ??
      (typeof parsed?.error === "string" ? parsed.error : null) ??
      `GraphQL request failed (${response.status}).`;
    const err = new GraphqlApiError(message, response.status, gqlErrors);
    if (isRemoteGraphqlUnavailable(source, err)) {
      remoteGraphqlUnavailableUntil.set(source!, Date.now() + REMOTE_UNAVAILABLE_TTL_MS);
    }
    throw err;
  }

  if (gqlErrors.length > 0) {
    throw new GraphqlApiError(
      gqlErrors[0]?.message || "GraphQL execution failed.",
      response.status,
      gqlErrors,
    );
  }

  if (parsed?.data === undefined || parsed.data === null) {
    throw new GraphqlApiError("GraphQL response contained no data.", response.status);
  }

  return parsed.data;
}

type EmptyVariables = Record<string, never>;

export function useGraphqlQuery<TResult, TVariables = EmptyVariables>(
  options: Omit<UseQueryOptions<TResult, GraphqlApiError>, "queryFn"> & {
    document: TypedDocumentString<TResult, TVariables>;
    variables?: TVariables;
    source?: string;
  },
) {
  const { document, variables, source, ...queryOptions } = options;
  return useQuery<TResult, GraphqlApiError>({
    ...queryOptions,
    queryFn: ({ signal }) => graphqlRequest(source, document, variables, signal),
  });
}

export function useGraphqlMutation<TResult, TVariables = EmptyVariables>(
  document: TypedDocumentString<TResult, TVariables>,
  options?: Omit<UseMutationOptions<TResult, GraphqlApiError, TVariables>, "mutationFn"> & {
    source?: string;
  },
) {
  const { source, ...mutationOptions } = options ?? {};
  return useMutation<TResult, GraphqlApiError, TVariables>({
    ...mutationOptions,
    mutationFn: (variables) => graphqlRequest(source, document, variables),
  });
}
