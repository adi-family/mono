import { useMemo } from "react";
import { ChatToolCall, ChatToolCode, ChatToolOutput } from "@design-system/ui";

import {
  activityStatus,
  toolArguments,
  toolCode,
  toolSummary,
} from "../../lib/app-chat-transcript";
import { matchMcpToolStep } from "../../lib/mcp-apps";
import { extractSnippetsFromOutput, matchAdiToolInvocation } from "../../lib/ui-snippets";
import { InlineSnippetFrame, McpAppFrame, ToolSnippetFrame } from "../McpAppFrame";
import type { ActivityProps, ToolStep } from "./types";

export function ToolArguments({ name: tool, input }: { name: string; input: string }) {
  const all = toolArguments(input);
  // A tool that runs a program shows it as highlighted code; what remains are its options.
  const program = toolCode(tool);
  const code = program ? all.find((arg) => arg.name === program.argument) : undefined;
  const args = code ? all.filter((arg) => arg !== code) : all;
  if (!all.length) return null;
  return (
    <>
      {program && code && <ChatToolCode language={program.language}>{code.value}</ChatToolCode>}
      {args.length > 0 && (
        <dl className={`space-y-2 px-3 py-2 text-xs${code ? " border-t" : ""}`}>
          {args.map(({ name, value }) => {
            const lengthy = value.length > 400 || value.split("\n").length > 12;
            return (
              <div key={name}>
                <dt className="text-muted-foreground mb-0.5">{name}</dt>
                <dd
                  tabIndex={lengthy ? 0 : undefined}
                  role={lengthy ? "region" : undefined}
                  aria-label={lengthy ? `${name} argument` : undefined}
                  className="focus-visible:ring-ring/50 m-0 max-h-64 overflow-auto overscroll-x-contain rounded-sm font-mono whitespace-pre-wrap outline-none focus-visible:ring-2 focus-visible:ring-inset wrap-anywhere"
                >
                  {value}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
    </>
  );
}

/** Return true if a tool step produces any MCP App, `adi-tools` `ui.html`, or inline snippet frame. */
export function toolStepHasUiFrames(
  step: ToolStep,
  mcpAppServers: ActivityProps["mcpAppServers"],
  adiTools: ActivityProps["adiTools"],
): boolean {
  if (matchMcpToolStep(step.name, mcpAppServers)) return true;
  if (matchAdiToolInvocation(step.name, step.input, adiTools)) return true;
  return extractSnippetsFromOutput(step.output).length > 0;
}

/**
 * Render only the interactive MCP App / `adi-tools` `ui.html` / inline snippet frames belonging to
 * `step`, without the surrounding collapsible tool-call row (used both inside `ToolActivity` and
 * surfaced below collapsed `FoldedActivity` groups).
 */
export function ToolStepFrames({
  step,
  conversation,
  mcpAppServers,
  adiTools,
  onSendMessage,
  onUpdateModelContext,
}: Pick<
  ActivityProps,
  "conversation" | "mcpAppServers" | "adiTools" | "onSendMessage" | "onUpdateModelContext"
> & { step: ToolStep }) {
  const summary = toolSummary(step.name, step.input);
  const mcpApp = matchMcpToolStep(step.name, mcpAppServers);
  const emittedSnippets = useMemo(() => extractSnippetsFromOutput(step.output), [step.output]);
  const matchedAdiTool = useMemo(
    () => (mcpApp ? null : matchAdiToolInvocation(step.name, step.input, adiTools)),
    [mcpApp, step.name, step.input, adiTools],
  );
  const alreadyRenderedToolTemplate =
    matchedAdiTool !== null &&
    emittedSnippets.some(
      (snippet) => snippet.kind === "tool-template" && snippet.toolId === matchedAdiTool.id,
    );

  if (!mcpApp && !matchedAdiTool && emittedSnippets.length === 0) return null;

  return (
    <>
      {mcpApp && (
        <McpAppFrame
          serverId={mcpApp.serverId}
          resourceUri={mcpApp.resourceUri}
          toolName={mcpApp.tool.name}
          toolTitle={mcpApp.tool.title}
          toolInput={step.input}
          toolOutput={step.output}
          toolStatus={step.status}
          agent={conversation.agent}
          source={conversation.source}
          onSendMessage={onSendMessage}
          onUpdateModelContext={onUpdateModelContext}
        />
      )}
      {matchedAdiTool && !alreadyRenderedToolTemplate && (
        <ToolSnippetFrame
          toolId={matchedAdiTool.id}
          toolName={matchedAdiTool.name}
          toolInput={step.input}
          toolOutput={step.output}
          toolStatus={step.status}
          source={conversation.source}
          onSendMessage={onSendMessage}
          onUpdateModelContext={onUpdateModelContext}
        />
      )}
      {emittedSnippets.map((snippet, index) =>
        snippet.kind === "tool-template" ? (
          <ToolSnippetFrame
            key={`tpl:${snippet.toolId}:${index}`}
            toolId={snippet.toolId}
            toolName={snippet.title}
            toolInput={step.input}
            toolOutput={step.output}
            toolStatus={step.status}
            overrideData={snippet.data}
            source={conversation.source}
            onSendMessage={onSendMessage}
            onUpdateModelContext={onUpdateModelContext}
          />
        ) : (
          <InlineSnippetFrame
            key={`inline:${snippet.title ?? index}:${index}`}
            title={snippet.title}
            badge={summary.title}
            html={snippet.html}
            data={snippet.data}
            toolInput={step.input}
            toolName={step.name}
            onSendMessage={onSendMessage}
            onUpdateModelContext={onUpdateModelContext}
          />
        ),
      )}
    </>
  );
}

/**
 * A call is drawn as the call it was, whatever it ran. An agent it launched is not folded into it:
 * the platform records that as its own `agent.started` event step, drawn as a row right after.
 */
export function ToolActivity({
  step,
  conversation,
  mcpAppServers,
  adiTools,
  onSendMessage,
  onUpdateModelContext,
}: ActivityProps & { step: ToolStep }) {
  const details = (
    <>
      <ToolArguments name={step.name} input={step.input} />
      {step.output && <ChatToolOutput>{step.output}</ChatToolOutput>}
      {!step.output && step.status === "running" && (
        <p className="text-muted-foreground px-3 py-2 text-xs">Waiting for output…</p>
      )}
    </>
  );
  const summary = toolSummary(step.name, step.input);

  return (
    <>
      <ChatToolCall
        {...summary}
        status={activityStatus(step.status)}
        statusLabels={{ cancelled: "No result returned" }}
      >
        {details}
      </ChatToolCall>
      <ToolStepFrames
        step={step}
        conversation={conversation}
        mcpAppServers={mcpAppServers}
        adiTools={adiTools}
        onSendMessage={onSendMessage}
        onUpdateModelContext={onUpdateModelContext}
      />
    </>
  );
}
