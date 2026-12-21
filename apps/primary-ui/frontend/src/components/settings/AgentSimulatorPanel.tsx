import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  LoaderCircle,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Wrench,
  X,
} from "lucide-react";

import { Badge, Button, Card, Input, Select, Switch, Textarea, cn } from "@design-system/ui";

import {
  buildToolCallInput,
  deriveSimStopReason,
  simulateAgent,
  simulatePrompt,
  simulateReply,
  simulateTurn,
  type AgentSimBlock,
  type AgentSimField,
  type AgentSimResult,
  type AgentSimState,
  type AgentSimTool,
  type AgentToken,
} from "../../lib/agent-tools";

const DEFAULT_OPENING_MESSAGE = "Simulated run — read the prompt and take the model's seat.";

const TOKEN_SHADES = [
  "bg-sky-500/15 text-foreground",
  "bg-amber-500/15 text-foreground",
  "bg-emerald-500/15 text-foreground",
  "bg-violet-500/15 text-foreground",
  "bg-rose-500/15 text-foreground",
] as const;

export interface AgentSimulatorPanelProps {
  agentName: string;
  source?: string;
  initialMessage?: string;
  autoStart?: boolean;
  onClose: () => void;
}

function stopReasonBadge(stopReason?: string) {
  if (stopReason === "tool_use") {
    return <Badge variant="warning">stop: tool_use</Badge>;
  }
  if (stopReason === "end_turn") {
    return <Badge variant="success">stop: end_turn</Badge>;
  }
  return <Badge variant="muted">awaiting turn</Badge>;
}

function TokenizedPromptView({
  tokens,
  showBoundaries,
}: {
  tokens: AgentToken[];
  showBoundaries: boolean;
}) {
  if (!showBoundaries) {
    const fullText = tokens.map((t) => t.text).join("");
    return (
      <pre
        data-slot="sim-prompt-text"
        className="bg-muted/30 max-h-[30rem] overflow-auto rounded-lg border p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap"
      >
        {fullText || "(empty prompt)"}
      </pre>
    );
  }

  return (
    <div
      data-slot="sim-prompt-tokens"
      className="bg-muted/30 max-h-[30rem] overflow-auto rounded-lg border p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap"
    >
      {tokens.length === 0 ? (
        <span className="text-muted-foreground">(no tokens)</span>
      ) : (
        tokens.map((tok, index) => (
          <span
            key={`${tok.id}-${index}`}
            title={`token #${tok.id}${tok.special ? " (special)" : ""}`}
            className={cn(
              "rounded-[2px] px-[1px] ring-1 ring-inset ring-black/5 dark:ring-white/10",
              tok.special
                ? "bg-primary/20 text-primary font-semibold"
                : TOKEN_SHADES[index % TOKEN_SHADES.length],
            )}
          >
            {tok.text}
          </span>
        ))
      )}
    </div>
  );
}

