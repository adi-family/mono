import { useEffect, useRef, useState } from "react";
import { RotateCcw, Send, Square, Terminal, X } from "lucide-react";

import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input } from "@design-system/ui";

import { TERMINAL_QUICK_KEYS, type WorkspaceTerm } from "../../../lib/projects";

export function WorkspaceTerminalCard({
  workspaceName,
  snapshot,
  sending,
  onSend,
  onKill,
  onRestart,
  onClose,
}: {
  workspaceName: string;
  snapshot: WorkspaceTerm | null;
  sending: boolean;
  onSend: (text: string, key: string) => void;
  onKill: () => void;
  onRestart: () => void;
  onClose: () => void;
}) {
  const [termInput, setTermInput] = useState("");
  const termPreRef = useRef<HTMLPreElement>(null);

  // Keep terminal scrolled to bottom when new output arrives
  useEffect(() => {
    const pre = termPreRef.current;
    if (!pre) return;
    pre.scrollTop = pre.scrollHeight;
  }, [snapshot?.output]);

  return (
    <Card data-slot="workspace-terminal" className="gap-3 py-4 shadow-none">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
        <div className="flex flex-wrap items-center gap-2">
          <Terminal className="text-muted-foreground size-4" aria-hidden="true" />
          <CardTitle className="text-base">Terminal — {workspaceName}</CardTitle>
          <Badge variant={snapshot === null ? "warning" : snapshot.running ? "success" : "muted"}>
            {snapshot === null ? "Connecting…" : snapshot.running ? "Running" : "Ended"}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {snapshot?.running ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              onClick={onKill}
            >
              <Square className="size-3" aria-hidden="true" />
              Kill session
            </Button>
          ) : snapshot && !snapshot.running ? (
            <Button type="button" size="sm" variant="outline" onClick={onRestart}>
              <RotateCcw className="size-3.5" aria-hidden="true" />
              Restart
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>
            <X className="size-3.5" aria-hidden="true" />
            Close
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 px-4">
        {snapshot === null ? (
          <p className="text-muted-foreground py-6 text-center text-sm">
            Connecting to PTY session…
          </p>
        ) : !snapshot.running ? (
          <p className="text-muted-foreground rounded-lg border border-dashed py-6 text-center text-sm">
            The PTY session has ended — click Restart to start a new shell.
          </p>
        ) : (
          <>
            <pre
              ref={termPreRef}
              data-slot="workspace-terminal-output"
              className="bg-zinc-950 text-zinc-100 max-h-96 min-h-48 overflow-auto rounded-lg border p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-all"
            >
              {snapshot.output || " "}
            </pre>
            <form
              className="flex flex-wrap items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const text = termInput;
                setTermInput("");
                onSend(text, "Enter");
              }}
            >
              <Input
                mono
                aria-label="Terminal input"
                placeholder="Type a command and press Enter…"
                className="min-w-48 flex-1"
                value={termInput}
                onChange={(e) => setTermInput(e.target.value)}
              />
              <Button
                type="submit"
                size="sm"
                disabled={sending}
                disabledReason="Sending input to terminal…"
              >
                <Send className="size-3.5" aria-hidden="true" />
                Send
              </Button>
              {TERMINAL_QUICK_KEYS.map((item) => (
                <Button
                  key={item.key}
                  type="button"
                  size="sm"
                  variant="outline"
                  className="font-mono"
                  title={item.title}
                  disabled={sending}
                  disabledReason="Sending key to terminal…"
                  onClick={() => onSend("", item.key)}
                >
                  {item.label}
                </Button>
              ))}
            </form>
          </>
        )}
      </CardContent>
    </Card>
  );
}
