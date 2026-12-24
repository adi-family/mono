/**
 * Stateful in-memory ADI platform fixture backend for comprehensive UX E2E testing.
 *
 * Supports switching machine personas cleanly between journeys:
 *   - freshWithClis     : brand-new install, no adi-agent, Claude + Codex + Antigravity CLIs detected
 *   - freshWithBackends : no adi-agent, user already configured LLM backends
 *   - freshApiOnly      : no adi-agent, no local CLIs detected (API key path)
 *   - configuredMachine : full working machine with adi-agent, chats, tasks, knowledge, files, apps
 */

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

const NOW = Math.floor(Date.now() / 1000);

export function buildFormSpec() {
  return {
    backends: [
      { id: "pty:claude", label: "pty · Claude CLI", executor: "pty", model_placeholder: "opus / sonnet / haiku", model_suggestions: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"] },
      { id: "pty:codex", label: "pty · Codex CLI", executor: "pty", model_placeholder: "gpt-5.3-codex", model_suggestions: ["gpt-5.3-codex", "gpt-5.4"] },
      { id: "pty:antigravity", label: "pty · Antigravity CLI", executor: "pty", model_placeholder: "gemini-2.5-pro", model_suggestions: ["gemini-2.5-pro", "gemini-2.5-flash"] },
      { id: "process:claude", label: "process · Claude CLI", executor: "process", model_placeholder: "sonnet / opus", model_suggestions: ["claude-sonnet-4-6", "claude-opus-4-6"] },
      { id: "process:codex", label: "process · Codex CLI", executor: "process", model_placeholder: "gpt-5.3-codex", model_suggestions: ["gpt-5.3-codex", "gpt-5.4"] },
      { id: "process:antigravity", label: "process · Antigravity CLI", executor: "process", model_placeholder: "gemini-2.5-pro", model_suggestions: ["gemini-2.5-pro", "gemini-2.5-flash"] },
      { id: "harness:claude-sdk", label: "harness · Claude SDK", executor: "harness", model_placeholder: "opus / sonnet / haiku", model_suggestions: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"] },
      { id: "harness:adi", label: "harness · ADI loop", executor: "harness", model_placeholder: "kimi-k2.6 / glm-5.2 / gpt-5", model_suggestions: ["kimi-k2.6", "glm-5.2", "claude-sonnet-4-6", "gpt-5", "gemini-2.5-pro"] },
    ],
    presets: [
      {
        id: "claude-sdk",
        label: "Claude Code SDK",
        blurb: "Runs Claude Code headless on the login you already have (Pro / Max), or on an Anthropic API key.",
        backend: "harness:claude-sdk",
        arguments: {},
        fields: ["model", "permission_mode"],
        secret: {
          env: "ANTHROPIC_API_KEY",
          label: "Anthropic API key",
          hint: "Optional — leave blank to use the Claude login on this machine.",
          placeholder: "sk-ant-…",
          required: false,
        },
        manual: false,
      },
      {
        id: "antigravity",
        label: "Antigravity",
        blurb: "Runs Google Antigravity (`agy`) headless on your Google login, or on a Gemini API key.",
        backend: "process:antigravity",
        arguments: { mode: "auto" },
        fields: ["model", "mode"],
        secret: {
          env: "GEMINI_API_KEY",
          label: "Gemini API key",
          hint: "Optional — leave blank to use your Google Antigravity (`agy`) login on this machine.",
          placeholder: "AIza…",
          required: false,
        },
        manual: false,
      },
      {
        id: "kimi",
        label: "Kimi API key",
        blurb: "ADI's own agent loop, talking to Moonshot's API with your key. No CLI, no subscription.",
        backend: "harness:adi",
        arguments: { provider: "monshoot", model: "kimi-k2.6" },
        fields: ["model"],
        secret: {
          env: "MOONSHOT_API_KEY",
          label: "Kimi (Moonshot) API key",
          hint: "From platform.moonshot.ai — stored encrypted and injected into this agent's runs only.",
          placeholder: "sk-…",
          required: true,
        },
        manual: false,
      },
      {
        id: "glm",
        label: "GLM API key",
        blurb: "ADI's own agent loop, talking to Z.ai's API with your key. No CLI, no subscription.",
        backend: "harness:adi",
        arguments: { provider: "zai", model: "glm-5.2" },
        fields: ["model"],
        secret: {
          env: "Z_AI_API_KEY",
          label: "GLM (Z.ai) API key",
          hint: "From z.ai/model-api — stored encrypted and injected into this agent's runs only.",
          placeholder: "1a2b3c….x9y8z7",
          required: true,
        },
        manual: false,
      },
      {
        id: "manual",
        label: "Manual",
        blurb: "Pick any runtime and set every option yourself — the full agent form, prefilled.",
        backend: "",
        arguments: {},
        fields: [],
        secret: null,
        manual: true,
      },
    ],
    // Mirrors the real 54-field schema returned by /api/meta on adi-app!
    fields: [
      { name: "name", label: "Name", type: "text", backend_ids: [], executors: [], providers: [] },
      { name: "backend", label: "Runtime", type: "select", backend_ids: [], executors: [], providers: [] },
      { name: "project", label: "Project", type: "select", backend_ids: [], executors: [], providers: [] },
      {
        name: "provider",
        label: "Provider",
        type: "select",
        backend_ids: ["harness:adi"],
        executors: [],
        providers: [],
        options: [
          { value: "anthropic", label: "Anthropic" },
          { value: "openai", label: "OpenAI" },
          { value: "gemini", label: "Google Gemini" },
          { value: "monshoot", label: "Kimi (Moonshot)" },
          { value: "zai", label: "GLM (Z.ai)" },
        ],
      },
      { name: "model", label: "Model", type: "model_picker", placeholder: "Leave blank for runtime default", backend_ids: [], executors: [], providers: [] },
      {
        name: "permission_mode",
        label: "Permission mode",
        type: "select",
        backend_ids: ["pty:claude", "process:claude", "harness:claude-sdk"],
        executors: [],
        providers: [],
        options: [
          { value: "default", label: "Ask before risky actions" },
          { value: "acceptEdits", label: "Auto-approve edits" },
          { value: "bypassPermissions", label: "Full autonomy (bypass)" },
        ],
      },
      {
        name: "mode",
        label: "Mode",
        type: "select",
        backend_ids: ["pty:antigravity", "process:antigravity"],
        executors: [],
        providers: [],
        options: [
          { value: "auto", label: "Auto" },
          { value: "ask", label: "Ask" },
        ],
      },
      { name: "effort", label: "Effort", type: "select", backend_ids: ["pty:claude", "process:claude", "harness:claude-sdk", "pty:antigravity", "process:antigravity"], executors: [], providers: [], options: [{ value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }] },
      { name: "allowed_tools", label: "Allowed tools", type: "tool_picker", backend_ids: ["pty:claude", "process:claude", "harness:claude-sdk"], executors: [], providers: [] },
      { name: "fallback_model", label: "Fallback model", type: "text", backend_ids: ["process:claude", "harness:claude-sdk"], executors: [], providers: [] },
      { name: "append_system_prompt", label: "Append system prompt", type: "textarea", backend_ids: ["pty:claude", "process:claude", "harness:claude-sdk"], executors: [], providers: [] },
      { name: "sandbox", label: "Sandbox", type: "select", backend_ids: ["pty:codex", "process:codex"], executors: [], providers: [], options: [{ value: "workspace-write", label: "Workspace write" }, { value: "danger-full-access", label: "Full access" }] },
      { name: "approval", label: "Approval", type: "select", backend_ids: ["pty:codex", "process:codex"], executors: [], providers: [], options: [{ value: "on-request", label: "On request" }, { value: "never", label: "Never" }] },
      { name: "reasoning_effort", label: "Reasoning effort", type: "select", backend_ids: ["pty:codex", "process:codex"], executors: [], providers: [], options: [{ value: "medium", label: "Medium" }, { value: "high", label: "High" }] },
      { name: "working_dir", label: "Working dir", type: "text", backend_ids: ["pty:codex", "process:codex", "pty:antigravity", "process:antigravity", "harness:claude-sdk"], executors: [], providers: [] },
      { name: "settings", label: "Settings file", type: "text", backend_ids: ["harness:claude-sdk", "pty:antigravity", "process:antigravity"], executors: [], providers: [] },
      { name: "thinking", label: "Thinking", type: "select", backend_ids: [], executors: [], providers: [], options: [{ value: "auto", label: "Auto" }, { value: "on", label: "On" }] },
      { name: "frequency_penalty", label: "Frequency penalty", type: "number", backend_ids: [], executors: [], providers: [] },
      { name: "presence_penalty", label: "Presence penalty", type: "number", backend_ids: [], executors: [], providers: [] },
      { name: "response_format", label: "Response format", type: "select", backend_ids: [], executors: [], providers: [], options: [{ value: "text", label: "Text" }, { value: "json", label: "JSON" }] },
      { name: "thinking_budget", label: "Thinking budget", type: "number", backend_ids: [], executors: [], providers: [] },
      { name: "num_ctx", label: "Context size", type: "number", backend_ids: [], executors: [], providers: [] },
      { name: "repeat_penalty", label: "Repeat penalty", type: "number", backend_ids: [], executors: [], providers: [] },
      { name: "min_p", label: "Min-p", type: "number", backend_ids: [], executors: [], providers: [] },
      { name: "keep_alive", label: "Keep alive", type: "text", backend_ids: [], executors: [], providers: [] },
      { name: "think", label: "Thinking", type: "checkbox", backend_ids: [], executors: [], providers: [] },
      { name: "temperature", label: "Temperature", type: "number", backend_ids: [], executors: [], providers: [] },
      { name: "top_p", label: "Top-p", type: "number", backend_ids: [], executors: [], providers: [] },
      { name: "top_k", label: "Top-k", type: "number", backend_ids: [], executors: [], providers: [] },
      { name: "seed", label: "Seed", type: "number", backend_ids: [], executors: [], providers: [] },
      { name: "max_tokens", label: "Max output tokens", type: "number", backend_ids: ["harness:adi"], executors: [], providers: [] },
      { name: "max_turns", label: "Max turns", type: "number", backend_ids: ["harness:adi", "harness:claude-sdk"], executors: [], providers: [] },
      { name: "api_key_env", label: "API key env", type: "text", backend_ids: ["harness:adi", "harness:claude-sdk"], executors: [], providers: [] },
      { name: "base_url", label: "Base URL", type: "text", backend_ids: ["harness:adi"], executors: [], providers: [] },
      { name: "starred", label: "Starred", type: "checkbox", backend_ids: [], executors: [], providers: [] },
      { name: "unattended", label: "Runs unattended", type: "checkbox", backend_ids: [], executors: [], providers: [] },
      { name: "pycode", label: "Python (PyCode)", type: "checkbox", backend_ids: [], executors: [], providers: [] },
      { name: "tscode", label: "TypeScript (TsCode)", type: "checkbox", backend_ids: [], executors: [], providers: [] },
      { name: "code_only", label: "Code only", type: "select", backend_ids: [], executors: [], providers: [], options: [{ value: "", label: "Off" }, { value: "pycode", label: "Python" }] },
      { name: "tags", label: "Tags", type: "text", backend_ids: [], executors: [], providers: [] },
      { name: "system_prompt", label: "System prompt", type: "textarea", backend_ids: [], executors: [], providers: [] },
    ],
  };
}

export function createPlatformFixture({
  persona = "configuredMachine",
  latencyMs = 20,
} = {}) {
  const form = buildFormSpec();
  const savedCalls = [];
  const failOncePaths = new Map();
  const isEmpty = persona === "emptyMachine";

  const defaultAgents =
    persona === "configuredMachine"
      ? [
          {
            name: "adi-agent",
            backend: "harness:claude-sdk",
            executor: "harness",
            arguments: { permission_mode: "bypassPermissions", system_prompt: "You are adi-agent." },
            starred: true,
            tags: ["concierge"],
            bin_tools: ["sys-tasks", "sys-projects", "sys-agents"],
            mcp: [],
            knowledge: [],
            memory: true,
            dispatch: false,
            can_spawn: [],
            spawned_by: [],
            backends: [{ backend: "anthropic-main" }],
            secrets: [],
            path: [],
            env: {},
            created_at: NOW - 86400,
            updated_at: NOW - 1200,
            runnable: true,
            running: false,
            state: "idle",
            caps: { interactive: false, history: true, answerable: true, live_text: true, tool_steps: true },
          },
          {
            name: "code-reviewer",
            backend: "process:codex",
            executor: "process",
            arguments: { model: "gpt-5.3-codex" },
            starred: true,
            tags: ["review"],
            bin_tools: ["sys-tasks"],
            mcp: [],
            knowledge: [],
            memory: false,
            dispatch: false,
            can_spawn: [],
            spawned_by: [],
            backends: [],
            secrets: [],
            path: [],
            env: {},
            created_at: NOW - 50000,
            updated_at: NOW - 3000,
            runnable: true,
            running: false,
            state: "idle",
            caps: { interactive: false, history: true, answerable: true, live_text: true, tool_steps: true },
          },
        ]
      : [];

  const defaultSoftware = {
    categories: [
      { slug: "claude-code", name: "Claude Code CLI", group: "agent-cli", binaries: ["claude"], builtin: true, default_id: "auto:claude" },
      { slug: "codex", name: "Codex CLI", group: "agent-cli", binaries: ["codex"], builtin: true, default_id: "auto:codex" },
      { slug: "antigravity", name: "Antigravity CLI", group: "agent-cli", binaries: ["agy"], builtin: true, default_id: "auto:agy" },
      { slug: "bun", name: "Bun", group: "runtime", binaries: ["bun"], builtin: true, default_id: "auto:bun" },
    ],
    installs:
      persona === "freshApiOnly"
        ? [
            { id: "auto:bun", category: "bun", label: "Bun", path: "/opt/homebrew/bin/bun", source: "homebrew", origin: "detected", version: "1.2.4", available: true, is_default: true },
          ]
        : [
            { id: "auto:claude", category: "claude-code", label: "Claude Code", path: "/Users/me/.local/bin/claude", source: "local", origin: "detected", version: "1.0.48", available: true, is_default: true },
            { id: "auto:codex", category: "codex", label: "Codex CLI", path: "/opt/homebrew/bin/codex", source: "homebrew", origin: "detected", version: "0.9.1", available: true, is_default: true },
            { id: "auto:agy", category: "antigravity", label: "Antigravity CLI", path: "/Users/me/.local/bin/agy", source: "local", origin: "detected", version: "2.1.0", available: true, is_default: true },
            { id: "auto:bun", category: "bun", label: "Bun", path: "/opt/homebrew/bin/bun", source: "homebrew", origin: "detected", version: "1.2.4", available: true, is_default: true },
          ],
    scanned_at: NOW - 15,
  };

  const defaultLlmBackends =
    persona === "freshWithBackends" || persona === "configuredMachine"
      ? [
          {
            id: "anthropic-main",
            label: "Claude Max (local login)",
            kind: "single",
            members: [],
            member_of: [],
            runtime: "harness:claude-sdk",
            model: "claude-sonnet-4-6",
            context_tokens: 200000,
            settings: "",
            provider: "",
            base_url: "",
            api_key_env: "",
            software: "",
            params: {},
            limit_rules: [],
            created_at: NOW - 7200,
            updated_at: NOW - 3600,
            used_by: persona === "configuredMachine" ? ["adi-agent"] : [],
            replayable: true,
          },
          {
            id: "kimi-fast",
            label: "Kimi K2.6 API",
            kind: "single",
            members: [],
            member_of: [],
            runtime: "harness:adi",
            model: "kimi-k2.6",
            context_tokens: 128000,
            settings: "",
            provider: "monshoot",
            base_url: "",
            api_key_env: "MOONSHOT_API_KEY",
            software: "",
            params: {},
            limit_rules: [],
            created_at: NOW - 3600,
            updated_at: NOW - 1800,
            used_by: [],
            replayable: true,
          },
          ...(persona === "configuredMachine"
            ? [
                {
                  id: "adi-corp-long",
                  label:
                    "Claude Code — ADI Corp login (~/.claude-adi-corp); needs CLAUDE_CONFIG_DIR set on the agent",
                  kind: "single",
                  members: [],
                  member_of: [],
                  runtime: "harness:claude-sdk",
                  model: "claude-opus-4-6",
                  context_tokens: 200000,
                  settings: "/Users/test/.claude-adi-corp/settings.json",
                  provider: "",
                  base_url: "",
                  api_key_env: "",
                  software: "",
                  params: {},
                  limit_rules: [],
                  created_at: NOW - 1800,
                  updated_at: NOW - 900,
                  used_by: [],
                  replayable: true,
                },
              ]
            : []),
        ]
      : [];

  const state = {
    latencyMs,
    agents: defaultAgents,
    software: defaultSoftware,
    llmBackends: defaultLlmBackends,
    secrets:
      persona === "configuredMachine"
        ? [{ name: "OPENAI_API_KEY", project: null, description: "OpenAI access", created_at: NOW - 5000, updated_at: NOW - 1000, oauth: null }]
        : [],
    dashboards: isEmpty
      ? []
      : [
          { id: "design-system", name: "Design System", description: "Shared UI component gallery", host: "design-system.adi", frontend_running: true, archived_at: null },
          { id: "crm", name: "CRM", description: "Customer accounts & pipeline", host: "crm.adi", frontend_running: true, archived_at: null },
          { id: "metrics", name: "Metrics", description: "Live service telemetry", host: "metrics.adi", frontend_running: false, archived_at: null },
        ],
    projects: isEmpty
      ? []
      : [
          { id: "adi-platform", name: "ADI Platform", description: "Core local control plane", parent: null, created_at: NOW - 86400, archived_at: null },
          { id: "adi-platform/ui", name: "Primary UI", description: "React web shell", parent: "adi-platform", created_at: NOW - 43200, archived_at: null },
        ],
    tasks: isEmpty
      ? []
      : [
          { id: "t-1", title: "Rework onboarding into a 2-click flow", details: "Remove the billion fields.", status: "open", effective: "ready", project: "adi-platform/ui", cwd: null, parent: null, tag: "ux", assignee: "adi-agent", children_total: 0, children_open: 0, created_at: NOW - 3600, updated_at: NOW - 120 },
          { id: "t-2", title: "Measure route switching latency", details: "Keep every click under 150ms.", status: "open", effective: "ready", project: "adi-platform", cwd: null, parent: null, tag: "perf", assignee: null, children_total: 0, children_open: 0, created_at: NOW - 7200, updated_at: NOW - 600 },
          { id: "t-3", title: "Ship instant SWR caches", details: "Zero spinner flashes on warm reload.", status: "done", effective: "done", project: "adi-platform/ui", cwd: null, parent: null, tag: "perf", assignee: "code-reviewer", children_total: 0, children_open: 0, created_at: NOW - 10800, updated_at: NOW - 1800 },
        ],
    conversations: isEmpty
      ? []
      : [
      {
        id: "r-demo-1",
        agent: "adi-agent",
        title: "Audit platform UX speed",
        message: "Let's make onboarding effortless.",
        startedAt: (NOW - 900) * 1000,
        lastActivity: (NOW - 60) * 1000,
        running: false,
        state: "finished",
        hidden: false,
        starred: true,
        messages: [
          { role: "user", text: "Audit onboarding speed and field count.", seq: 1, at: (NOW - 900) * 1000, pending: false, queued: false },
          { role: "assistant", text: "Found 30+ exposed fields in manual/reconfigure mode and an extra welcome gate.", seq: 2, at: (NOW - 880) * 1000, pending: false, queued: false },
        ],
      },
      {
        id: "r-demo-2",
        agent: "code-reviewer",
        title: "Review PR #412",
        message: "Looks clean — zero regressions.",
        startedAt: (NOW - 3600) * 1000,
        lastActivity: (NOW - 1800) * 1000,
        running: false,
        state: "finished",
        hidden: false,
        starred: false,
        messages: [
          { role: "user", text: "Review the latest primary-ui diff.", seq: 1, at: (NOW - 3600) * 1000, pending: false, queued: false },
          { role: "assistant", text: "Reviewed 4 files. No blocking issues.", seq: 2, at: (NOW - 3550) * 1000, pending: false, queued: false },
        ],
      },
    ],
    knowledgeBases: isEmpty
      ? []
      : [
          { id: "global", level: "global", owner: null, name: "Global Notes", provider: "local", description: "Machine-wide operational notes", memory: false, notes: 2, embedded: 2, stale: 0, error: null, createdAt: NOW - 86400, updatedAt: NOW - 300 },
          { id: "ux-standards", level: "project", owner: "adi-platform", name: "UX Standards", provider: "local", description: "Speed & easiness principles", memory: false, notes: 1, embedded: 1, stale: 0, error: null, createdAt: NOW - 43200, updatedAt: NOW - 600 },
        ],
    knowledgeNotes: isEmpty
      ? {}
      : {
      global: [
        { id: "n-1", base: "global", title: "Speed is a feature", body: "# Speed is a feature\n\nEvery navigation and click should feel instant (< 150ms).", tags: ["ux", "perf"], source: null, embedded: true, chunks: 1, model: "local", createdAt: NOW - 3600, updatedAt: NOW - 300 },
        { id: "n-2", base: "global", title: "Progressive disclosure", body: "# Progressive disclosure\n\nNever dump 30 model parameters onto a first-run setup screen.", tags: ["ux"], source: null, embedded: true, chunks: 1, model: "local", createdAt: NOW - 7200, updatedAt: NOW - 1000 },
      ],
      "ux-standards": [
        { id: "n-3", base: "ux-standards", title: "Click budget guidelines", body: "Core flows must finish in <= 3 clicks.", tags: ["ux"], source: null, embedded: true, chunks: 1, model: "local", createdAt: NOW - 4000, updatedAt: NOW - 600 },
      ],
    },
    files: {
      "": [
        { name: "README.md", is_dir: false, is_symlink: false, size: 128, modified: NOW - 600 },
        { name: "guides", is_dir: true, is_symlink: false, size: 0, modified: NOW - 1200 },
      ],
      guides: [
        { name: "onboarding.md", is_dir: false, is_symlink: false, size: 96, modified: NOW - 300 },
      ],
    },
    fileContents: {
      "README.md": "# ADI Store\n\nLocal-first control plane.\n",
      "guides/onboarding.md": "# Onboarding\n\nKeep it 2 clicks.\n",
    },
    marketplace: {
      sources: [{ name: "adi", url: "https://marketplace.adi.family", synced_at: NOW - 60, error: null }],
      apps: [
        {
          marketplace: "adi",
          slug: "daily-brief",
          name: "Daily Brief",
          summary: "Morning inbox & task digest powered by your local agent.",
          description: "Summarizes overnight tasks, events, and highlights each morning.",
          tagline: "Start every morning with a 30-second digest.",
          version: "1.2.0",
          repo: "https://github.com/adi-family/daily-brief",
          commit: "abc1234",
          branch: "main",
          require_project: false,
          keywords: ["productivity", "agent"],
          publisher: { name: "ADI Team", url: "https://adi.family" },
          icon: null,
          gallery: [],
          elements: [{ kind: "agent", name: "daily-brief", description: "Daily digest agent" }],
          installs: [],
          bundle: null,
        },
        {
          marketplace: "adi",
          slug: "git-sentinel",
          name: "Git Sentinel",
          summary: "Watches repositories and flags risky changes automatically.",
          description: "Zero-config local code watchdog.",
          tagline: "Automatic local repo watchdog.",
          version: "0.9.4",
          repo: "https://github.com/adi-family/git-sentinel",
          commit: "def5678",
          branch: "main",
          require_project: false,
          keywords: ["dev", "automation"],
          publisher: { name: "ADI Team", url: "https://adi.family" },
          icon: null,
          gallery: [],
          elements: [{ kind: "project", name: "git-sentinel", description: "Sentinel project" }],
          installs: [],
          bundle: null,
        },
      ],
    },
    triggers: isEmpty
      ? []
      : [
          { name: "nightly-backup", kind: "background", runtime: "sh", code: "echo backup", description: "Nightly snapshot", enabled: true, project: null, extra: {}, events: [], trigger_on: [], created_at: NOW - 9000, updated_at: NOW - 9000, last_fired_at: NOW - 1200, running: true, pid: 1234, uptime_secs: 4500, restarts: 0 },
        ],
    savedCalls,
    failOnce(path, status = 500, message = "Simulated backend error") {
      failOncePaths.set(path, { status, message });
    },
  };

  function mapAgentGql(a) {
    return {
      id: a.name,
      name: a.name,
      image: null,
      backend: a.backend,
      arguments: a.arguments ?? {},
      executor: a.executor ?? "harness",
      tags: a.tags ?? [],
      starred: Boolean(a.starred),
      project: a.project ?? null,
      avatar: a.avatar ?? null,
      avatarUrl: a.avatar_url ?? null,
      binTools: a.bin_tools ?? [],
      mcp: a.mcp ?? [],
      prelude: a.prelude ?? [],
      knowledge: a.knowledge ?? [],
      memory: Boolean(a.memory),
      dispatch: Boolean(a.dispatch),
      canSpawn: a.can_spawn ?? [],
      spawnedBy: a.spawned_by ?? [],
      backends: a.backends ?? [],
      secrets: a.secrets ?? [],
      path: a.path ?? [],
      env: a.env ?? {},
      createdBy: a.created_by ?? "",
      createdAt: a.created_at ?? NOW,
      updatedAt: a.updated_at ?? NOW,
      unattended: Boolean(a.unattended),
      pycode: Boolean(a.pycode),
      tscode: Boolean(a.tscode),
      codeOnly: a.code_only ?? null,
      adiReports: a.adi_reports ?? "inherit",
      runnable: a.runnable ?? true,
      running: Boolean(a.running),
      state: a.state ?? "idle",
      atRunLimit: false,
      interactive: false,
      answerable: true,
      caps: a.caps ?? { interactive: false, history: true, answerable: true, live_text: true, tool_steps: true },
    };
  }

  function mapTaskGql(t) {
    return {
      id: t.id,
      title: t.title,
      details: t.details ?? null,
      status: t.status,
      effective: t.effective ?? t.status,
      project: t.project ?? null,
      cwd: t.cwd ?? null,
      parent: t.parent ?? null,
      tag: t.tag ?? null,
      assignee: t.assignee ?? null,
      childrenTotal: t.children_total ?? 0,
      childrenOpen: t.children_open ?? 0,
      createdAt: t.created_at ?? NOW,
      updatedAt: t.updated_at ?? NOW,
      input: null,
      outputSchema: null,
      result: null,
      giveUpReason: null,
      workflowRun: null,
    };
  }

  function mapProjectGql(p) {
    return {
      id: p.id,
      name: p.name,
      description: p.description ?? null,
      parent: p.parent ?? null,
      createdAt: p.created_at ?? NOW,
      archivedAt: p.archived_at ?? null,
    };
  }

  function handleGraphql(body) {
    const query = body?.query ?? "";
    const vars = body?.variables ?? {};
    const opMatch = /(query|mutation)\s+(\w+)/.exec(query);
    const op = opMatch?.[2] ?? "";

    switch (op) {
      case "Health":
        return { data: { health: { ok: true, service: "adi-app", version: "1.65.0", uptimeSecs: 420 } } };
      case "Agents":
      case "ChatAgents":
        return { data: { agents: state.agents.map(mapAgentGql) } };
      case "AgentsState":
        return {
          data: {
            agentsState: {
              agents: state.agents.map(mapAgentGql),
              form,
              maxConcurrentRuns: 4,
              runningRuns: 0,
              projectRunLimits: [],
              autoTitleEnabled: true,
              spawnPolicy: "ask",
              spawnRefusals: [],
            },
          },
        };
      case "Conversations": {
        const ids = Array.isArray(vars.agents) && vars.agents.length > 0 ? vars.agents : null;
        const agents = state.agents
          .filter((a) => !ids || ids.includes(a.name))
          .map((a) => {
            const items = state.conversations
              .filter((c) => c.agent === a.name)
              .map((c) => ({
                id: c.id,
                title: c.title,
                message: c.message,
                startedAt: c.startedAt,
                lastActivity: c.lastActivity,
                running: c.running,
                state: c.state,
                hidden: c.hidden,
                starred: c.starred,
                launchedBy: null,
                overrides: null,
                caps: a.caps,
                pendingQuestion: null,
                outcome: null,
                awaits: [],
              }));
            return {
              ...mapAgentGql(a),
              conversations: {
                total: items.length,
                limit: vars.chatLimit ?? 25,
                offset: vars.chatOffset ?? 0,
                hasNext: false,
                hasPrev: false,
                nextOffset: null,
                prevOffset: null,
                items,
              },
            };
          });
        return { data: { agents } };
      }
      case "ActiveThreads":
        return {
          data: {
            activeThreads: state.conversations.map((c) => {
              const a = state.agents.find((item) => item.name === c.agent) ?? state.agents[0];
              return {
                id: c.id,
                agent: a ? mapAgentGql(a) : { id: c.agent, name: c.agent },
                title: c.title,
                message: c.message,
                startedAt: c.startedAt,
                lastActivity: c.lastActivity,
                running: c.running,
                state: c.state,
                hidden: c.hidden,
                starred: c.starred,
                launchedBy: null,
                overrides: null,
                caps: a?.caps ?? {},
                pendingQuestion: null,
                outcome: null,
                awaits: [],
              };
            }),
          },
        };
      case "Conversation": {
        const runId = vars.input?.runId ?? vars.runId;
        const conv = state.conversations.find((c) => c.id === runId) ?? state.conversations[0];
        const a = state.agents.find((item) => item.name === conv?.agent) ?? state.agents[0];
        if (!conv || !a) return { data: { conversation: null } };
        return {
          data: {
            conversation: {
              id: conv.id,
              agent: mapAgentGql(a),
              running: conv.running,
              state: conv.state,
              output: "",
              attach: null,
              interactive: false,
              answerable: true,
              cwd: "/Users/me/.adi/mono",
              caps: a.caps,
              pendingQuestion: null,
              awaits: [],
              messages: conv.messages,
              totalMessages: conv.messages.length,
              stats: null,
            },
          },
        };
      }
      case "Tasks":
        return { data: { tasks: state.tasks.map(mapTaskGql) } };
      case "TasksWorkspace":
        return {
          data: {
            tasks: state.tasks.map(mapTaskGql),
            taskConversations: [],
            projects: state.projects.map(mapProjectGql),
          },
        };
      case "TaskDetail":
        return {
          data: {
            taskDetail: {
              id: vars.id,
              conversations: [],
              activity: [],
            },
          },
        };
      case "CreateTask": {
        const input = vars.input ?? {};
        const created = {
          id: `t-${state.tasks.length + 1}`,
          title: input.title ?? "Untitled",
          details: input.details ?? null,
          status: "open",
          effective: "ready",
          project: input.project ?? null,
          cwd: null,
          parent: input.parent ?? null,
          tag: input.tag ?? null,
          assignee: input.assignee ?? null,
          children_total: 0,
          children_open: 0,
          created_at: NOW,
          updated_at: NOW,
        };
        state.tasks.unshift(created);
        return { data: { createTask: state.tasks.map(mapTaskGql) } };
      }
      case "Projects":
        return { data: { projects: state.projects.map(mapProjectGql) } };
      case "Knowledge":
        return {
          data: {
            knowledge: {
              bases: state.knowledgeBases,
              providers: [{ name: "local", description: "Built-in SQLite notes" }],
              model: "nomic-embed-text",
            },
          },
        };
      case "KnowledgeNotes":
        return {
          data: {
            knowledgeNotes: {
              base: vars.base,
              notes: state.knowledgeNotes[vars.base] ?? [],
            },
          },
        };
      case "KnowledgeNote": {
        const note = (state.knowledgeNotes[vars.base] ?? []).find((n) => n.id === vars.id) ?? null;
        return { data: { knowledgeNote: note } };
      }
      case "SearchKnowledge": {
        const q = (vars.input?.query ?? "").toLowerCase();
        const hits = Object.values(state.knowledgeNotes)
          .flat()
          .filter((n) => `${n.title} ${n.body}`.toLowerCase().includes(q))
          .map((n) => ({ ...n, score: 0.92, chunk: n.body }));
        return {
          data: {
            searchKnowledge: {
              query: vars.input?.query ?? "",
              semantic: false,
              bases: state.knowledgeBases.map((b) => b.id),
              hits,
            },
          },
        };
      }
      case "SimilarKnowledgeNotes":
        return {
          data: {
            similarKnowledgeNotes: {
              base: vars.input?.base ?? "global",
              noteId: vars.input?.noteId ?? "",
              model: "nomic-embed-text",
              totalCompared: 2,
              threshold: vars.input?.threshold ?? 0.7,
              hits: [],
            },
          },
        };
      case "CreateKnowledgeNote":
      case "SaveKnowledgeNote": {
        const input = vars.input ?? vars;
        const base = input.base ?? "global";
        const note = {
          id: `n-${Date.now()}`,
          base,
          title: input.title ?? "Untitled note",
          body: input.body ?? "",
          tags: input.tags ?? [],
          source: null,
          embedded: true,
          chunks: 1,
          model: "local",
          createdAt: NOW,
          updatedAt: NOW,
        };
        state.knowledgeNotes[base] = [note, ...(state.knowledgeNotes[base] ?? [])];
        const kb = state.knowledgeBases.find((b) => b.id === base);
        if (kb) kb.notes += 1;
        return { data: { [op === "CreateKnowledgeNote" ? "createKnowledgeNote" : "saveKnowledgeNote"]: note } };
      }
      default:
        return { data: {} };
    }
  }

  async function handler({ method, nativePath, request }) {
    if (state.latencyMs > 0) await pause(state.latencyMs);
    if (failOncePaths.has(nativePath)) {
      const failure = failOncePaths.get(nativePath);
      failOncePaths.delete(nativePath);
      return { status: failure.status, data: { error: failure.message } };
    }
    const body = request.postData ? JSON.parse(request.postData) : null;

    if (nativePath === "/api/graphql" && method === "POST") {
      return { status: 200, data: handleGraphql(body) };
    }
    if (nativePath === "/api/health") {
      return { status: 200, data: { ok: true, service: "adi-app", version: "1.65.0", uptime_secs: 420 } };
    }
    if (nativePath === "/api/meta") {
      const detectedAccounts =
        persona === "freshApiOnly"
          ? []
          : [
              {
                category: "claude-code",
                provider: "Anthropic",
                email: "ihor@example.com",
                plan: "Max plan",
                source: "Claude Code login",
              },
              {
                category: "codex",
                provider: "OpenAI",
                email: "ihor@withadi.dev",
                plan: "Plus plan",
                source: "Codex login",
              },
            ];
      return {
        status: 200,
        data: {
          name: "adi-agent",
          default_prompt: "You are adi-agent, the default assistant for this ADI environment.",
          default_bin_tools: ["sys-tasks", "sys-projects", "sys-agents"],
          agent: state.agents.find((a) => a.name === "adi-agent") ?? null,
          form,
          detected_accounts: detectedAccounts,
        },
      };
    }
    if (nativePath === "/api/software") {
      return { status: 200, data: state.software };
    }
    if (nativePath === "/api/llm/backends") {
      return {
        status: 200,
        data: {
          backends: state.llmBackends,
          settings: { ask_on_switch: false, probe_every: 300 },
          context_warnings: [],
          dangling: [],
        },
      };
    }
    if (nativePath === "/api/llm/backends/models") {
      return {
        status: 200,
        data: {
          models: [
            { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", description: "Fast, balanced" },
            { id: "claude-opus-4-6", label: "Claude Opus 4.6", description: "Deep reasoning" },
          ],
          default_model: "claude-sonnet-4-6",
          source: "live",
        },
      };
    }
    if (nativePath === "/api/secrets") {
      return { status: 200, data: { secrets: state.secrets } };
    }
    if (nativePath === "/api/secrets/set" && method === "POST") {
      savedCalls.push({ path: nativePath, body });
      const idx = state.secrets.findIndex(
        (s) => s.name === body.name && (s.project ?? null) === (body.project ?? null),
      );
      const entry = {
        name: body.name,
        project: body.project ?? null,
        description: body.description ?? null,
        created_at: NOW,
        updated_at: NOW,
        oauth: null,
      };
      if (idx >= 0) state.secrets[idx] = entry;
      else state.secrets.push(entry);
      return { status: 200, data: { secrets: state.secrets } };
    }
    if (nativePath === "/api/agents") {
      return {
        status: 200,
        data: {
          agents: state.agents,
          form,
          max_concurrent_runs: 4,
          running_runs: 0,
          project_run_limits: [],
          auto_title_enabled: true,
          spawn_policy: "ask",
          spawn_refusals: [],
        },
      };
    }
    if (nativePath === "/api/agents/save" && method === "POST") {
      savedCalls.push({ path: nativePath, body });
      const existingIdx = state.agents.findIndex((a) => a.name === body.name);
      const savedAgent = {
        name: body.name,
        backend: body.backend || state.llmBackends.find((b) => b.id === body.backends?.[0]?.backend)?.runtime || "harness:claude-sdk",
        executor: "harness",
        arguments: body.arguments ?? {},
        tags: body.tags ?? [],
        starred: body.starred ?? true,
        project: body.project || null,
        avatar: body.avatar || null,
        bin_tools: body.bin_tools ?? [],
        mcp: body.mcp ?? [],
        prelude: body.prelude ?? [],
        knowledge: body.knowledge ?? [],
        memory: Boolean(body.memory),
        dispatch: Boolean(body.dispatch),
        can_spawn: [],
        spawned_by: [],
        backends: body.backends ?? [],
        secrets: body.secrets ?? [],
        path: body.path ?? [],
        env: body.env ?? {},
        created_at: existingIdx >= 0 ? state.agents[existingIdx].created_at : NOW,
        updated_at: NOW,
        runnable: true,
        running: false,
        state: "idle",
        caps: { interactive: false, history: true, answerable: true, live_text: true, tool_steps: true },
      };
      if (existingIdx >= 0) state.agents[existingIdx] = savedAgent;
      else state.agents.unshift(savedAgent);
      return { status: 200, data: { agents: state.agents, form } };
    }
    if (nativePath === "/api/dashboards") {
      return { status: 200, data: { dashboards: state.dashboards } };
    }
    if (nativePath === "/api/fleet/dashboards") {
      return { status: 200, data: { nodes: [] } };
    }
    if (nativePath === "/api/fleet/nodes") {
      return { status: 200, data: { nodes: [] } };
    }
    if (nativePath === "/api/marketplace") {
      return { status: 200, data: state.marketplace };
    }
    if (nativePath === "/api/triggers") {
      return {
        status: 200,
        data: {
          triggers: state.triggers,
          kinds: [
            { id: "webhook", label: "Webhook", hint: "HTTP call" },
            { id: "background", label: "Background", hint: "Supervised process" },
            { id: "event", label: "Event", hint: "Platform event" },
          ],
          runtimes: [{ id: "sh", label: "Shell", hint: "sh -c" }, { id: "ts", label: "TypeScript", hint: "bun" }],
          presets: [],
          event_types: [],
        },
      };
    }
    if (nativePath === "/api/projects") {
      return { status: 200, data: { projects: state.projects } };
    }
    if (nativePath === "/api/tools") {
      return { status: 200, data: { tools: [], bin_dir: "/Users/me/.adi/mono/tools/.bin" } };
    }
    if (nativePath === "/api/mcp") {
      return { status: 200, data: { servers: [] } };
    }
    if (nativePath === "/api/workflows") {
      return { status: 200, data: { workflows: [] } };
    }
    if (nativePath === "/api/hive") {
      return { status: 200, data: { services: [], front_door: { installed: true, answering: true } } };
    }
    if (nativePath === "/api/ports") {
      return { status: 200, data: { range: { start: 40000, end: 49999 }, ranges: [], leases: [] } };
    }
    if (nativePath === "/api/mesh") {
      return { status: 200, data: { enabled: false, peers: [], forwards: [] } };
    }
    if (nativePath === "/api/custom-chats") {
      return { status: 200, data: { rooms: [] } };
    }
    if (nativePath === "/api/user-profiles") {
      return { status: 200, data: { self: { id: "me", name: "User" }, profiles: [] } };
    }
    if (nativePath === "/api/system" || nativePath === "/api/system/status") {
      return {
        status: 200,
        data: {
          any_running: true,
          live_runs: 0,
          services: [
            { id: "app", name: "App", enabled: true, running: true, detail: "Running on :8000", actions: [] },
            { id: "dashboards", name: "Dashboards", enabled: true, running: true, detail: "3 dashboards", actions: [] },
          ],
          setup: { location_durable: true, dns_route: true, front_door: true, front_door_answering: true, ready: true },
        },
      };
    }
    if (nativePath === "/api/fleet") {
      return { status: 200, data: { nodes: [] } };
    }
    if (nativePath === "/api/user/profiles") {
      return { status: 200, data: { self: { id: "me", name: "User" }, profiles: [] } };
    }
    if (nativePath === "/api/calls") {
      return { status: 200, data: { calls: [] } };
    }
    if (nativePath === "/api/voice") {
      return { status: 200, data: { engines: [], agents: [] } };
    }
    if (nativePath === "/api/update") {
      return {
        status: 200,
        data: {
          installed: "1.65.0",
          running: "1.65.0",
          latest: "1.65.0",
          update_available: false,
          platform: "darwin-arm64",
          has_artifact: true,
          notes: null,
          outcome: "up_to_date",
          error: null,
          error_kind: null,
          checked_secs_ago: 60,
          installed_secs_ago: 3600,
          stale: false,
          installing: false,
        },
      };
    }
    if (nativePath === "/api/update/changelog" || nativePath === "/api/changelog") {
      return {
        status: 200,
        data: { entries: [{ version: "1.65.0", date: "2026-12-21", notes: "Latest release." }], offset: 0, limit: 10, total: 1, has_more: false },
      };
    }
    if (nativePath === "/api/user/me/config") {
      if (!state.userConfig) {
        state.userConfig = {
          featured_agents: ["adi-agent", "code-reviewer"],
          featured_users: [],
          seen_find_agent: persona === "configuredMachine",
        };
      }
      if ((method === "POST" || method === "PUT") && body) {
        state.userConfig = {
          featured_agents: Array.isArray(body.featured_agents) ? body.featured_agents : state.userConfig.featured_agents,
          featured_users: Array.isArray(body.featured_users) ? body.featured_users : state.userConfig.featured_users,
          seen_find_agent: body.seen_find_agent === true,
        };
      }
      return { status: 200, data: state.userConfig };
    }
    if (nativePath === "/api/usage-events") {
      return { status: 200, data: { enabled: true, install_id: "inst-demo", adi_reports_enabled: true } };
    }
    if (nativePath === "/api/fs/list" && method === "POST") {
      const p = body?.path ?? "";
      return { status: 200, data: { path: p, parent: p ? "" : null, entries: state.files[p] ?? [] } };
    }
    if (nativePath === "/api/fs/read" && method === "POST") {
      const p = body?.path ?? "";
      const content = state.fileContents[p];
      if (content === undefined) return { status: 404, data: { error: `Not found: ${p}` } };
      return { status: 200, data: { path: p, content, size: content.length, modified: NOW - 300 } };
    }
    if (nativePath === "/api/fs/git-base" || nativePath === "/api/fs/git-log") {
      return { status: 200, data: { path: body?.path ?? "", in_git: false, tracked: false, git_ref: "HEAD", commits: [] } };
    }
    if (nativePath.startsWith("/api/diagnostics/")) {
      return { status: 200, data: nativePath.endsWith("/query") ? { records: [] } : { ok: true } };
    }
    if (nativePath === "/api/agents/run/peek" || nativePath === "/api/agents/run/steps") {
      return { status: 200, data: { steps: [], messages: [] } };
    }
    if (nativePath === "/api/agents/runs/all") {
      return {
        status: 200,
        data: {
          total: state.conversations.length,
          agents: state.agents.map((a) => ({
            name: a.name,
            runs: state.conversations
              .filter((c) => c.agent === a.name)
              .map((c) => ({
                run_id: c.id,
                title: c.title,
                message: c.message,
                started_at: Math.floor(c.startedAt / 1000),
                last_activity: Math.floor(c.lastActivity / 1000),
                running: c.running,
                state: c.state,
                outcome: "ok",
                launched_by: null,
              })),
          })),
        },
      };
    }
    if (nativePath === "/api/llm/summary") {
      const totals = {
        name: "all",
        calls: 12,
        failed: 0,
        streamed: 12,
        request_bytes: 24000,
        response_bytes: 18000,
        median_ms: 420,
        p95_ms: 980,
        slowest_ms: 1450,
        last_seen: NOW - 60,
        tokens: { input: 42000, cached: 18000, cache_write: 4000, output: 9500 },
      };
      return {
        status: 200,
        data: {
          window: body?.window ?? "24h",
          since: NOW - 86400,
          totals,
          providers: [{ ...totals, name: "anthropic" }],
          models: [{ ...totals, name: "claude-sonnet-4-6" }],
          clients: [{ ...totals, name: "adi-agent" }],
          buckets: [],
          total_rows: 12,
          read: 12,
          matched: 12,
        },
      };
    }
    if (nativePath === "/api/db") {
      return {
        status: 200,
        data: {
          global: { project: null, path: "/Users/me/.adi/mono/db.sqlite", exists: true, size_bytes: 32768, table_count: 2 },
          projects: [],
        },
      };
    }
    if (nativePath === "/api/db/tables") {
      return {
        status: 200,
        data: {
          project: body?.project ?? null,
          tables: [{ name: "notes", kind: "table", rows: 3, columns: [{ name: "id", decl_type: "TEXT", notnull: true, pk: true }] }],
        },
      };
    }
    if (nativePath === "/api/embeddings/backends") {
      return {
        status: 200,
        data: {
          backends: [{ id: "local-nomic", label: "Local Nomic", provider: "ollama", model: "nomic-embed-text", dims: 768, created_at: NOW - 3600, updated_at: NOW - 3600 }],
          consumers: [],
        },
      };
    }
    if (nativePath === "/api/fleet/invites") {
      return { status: 200, data: { invites: [] } };
    }
    if (nativePath === "/api/fleet/reach") {
      return { status: 200, data: { nodes: [] } };
    }
    if (nativePath === "/api/dashboards/templates") {
      return {
        status: 200,
        data: {
          templates: [
            { id: "blank", name: "Blank dashboard", description: "Minimal Bun + React starter" },
            { id: "tracker", name: "Tracker", description: "Table and status board" },
          ],
        },
      };
    }
    if (nativePath === "/api/mcp/oauth/clients" || nativePath.startsWith("/api/mcp/")) {
      return { status: 200, data: { clients: [], servers: [], tokens: [] } };
    }
    if (nativePath === "/api/channels") {
      return { status: 200, data: { connections: [], providers: [] } };
    }
    if (nativePath === "/api/triggers/save" && method === "POST") {
      savedCalls.push({ path: nativePath, body });
      return { status: 200, data: { triggers: state.triggers } };
    }
    return null;
  }

  return { state, handler };
}
