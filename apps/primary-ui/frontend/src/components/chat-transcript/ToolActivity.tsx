import { ChatToolCall, ChatToolCode, ChatToolOutput } from "@design-system/ui";

import {
  activityStatus,
  toolArguments,
  toolCode,
  toolSummary,
} from "../../lib/app-chat-transcript";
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

/**
 * A call is drawn as the call it was, whatever it ran. An agent it launched is not folded into it:
 * the platform records that as its own `agent.started` event step, drawn as a row right after.
 */
export function ToolActivity({ step }: ActivityProps & { step: ToolStep }) {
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
    <ChatToolCall
      {...summary}
      status={activityStatus(step.status)}
      statusLabels={{ cancelled: "No result returned" }}
    >
      {details}
    </ChatToolCall>
  );
}
