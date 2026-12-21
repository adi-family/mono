import { useEffect, useMemo, useRef, useState } from "react";

import { ChatToolCall, ChatToolOutput } from "@design-system/ui";

import { getSteps, type AgentStep } from "../../lib/app-chat";
import { groupErrorCount } from "../../lib/app-chat-activity";
import { activityStatus, toolDisplayName } from "../../lib/app-chat-transcript";
import { eventDisplayMode } from "../../lib/chat-preferences";
import { matchMcpToolStep } from "../../lib/mcp-apps";
import { matchAdiToolInvocation } from "../../lib/ui-snippets";
import { EventRow } from "./EventRow";
import { ToolActivity, ToolStepFrames, toolStepHasUiFrames } from "./ToolActivity";
import type { ActivityProps, FoldedStep, ToolStep } from "./types";

/** One read of a run's calls: the run they belong to, and the request that answered them. */
type LoadedSteps = { run: string; key: string; steps: AgentStep[] };

export function FoldedActivity({ step, ...props }: ActivityProps & { step: FoldedStep }) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<LoadedSteps | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef<LoadedSteps | null>(null);
  const failed = useRef<{ key: string; attempt: number } | null>(null);
  const { agent, runId, source } = props.conversation;
  const { turn } = props;
  const { from, to, count, status } = step;
  // Where a run starts is what it is; its end, size and status move with every call while it is
  // being written. They say when to read it again, never that the calls on screen are another run's.
  const runKey = JSON.stringify([source ?? "", agent, runId, turn, from]);
  const requestKey = JSON.stringify([runKey, to, count, status]);

  // Detect whether this folded group includes a known MCP App tool, a UI-enabled `adi-tools` tool,
  // or a preview hinting at an emitted snippet so we can surface its interactive frame even while
  // the raw step list remains collapsed.
  const mayHaveAppUi = useMemo(() => {
    for (const toolName of step.tools) {
      if (matchMcpToolStep(toolName, props.mcpAppServers)) return true;
      if (
        props.adiTools?.some(
          (t) => t.has_ui && !t.archived_at && (t.id === toolName || t.bin_name === toolName),
        )
      ) {
        return true;
      }
    }
    if (step.preview) {
      if (matchAdiToolInvocation("Bash", step.preview, props.adiTools)) return true;
      if (/adi-ui|adi-snippet|ADI_SNIPPET:/i.test(step.preview)) return true;
    }
    return false;
  }, [step.tools, step.preview, props.mcpAppServers, props.adiTools]);

  const shouldLoad = open || mayHaveAppUi;

  useEffect(() => {
    if (!shouldLoad) return;
    if (failed.current?.key === requestKey && failed.current.attempt === attempt) return;
    setError(null);
    // A settled run reads the same every time; one that is running is read again when reopened.
    if (status !== "running" && latest.current?.key === requestKey) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const steps = await getSteps({ agent, runId, source }, turn, from, to, controller.signal);
        if (controller.signal.aborted) return;
        failed.current = null;
        latest.current = { run: runKey, key: requestKey, steps };
        setLoaded(latest.current);
        // Schedule after completion so slow reads never overlap. A failure stops this loop.
        if (status === "running")
          timer = setTimeout(() => {
            void load();
          }, 1000);
      } catch {
        if (controller.signal.aborted) return;
        failed.current = { key: requestKey, attempt };
        setError(
          latest.current?.run === runKey
            ? "Could not refresh activity details."
            : "Could not load activity details.",
        );
      }
    }
    void load();
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [shouldLoad, attempt, runKey, requestKey, agent, runId, source, turn, from, to, status]);

  // The calls of an earlier read stay up until the next one answers. Swapping them for a loading
  // line, or for a failure, would build every row again and close the ones the reader had opened.
  const rawSteps = loaded?.run === runKey ? loaded.steps : null;
  const steps = rawSteps
    ? rawSteps.filter((item) => {
        if (item.kind === "event")
          return eventDisplayMode(props.preferences, item.type) !== "hidden";
        if (item.kind === "tool")
          return eventDisplayMode(props.preferences, "tool.call") !== "hidden";
        if (item.kind === "thinking")
          return eventDisplayMode(props.preferences, "thinking") !== "hidden";
        return true;
      })
    : null;
  const tools = steps?.filter((item) => item.kind === "tool");
  const errorCount = tools
    ? tools.filter((item) => item.status === "error").length
    : groupErrorCount(props.stats, turn, from, to);
  const groupStatus = errorCount && status !== "running" ? "error" : activityStatus(status);
  const names = [...new Set(step.tools.map(toolDisplayName))].join(", ");
  const actionCount = steps ? steps.length : step.count;
  const countLabel = `${actionCount} ${actionCount === 1 ? "action" : "actions"}`;
  const title = [countLabel, names].filter(Boolean).join(" · ");
  const surfacedUiTools = useMemo(() => {
    if (!tools?.length) return [];
    return tools.filter((item): item is ToolStep =>
      toolStepHasUiFrames(item, props.mcpAppServers, props.adiTools),
    );
  }, [tools, props.mcpAppServers, props.adiTools]);

  return (
    <>
      <ChatToolCall
        title={title}
        kind="actions"
        status={groupStatus}
        group={{ errorCount }}
        statusLabels={{ cancelled: "No result returned" }}
        open={open}
        onOpenChange={setOpen}
        className="border-border border-l-2 pl-3"
      >
        <div className="space-y-1 px-3 py-2">
          {/* Keyed by a call's place in the turn, so a refresh updates the rows already drawn. */}
          {steps?.map((item, index) => (
            <Activity key={from + index} {...props} step={item} />
          ))}
          {error ? (
            <p className="text-muted-foreground text-xs" role="alert">
              {error}{" "}
              <button
                type="button"
                onClick={() => setAttempt((value) => value + 1)}
                className="text-foreground focus-visible:ring-ring/50 rounded-sm underline underline-offset-2 outline-none focus-visible:ring-2"
              >
                Retry
              </button>
            </p>
          ) : !steps ? (
            <p className="text-muted-foreground text-xs" role="status">
              Loading activity…
            </p>
          ) : (
            !steps.length && (
              <p className="text-muted-foreground text-xs">No activity details available.</p>
            )
          )}
        </div>
      </ChatToolCall>
      {/* Surface interactive MCP App / Tool Snippet outputs even while the step list is folded. */}
      {!open && surfacedUiTools.length > 0 && (
        <div className="space-y-2">
          {surfacedUiTools.map((toolStep, index) => (
            <ToolStepFrames
              key={`${from}:ui:${toolStep.name}:${index}`}
              step={toolStep}
              conversation={props.conversation}
              mcpAppServers={props.mcpAppServers}
              adiTools={props.adiTools}
              onSendMessage={props.onSendMessage}
              onUpdateModelContext={props.onUpdateModelContext}
            />
          ))}
        </div>
      )}
    </>
  );
}

export function Activity({ step, ...props }: ActivityProps & { step: AgentStep }) {
  switch (step.kind) {
    case "tool":
      return <ToolActivity {...props} step={step} />;
    case "thinking":
      return (
        <ChatToolCall title="Thinking">
          <ChatToolOutput label="Thinking">{step.text}</ChatToolOutput>
        </ChatToolCall>
      );
    case "event":
      return (
        <EventRow
          step={step}
          conversation={props.conversation}
          onOpenConversation={props.onOpenConversation}
          inline
        />
      );
    case "calls":
      return <FoldedActivity {...props} step={step} />;
    default:
      return null;
  }
}
