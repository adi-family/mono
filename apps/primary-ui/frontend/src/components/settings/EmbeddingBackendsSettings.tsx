import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";

import { sourceName } from "../../lib/app-chat-sources";
import { embeddingBackendsKey, loadEmbeddingBackends } from "../../lib/embedding-backends";
import { useSettingsSource } from "../../lib/settings-source";
import { EmbeddingBackendDetail } from "./embedding-backends/EmbeddingBackendDetail";
import { EmbeddingBackendList } from "./embedding-backends/EmbeddingBackendList";
import { useEmbeddingBackendActions } from "./embedding-backends/useEmbeddingBackendActions";

function EmbeddingBackendsSection({ source }: { source?: string }) {
  const [params] = useSearchParams();
  const id = params.get("backend");
  const creating = id === null && params.get("new") === "1";
  const cloneId = params.get("clone");
  const machine = source ? sourceName(source) : "this machine";

  const query = useQuery({
    queryKey: embeddingBackendsKey(source),
    queryFn: loadEmbeddingBackends(source),
    refetchInterval: (q) =>
      q.state.data?.assignments?.some((item) => item.index_status?.reembedding) ? 3_000 : false,
    retry: false,
  });
  const actions = useEmbeddingBackendActions(source);
  const place = `${id ?? ""}|${creating}|${cloneId ?? ""}`;
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    actions.moved();
  }, [place]);

  if (id !== null || creating) {
    return (
      <EmbeddingBackendDetail
        source={source}
        machine={machine}
        query={query}
        id={id}
        creating={creating}
        cloneId={cloneId}
        actions={actions}
      />
    );
  }
  return <EmbeddingBackendList machine={machine} query={query} actions={actions} />;
}

export function EmbeddingBackendsSettings() {
  const [source] = useSettingsSource();
  // Switching machines starts fresh so edits from one machine never leak to another.
  return <EmbeddingBackendsSection key={source ?? ""} source={source} />;
}
