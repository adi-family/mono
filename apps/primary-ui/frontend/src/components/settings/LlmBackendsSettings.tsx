import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";

import { sourceName } from "../../lib/app-chat-sources";
import {
  llmBackendsKey,
  llmFormSpecKey,
  loadLlmBackends,
  loadLlmFormSpec,
} from "../../lib/llm-backends";
import { useSettingsSource } from "../../lib/settings-source";
import { LlmBackendDetail } from "./llm-backends/LlmBackendDetail";
import { LlmBackendList } from "./llm-backends/LlmBackendList";
import { useLlmBackendActions } from "./llm-backends/useLlmBackendActions";

function LlmBackendsSection({ source }: { source?: string }) {
  const [params] = useSearchParams();
  const id = params.get("backend");
  const creating = id === null && params.get("new") === "1";
  const initialKind = params.get("kind") === "group" ? "group" : "single";
  const cloneId = params.get("clone");
  const machine = source ? sourceName(source) : "this machine";

  // Holds change in the background as runs hit limits or the prober clears them, so poll gently.
  const query = useQuery({
    queryKey: llmBackendsKey(source),
    queryFn: loadLlmBackends(source),
    refetchInterval: source ? 15_000 : 5_000,
    retry: false,
  });
  const formSpec = useQuery({
    queryKey: llmFormSpecKey(source),
    queryFn: loadLlmFormSpec(source),
    staleTime: 60_000,
    retry: false,
  });
  const actions = useLlmBackendActions(source);
  const place = `${id ?? ""}|${creating}|${cloneId ?? ""}|${initialKind}`;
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
      <LlmBackendDetail
        source={source}
        machine={machine}
        query={query}
        spec={formSpec.data}
        id={id}
        creating={creating}
        initialKind={initialKind}
        cloneId={cloneId}
        actions={actions}
      />
    );
  }
  return <LlmBackendList machine={machine} query={query} actions={actions} />;
}

export function LlmBackendsSettings() {
  const [source] = useSettingsSource();
  // Switching machines starts fresh so edits from one machine never leak to another.
  return <LlmBackendsSection key={source ?? ""} source={source} />;
}