function ToolParamInput({
  field,
  value,
  disabled,
  onChange,
}: {
  field: AgentSimField;
  value: string | boolean | undefined;
  disabled: boolean;
  onChange: (next: string | boolean) => void;
}) {
  const strValue = typeof value === "string" ? value : "";
  const boolValue = value === true;
  const fieldId = `sim-param-${field.name}`;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={fieldId} className="font-mono text-xs font-medium">
          {field.name}
          {field.required && <span className="text-destructive ml-0.5">*</span>}
        </label>
        <span className="text-muted-foreground font-mono text-[10px]">{field.kind}</span>
      </div>
      {field.kind === "flag" ? (
        <div className="flex items-center gap-2 pt-0.5">
          <Switch
            id={fieldId}
            checked={boolValue}
            disabled={disabled}
            aria-label={field.name}
            onCheckedChange={(checked) => onChange(checked)}
          />
          <span className="text-muted-foreground text-xs">{boolValue ? "true" : "false"}</span>
        </div>
      ) : field.kind === "number" ? (
        <Input
          id={fieldId}
          type="text"
          inputMode="numeric"
          mono
          size="sm"
          disabled={disabled}
          placeholder={field.required ? "required number" : "optional number"}
          value={strValue}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : field.kind === "text" || field.kind === "list" ? (
        <Textarea
          id={fieldId}
          mono
          rows={field.kind === "list" ? 3 : 4}
          disabled={disabled}
          placeholder={
            field.kind === "list"
              ? "One item per line"
              : field.required
                ? "Required value"
                : "Optional value"
          }
          value={strValue}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <Input
          id={fieldId}
          type="text"
          mono
          size="sm"
          disabled={disabled}
          placeholder={field.required ? "required" : "optional"}
          value={strValue}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {field.hint && <p className="text-muted-foreground text-[11px] leading-snug">{field.hint}</p>}
    </div>
  );
}

export function AgentSimulatorPanel({
  agentName,
  source,
  initialMessage = DEFAULT_OPENING_MESSAGE,
  autoStart = false,
  onClose,
}: AgentSimulatorPanelProps) {
  const [openingMessage, setOpeningMessage] = useState(initialMessage);
  const [simState, setSimState] = useState<AgentSimState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [showBoundaries, setShowBoundaries] = useState(false);
  const [activeSectionIndex, setActiveSectionIndex] = useState<number | null>(null);
  const [composerTab, setComposerTab] = useState<"text" | "call">("text");

  const [blocks, setBlocks] = useState<AgentSimBlock[]>([]);
  const [proseDraft, setProseDraft] = useState("");
  const [selectedToolName, setSelectedToolName] = useState("");
  const [toolValues, setToolValues] = useState<Record<string, string | boolean>>({});
  const [replyDraft, setReplyDraft] = useState("");
  const [lastResults, setLastResults] = useState<AgentSimResult[]>([]);

  const startRun = async (messageText: string) => {
    const trimmed = messageText.trim();
    if (!trimmed) {
      setError("Enter an opening message to start a simulated run.");
      return;
    }
    setBusy(true);
    setError(null);
    setBlocks([]);
    setLastResults([]);
    setActiveSectionIndex(null);
    try {
      const next = await simulateAgent(agentName, trimmed, source);
      setSimState(next);
      setSelectedToolName(next.tools[0]?.name ?? "");
      setToolValues({});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to start simulation.");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    setSimState(null);
    setBlocks([]);
    setLastResults([]);
    setError(null);
    setActiveSectionIndex(null);
    setOpeningMessage(initialMessage);
    if (autoStart) {
      void startRun(initialMessage);
    }
  }, [agentName, source]);

  const activeTool: AgentSimTool | undefined = useMemo(() => {
    if (!simState) return undefined;
    return simState.tools.find((t) => t.name === selectedToolName) ?? simState.tools[0];
  }, [simState, selectedToolName]);

  const visibleTokens = useMemo(() => {
    if (!simState) return [];
    if (activeSectionIndex === null) return simState.tokens;
    const section = simState.sections[activeSectionIndex];
    if (!section) return simState.tokens;
    return simState.tokens.slice(section.from, section.to);
  }, [simState, activeSectionIndex]);

  const predictedStop = useMemo(() => deriveSimStopReason(blocks), [blocks]);

  const handleReload = async () => {
    if (!simState || busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await simulatePrompt(agentName, simState.run_id, source);
      setSimState(next);
      setActiveSectionIndex(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to reload simulated prompt.");
    } finally {
      setBusy(false);
    }
  };

  const handleStageText = () => {
    if (!proseDraft.trim() || busy) return;
    setBlocks((prev) => [...prev, { kind: "text", text: proseDraft }]);
    setProseDraft("");
  };

  const handleStageCall = () => {
    if (!activeTool || busy) return;
    const input = buildToolCallInput(activeTool, toolValues);
    setBlocks((prev) => [...prev, { kind: "call", name: activeTool.name, input }]);
    setToolValues({});
  };

  const handleExecuteTurn = async () => {
    if (!simState || blocks.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const turn = await simulateTurn(agentName, simState.run_id, blocks, source);
      setBlocks([]);
      setLastResults(turn.results ?? []);
      setSimState(turn.state);
      setActiveSectionIndex(null);
      if (
        turn.state.tools.length > 0 &&
        !turn.state.tools.some((t) => t.name === selectedToolName)
      ) {
        setSelectedToolName(turn.state.tools[0].name);
      }
      setToolValues({});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to execute simulated turn.");
    } finally {
      setBusy(false);
    }
  };

  const handleSendReply = async () => {
    if (!simState || !replyDraft.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await simulateReply(agentName, simState.run_id, replyDraft.trim(), source);
      setReplyDraft("");
      setSimState(next);
      setActiveSectionIndex(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to send simulated reply.");
    } finally {
      setBusy(false);
    }
  };

  const yielded = simState?.stop_reason === "end_turn" || (simState !== null && !simState.running);

  return (
    <Card data-slot="agent-simulator-panel" className="border-primary/30 gap-4 p-4 sm:p-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">
            Simulator · <span className="font-mono">{agentName}</span>
          </h3>
          {simState && (
            <>
              <Badge variant="outline" className="font-mono text-[11px]">
                {simState.run_id}
              </Badge>
              {stopReasonBadge(simState.stop_reason)}
            </>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {simState && (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                disabledReason="Simulation request in progress"
                onClick={() => void handleReload()}
              >
                <RefreshCw className={cn("size-3.5", busy && "animate-spin")} aria-hidden="true" />
                Reload prompt
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                disabledReason="Simulation request in progress"
                onClick={() => {
                  setSimState(null);
                  setBlocks([]);
                  setLastResults([]);
                  setError(null);
                }}
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
                New run
              </Button>
            </>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            <X className="size-3.5" aria-hidden="true" />
            Close
          </Button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/5 text-destructive flex items-start justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
        >
          <span className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setError(null)}
            className="opacity-70 hover:opacity-100"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Pre-start opening message form */}
      {!simState ? (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void startRun(openingMessage);
          }}
        >
          <div className="space-y-1.5">
            <label htmlFor="sim-opening-message" className="text-xs font-medium">
              Opening user message
            </label>
            <p className="text-muted-foreground text-xs">
              Materializes this agent’s real environment, tools, and system prompt, placing you in
              the model’s seat. Tool calls you stage will execute for real.
            </p>
            <Textarea
              id="sim-opening-message"
              rows={3}
              disabled={busy}
              placeholder="Enter what the agent is being asked to do…"
              value={openingMessage}
              onChange={(e) => setOpeningMessage(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={busy || !openingMessage.trim()}
              disabledReason={busy ? "Materializing run…" : "Enter an opening message first"}
            >
              {busy ? (
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Play className="size-3.5" aria-hidden="true" />
              )}
              {busy ? "Materializing run…" : "Start simulation"}
            </Button>
          </div>
        </form>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(320px,24rem)]">
          {/* Left: Tokenized prompt & tool execution results */}
          <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold">What the model sees</span>
                <Badge variant="secondary" className="font-mono text-[11px]">
                  {visibleTokens.length.toLocaleString()} tok
                  {activeSectionIndex !== null
                    ? ` / ${simState.tokens.length.toLocaleString()}`
                    : ""}
                </Badge>
                {simState.encoding && (
                  <span className="text-muted-foreground font-mono text-[11px]">
                    {simState.encoding}
                  </span>
                )}
              </div>
              <Button
                type="button"
                size="sm"
                variant={showBoundaries ? "secondary" : "outline"}
                onClick={() => setShowBoundaries((prev) => !prev)}
              >
                <Eye className="size-3.5" aria-hidden="true" />
                {showBoundaries ? "Showing token boundaries" : "Highlight tokens"}
              </Button>
            </div>

            {simState.sections.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  onClick={() => setActiveSectionIndex(null)}
                  className={cn(
                    "rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
                    activeSectionIndex === null
                      ? "bg-secondary text-secondary-foreground border-border"
                      : "text-muted-foreground hover:text-foreground border-transparent",
                  )}
                >
                  All ({simState.tokens.length})
                </button>
                {simState.sections.map((section, idx) => (
                  <button
                    key={`${section.label}-${idx}`}
                    type="button"
                    onClick={() => setActiveSectionIndex(idx)}
                    className={cn(
                      "rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
                      activeSectionIndex === idx
                        ? "bg-secondary text-secondary-foreground border-border"
                        : "text-muted-foreground hover:text-foreground border-transparent",
                    )}
                  >
                    {section.label} ({Math.max(0, section.to - section.from)})
                  </button>
                ))}
              </div>
            )}

            <TokenizedPromptView tokens={visibleTokens} showBoundaries={showBoundaries} />

            {lastResults.length > 0 && (
              <div className="space-y-2 rounded-lg border p-3">
                <p className="text-xs font-semibold">Last turn tool results</p>
                <div className="space-y-2">
                  {lastResults.map((res, idx) => (
                    <div
                      key={`${res.name}-${idx}`}
                      className="bg-muted/30 space-y-1 rounded-md border p-2.5"
                    >
                      <div className="flex items-center gap-2">
                        {res.ok ? (
                          <CheckCircle2 className="text-success size-3.5" aria-hidden="true" />
                        ) : (
                          <AlertCircle className="text-destructive size-3.5" aria-hidden="true" />
                        )}
                        <span className="font-mono text-xs font-medium">{res.name}</span>
                        <Badge variant={res.ok ? "success" : "destructive"}>
                          {res.ok ? "ok" : "error"}
                        </Badge>
                      </div>
                      <pre className="text-muted-foreground max-h-40 overflow-auto font-mono text-[11px] whitespace-pre-wrap">
                        {res.output || "(no output)"}
                      </pre>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Right: Stage turn blocks & reply */}
          <div className="min-w-0 space-y-3">
            {/* Staged blocks */}
            <div className="space-y-2.5 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">This turn</span>
                <Badge variant="muted">
                  {blocks.length === 1 ? "1 block" : `${blocks.length} blocks`}
                </Badge>
              </div>

              {blocks.length === 0 ? (
                <p className="text-muted-foreground text-xs">
                  Stage assistant prose and/or tool calls below, then execute the turn.
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {blocks.map((block, index) => (
                    <li
                      key={index}
                      className="bg-muted/30 flex items-start justify-between gap-2 rounded-md border px-2.5 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        {block.kind === "text" ? (
                          <div className="space-y-0.5">
                            <span className="text-muted-foreground text-[10px] font-medium uppercase">
                              Text
                            </span>
                            <p className="break-words whitespace-pre-wrap">{block.text}</p>
                          </div>
                        ) : (
                          <div className="space-y-0.5">
                            <span className="font-mono font-medium">{block.name}</span>
                            <pre className="text-muted-foreground overflow-x-auto font-mono text-[11px]">
                              {JSON.stringify(block.input, null, 2)}
                            </pre>
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        aria-label="Remove block"
                        disabled={busy}
                        onClick={() => setBlocks((prev) => prev.filter((_, i) => i !== index))}
                        className="text-muted-foreground hover:text-foreground shrink-0 p-0.5"
                      >
                        <X className="size-3.5" aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              {/* Composer tab switcher */}
              <div
                role="tablist"
                aria-label="Stage block type"
                className="bg-muted/40 inline-grid w-full grid-cols-2 gap-1 rounded-md border p-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={composerTab === "text"}
                  onClick={() => setComposerTab("text")}
                  className={cn(
                    "flex items-center justify-center gap-1.5 rounded-sm px-2 py-1 text-xs font-medium transition-colors",
                    composerTab === "text"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <MessageSquare className="size-3.5" aria-hidden="true" />
                  Say something
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={composerTab === "call"}
                  onClick={() => setComposerTab("call")}
                  className={cn(
                    "flex items-center justify-center gap-1.5 rounded-sm px-2 py-1 text-xs font-medium transition-colors",
                    composerTab === "call"
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Wrench className="size-3.5" aria-hidden="true" />
                  Call a tool ({simState.tools.length})
                </button>
              </div>

              {composerTab === "text" ? (
                <div className="space-y-2">
                  <Textarea
                    rows={3}
                    disabled={busy}
                    aria-label="Assistant text block"
                    placeholder="Write what the model says…"
                    value={proseDraft}
                    onChange={(e) => setProseDraft(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || !proseDraft.trim()}
                    disabledReason={busy ? "Request in flight" : "Enter text to stage"}
                    onClick={handleStageText}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    Stage text
                  </Button>
                </div>
              ) : simState.tools.length === 0 ? (
                <p className="text-muted-foreground text-xs">
                  This agent has no declared tools in this simulated run.
                </p>
              ) : (
                <div className="space-y-2.5">
                  <Select
                    aria-label="Select tool"
                    size="sm"
                    disabled={busy}
                    options={simState.tools.map((t) => ({ value: t.name, label: t.name }))}
                    value={activeTool?.name ?? ""}
                    onValueChange={(nextName) => {
                      setSelectedToolName(nextName);
                      setToolValues({});
                    }}
                  />
                  {activeTool && (
                    <>
                      {activeTool.description && (
                        <p className="text-muted-foreground text-xs leading-snug">
                          {activeTool.description}
                        </p>
                      )}
                      {activeTool.fields.length === 0 ? (
                        <p className="text-muted-foreground text-xs">No parameters.</p>
                      ) : (
                        <div className="space-y-2.5">
                          {activeTool.fields.map((field) => (
                            <ToolParamInput
                              key={field.name}
                              field={field}
                              value={toolValues[field.name]}
                              disabled={busy}
                              onChange={(val) =>
                                setToolValues((prev) => ({ ...prev, [field.name]: val }))
                              }
                            />
                          ))}
                        </div>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        disabledReason="Request in flight"
                        onClick={handleStageCall}
                      >
                        <Plus className="size-3.5" aria-hidden="true" />
                        Stage {activeTool.name} call
                      </Button>
                    </>
                  )}
                </div>
              )}

              <div className="border-t pt-2.5">
                <Button
                  type="button"
                  size="sm"
                  className="w-full"
                  disabled={busy || blocks.length === 0}
                  disabledReason={
                    busy ? "Executing turn…" : "Stage at least one text block or tool call first"
                  }
                  onClick={() => void handleExecuteTurn()}
                >
                  {busy ? (
                    <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Play className="size-3.5" aria-hidden="true" />
                  )}
                  {predictedStop ? `Execute turn (${predictedStop})` : "Execute turn"}
                </Button>
              </div>
            </div>

            {/* Simulated user reply */}
            <div className="space-y-2 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">Simulated user reply</span>
                {yielded && <Badge variant="success">Yielded to user</Badge>}
              </div>
              <Textarea
                rows={2}
                disabled={busy}
                aria-label="Simulated user reply"
                placeholder={
                  yielded
                    ? "Reply as the user to continue this simulated run…"
                    : "Send a follow-up user message…"
                }
                value={replyDraft}
                onChange={(e) => setReplyDraft(e.target.value)}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || !replyDraft.trim()}
                disabledReason={busy ? "Sending reply…" : "Enter a user reply first"}
                onClick={() => void handleSendReply()}
              >
                <Send className="size-3.5" aria-hidden="true" />
                Send reply
              </Button>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}
