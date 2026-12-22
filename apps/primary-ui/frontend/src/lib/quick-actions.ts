import type { DetectedMigrationSource } from "./onboarding";

export type QuickActionKind = "chat" | "route";
export type QuickActionIcon =
  "migrate" | "import-project" | "create-project" | "create-app" | "marketplace";

export interface QuickAction {
  id: string;
  kind: QuickActionKind;
  title: string;
  description: string;
  icon: QuickActionIcon;
  softwareIconSlug?: "claude-code" | "codex";
  /** Prompt pasted into the `adi-agent` composer when `kind === "chat"`. */
  prompt?: string;
  /** Route path opened directly when `kind === "route"`. */
  to?: string;
}

export const PRIMARY_AGENT_NAME = "adi-agent";

function migrationSubtitle(source: DetectedMigrationSource): string {
  const parts: string[] = [];
  if (source.session_count > 0) {
    parts.push(`${source.session_count} ${source.session_count === 1 ? "session" : "sessions"}`);
  }
  if ((source.config_items ?? 0) > 0) {
    const count = source.config_items ?? 0;
    parts.push(`${count} ${count === 1 ? "config item" : "config items"}`);
  }
  const detail = parts.length > 0 ? ` (${parts.join(", ")} found)` : "";
  return `Import your existing projects, skills, and context from ${source.label}${detail}`;
}

function migrationActionFor(source: DetectedMigrationSource): QuickAction | null {
  if (source.tool === "claude-code") {
    return {
      id: "migrate-claude-code",
      kind: "chat",
      title: "Migrate from Claude Code",
      description: migrationSubtitle(source),
      icon: "migrate",
      softwareIconSlug: "claude-code",
      prompt:
        "Help me migrate my setup from Claude Code into ADI. Inspect my existing Claude Code projects, CLAUDE.md files, skills, MCP servers, and recent sessions on this computer, then recommend what to import first.",
    };
  }
  if (source.tool === "codex") {
    return {
      id: "migrate-codex",
      kind: "chat",
      title: "Migrate from Codex",
      description: migrationSubtitle(source),
      icon: "migrate",
      softwareIconSlug: "codex",
      prompt:
        "Help me migrate my setup from Codex into ADI. Inspect my existing Codex projects, AGENTS.md files, skills, config, and recent sessions on this computer, then recommend what to import first.",
    };
  }
  return null;
}

/**
 * Build the ordered list of post-onboarding quick actions for the primary `adi-agent`.
 *
 * Migration actions for Claude Code / Codex are ONLY included when the backend detected real
 * prior sessions or user-authored config on this machine (never when a CLI was freshly installed
 * during `/setup`).
 */
export function buildPostOnboardingQuickActions(
  migrationSources?: readonly DetectedMigrationSource[] | null,
): QuickAction[] {
  const actions: QuickAction[] = [];
  const seen = new Set<string>();

  for (const source of migrationSources ?? []) {
    const action = migrationActionFor(source);
    if (action && !seen.has(action.id)) {
      seen.add(action.id);
      actions.push(action);
    }
  }

  actions.push(
    {
      id: "import-project",
      kind: "chat",
      title: "Import a project",
      description: "Connect an existing repository or folder from your computer",
      icon: "import-project",
      prompt:
        "Help me import an existing project from this computer into ADI. Ask me for the folder path or scan my common workspace directories, register the project, and suggest useful agents or Hive services for it.",
    },
    {
      id: "create-project",
      kind: "chat",
      title: "Create a project",
      description: "Start a new codebase and register it in ADI",
      icon: "create-project",
      prompt:
        "Help me create a new project in ADI. Ask me what I want to build, choose where to create the folder, initialize the project, and register it so agents can work in it.",
    },
    {
      id: "create-app",
      kind: "chat",
      title: "Create an app",
      description: "Build a local ADI app or dashboard powered by Hive",
      icon: "create-app",
      prompt:
        "Help me create a new ADI app. Ask me what the app should do, scaffold it with Hive and a .adi domain, and show me how to open it from Home.",
    },
    {
      id: "browse-marketplace",
      kind: "route",
      title: "Browse Marketplace",
      description: "Install ready-made apps, agents, and packs",
      icon: "marketplace",
      to: "/marketplace",
    },
  );

  return actions;
}

/** Build the `/chats` URL that opens `adi-agent` with `prompt` pre-filled in the composer. */
export function primaryAgentDraftHref(prompt: string, source?: string): string {
  const params = new URLSearchParams();
  params.set("agent", PRIMARY_AGENT_NAME);
  if (source) params.set("node", source);
  params.set("draft", prompt);
  return `/chats?${params.toString()}`;
}

/** Focus the active chat composer input and move the caret to the end so the user can edit or send. */
export function focusChatComposerInput(): void {
  const input = document.querySelector<HTMLElement>('[data-slot="chat-composer-input"]');
  if (!input) return;
  input.focus();
  if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
    const len = input.value.length;
    input.setSelectionRange(len, len);
  } else if (input.isContentEditable) {
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(input);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }
}
