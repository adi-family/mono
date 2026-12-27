import { useEffect, useMemo } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";

import { TaskByIdDocument } from "../../graphql/generated/graphql";
import { useLiveGraphql } from "../../lib/live-ws";
import {
  loadTask,
  loadTaskBodies,
  mapWholeTask,
  taskBodiesKey,
  taskKey,
  wholeTaskKey,
  type TaskBodies,
  type TaskRow,
  type WholeTaskRow,
} from "../../lib/tasks";

const isWhole = (row: TaskRow): row is WholeTaskRow => row.details !== undefined;

/** Reads the details, input and result of an open task, which its row in a list lacks. */
export function useWholeTask(source: string | undefined, listed: TaskRow | undefined) {
  const id = listed && !isWhole(listed) ? listed.id : null;
  const queryKey = wholeTaskKey(source, id);
  const variables = useMemo(() => (id ? { id } : undefined), [id]);
  const live = useLiveGraphql({
    enabled: id !== null,
    source,
    document: TaskByIdDocument,
    variables,
    queryKey,
    transform: mapWholeTask,
  });
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => loadTask(source, id!)({ signal }),
    enabled: id !== null,
    refetchInterval: live ? false : source ? 15_000 : 5_000,
    retry: false,
  });

  // A live answer about the task that was open before can still land under this one's key.
  const read = query.data?.id === id ? query.data : null;
  const whole = listed && isWhole(listed) ? listed : read;
  // A task opened again starts with what was read last time. An edit made from that would put back
  // what has changed since, so it waits until the read has caught up with the list.
  const editable =
    whole && listed && whole.updated_at >= listed.updated_at
      ? source
        ? { ...whole, source }
        : whole
      : null;

  return {
    /** What the list lacks of the task, or null until it is read. */
    body: whole && { details: whole.details, input: whole.input, result: whole.result },
    /** The task as an edit can start from it, or null while that is not known. */
    editable,
    loading: id !== null && query.isPending,
    error: editable ? null : query.error,
    onRetry: () => void query.refetch(),
  };
}

/**
 * Reads the details of all tasks across `sources` if those in `rows` lack them, to look for
 * `sought` in. They are at most a minute old when a search begins, and do not follow the tasks
 * while it lasts.
 */
export function useTaskBodies(
  sourceOrSources: string | undefined | readonly (string | undefined)[],
  rows: readonly TaskRow[],
  sought: string,
) {
  const sources = useMemo(
    () => (Array.isArray(sourceOrSources) ? sourceOrSources : [sourceOrSources]),
    [sourceOrSources],
  );
  const searching = sought.trim() !== "";
  const queries = useQueries({
    queries: sources.map((source) => ({
      queryKey: taskBodiesKey(source),
      queryFn: loadTaskBodies(source),
      enabled: searching && rows.some((row) => row.source === source && !isWhole(row)),
      staleTime: 60_000,
      retry: false,
    })),
  });

  // A search typed over another one does not enable the query anew, which would read them again.
  useEffect(() => {
    if (!searching) return;
    queries.forEach((query, index) => {
      const source = sources[index];
      if (query.isStale && rows.some((row) => row.source === source && !isWhole(row))) {
        void query.refetch({ cancelRefetch: false });
      }
    });
  }, [sought]);

  const data = useMemo<TaskBodies | undefined>(() => {
    let merged: TaskBodies | undefined;
    queries.forEach((query, index) => {
      if (!query.data) return;
      const source = sources[index];
      if (!merged) merged = {};
      for (const [id, body] of Object.entries(query.data)) {
        merged[taskKey(source, id)] = body;
      }
    });
    return merged;
  }, [queries, sources]);

  const firstError = queries.find((query) => query.isError)?.error ?? null;

  return {
    data,
    isFetching: queries.some((query) => query.isFetching),
    isError: firstError !== null,
    error:
      firstError instanceof Error ? firstError : firstError ? new Error(String(firstError)) : null,
    refetch: () =>
      Promise.all(
        queries
          .filter((query) => query.isError || query.isStale)
          .map((query) => query.refetch({ cancelRefetch: false })),
      ),
  };
}
