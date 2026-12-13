import { appApiBase } from "./app-api";

export type MarketplaceMedia = {
  url: string;
  kind?: string;
  caption?: string | null;
  poster?: string | null;
  alt?: string | null;
};
export type MarketplaceQuestion = {
  q: string;
  a: string;
};
export type MarketplaceRelease = {
  version: string;
  date?: string | null;
  notes?: string[];
};
export type MarketplacePublisher = {
  name: string;
  url?: string | null;
};
export type MarketplaceElement = {
  kind: string;
  name: string;
  description?: string | null;
  id?: string | null;
  started?: boolean | null;
};
export type BundleInstall = {
  project?: string | null;
  project_name?: string | null;
  commit: string;
  outdated: boolean;
  missing_secrets: string[];
  elements: MarketplaceElement[];
};
export type MarketplaceApp = {
  marketplace: string;
  slug: string;
  name: string;
  description?: string | null;
  summary?: string | null;
  version?: string | null;
  repo: string;
  commit: string;
  branch?: string | null;
  icon?: string | null;
  readme?: string | null;
  // Set when the publisher declared this bundle only installs into a project (ADI-MONO-237) —
  // the install dialog drops "Globally" from its destination choices when this is true.
  require_project: boolean;
  keywords: string[];
  gallery: MarketplaceMedia[];
  elements: MarketplaceElement[];
  installs: {
    id: string;
    name: string;
    host?: string | null;
    started: boolean;
    outdated: boolean;
    commit: string;
    project?: string | null;
    project_name?: string | null;
  }[];
  bundle?: { declared: number; elements: MarketplaceElement[]; installs: BundleInstall[] } | null;
  category?: string | null;
  categories?: string[];
  tagline?: string | null;
  features?: string[];
  usage?: string | null;
  requirements?: string[];
  faq?: MarketplaceQuestion[];
  license?: string | null;
  publisher?: MarketplacePublisher | null;
  released?: string | null;
  changelog?: MarketplaceRelease[];
};
export type MarketplaceState = {
  sources: { name: string; url: string; synced_at?: number | null; error?: string | null }[];
  apps: MarketplaceApp[];
};
/** A bundle's dashboard element lands in the Dashboards registry: archived until started, then answering on its host. */
export type DashboardRow = { id: string; host?: string | null; archived_at?: number | null };
// Every catalog read and write is one machine's; `source` is a paired node's petname, or this machine.
export const marketplaceKey = (source?: string) => ["marketplace-state", source ?? ""] as const;
export const marketplaceProjectsKey = (source?: string) =>
  ["marketplace-projects", source ?? ""] as const;
export const marketplaceDashboardsKey = (source?: string) =>
  ["marketplace-dashboards", source ?? ""] as const;
export const marketplacePath = (app: Pick<MarketplaceApp, "marketplace" | "slug">) =>
  `/marketplace/${encodeURIComponent(app.marketplace)}/${encodeURIComponent(app.slug)}`;

export async function marketplaceRequest<T>(
  source: string | undefined,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`${appApiBase(source)}${path}`, {
    method: body === undefined ? "GET" : "POST",
    signal,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok)
    throw new Error(
      typeof data.error === "string" ? data.error : "The marketplace request failed. Try again.",
    );
  return data as T;
}
export const loadMarketplace =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    marketplaceRequest<MarketplaceState>(source, "/marketplace", undefined, signal);
export const loadDashboards =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }) =>
    (
      await marketplaceRequest<{ dashboards: DashboardRow[] }>(
        source,
        "/dashboards",
        undefined,
        signal,
      )
    ).dashboards ?? [];

/** The bundle elements whose ids name a dashboard on the machine — what the Dashboards registry has to be asked about. */
export const hasDashboardElements = (app: Pick<MarketplaceApp, "bundle">) =>
  !!app.bundle?.installs.some((copy) =>
    copy.elements.some((element) => element.kind === "dashboards" && !!element.id),
  );

function currentScheme(protocol?: string): "http:" | "https:" {
  const value = protocol ?? (typeof location !== "undefined" ? location.protocol : undefined);
  return value === "https:" ? "https:" : "http:";
}

/** Where a started copy opens. An installed app's `.adi` host is its own machine's name for it;
 * from here a paired machine's app is reached through the mesh as `<name>.<machine>.n.adi`. */
export function installHref(
  host: string | null | undefined,
  source?: string,
  protocol?: string,
): string | null {
  const name = host?.trim().toLowerCase();
  if (!name) return null;
  const scheme = currentScheme(protocol);
  if (!source) return `${scheme}//${name}`;
  const service = name.endsWith(".adi") ? name.slice(0, -".adi".length) : "";
  return /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(service)
    ? `${scheme}//${service}.${source}.n.adi/`
    : null;
}

export const elementSpec = (element: MarketplaceElement) => {
  const dirs: Record<string, string> = {
    agent: "agents",
    tool: "tools",
    dashboard: "dashboards",
    service: "services",
    embedding: "embeddings",
    trigger: "triggers",
  };
  const kind = dirs[element.kind] ?? element.kind;
  return kind === "project" ? "project" : `${kind}/${element.name}`;
};

// ---- Store presentation helpers (shared with store.adi) ------------------------------------

export const STORE_CATEGORIES = [
  { slug: "ai", title: "AI & Agents" },
  { slug: "automation", title: "Automation" },
  { slug: "business", title: "Business" },
  { slug: "communication", title: "Communication" },
  { slug: "data", title: "Data & Analytics" },
  { slug: "design", title: "Design & Media" },
  { slug: "developer", title: "Developer Tools" },
  { slug: "finance", title: "Finance" },
  { slug: "games", title: "Games" },
  { slug: "news", title: "News & Reading" },
  { slug: "productivity", title: "Productivity" },
  { slug: "security", title: "Security" },
  { slug: "utilities", title: "Utilities" },
] as const;

const STORE_CATEGORY_MAP = new Map<string, string>(
  STORE_CATEGORIES.map((cat) => [cat.slug, cat.title]),
);

export function categoryTitle(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  return (
    STORE_CATEGORY_MAP.get(normalized) ??
    normalized.replace(/(^|[-_])\w/g, (m) => m.replace(/[-_]/, " ").toUpperCase())
  );
}

export function appCategories(app: Pick<MarketplaceApp, "category" | "categories">): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [app.category, ...(app.categories ?? [])]) {
    const slug = raw?.trim().toLowerCase();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}

export function shortCommit(commit: string): string {
  return commit.slice(0, 7);
}

export function githubOf(repo: string): { owner: string; name: string; web: string } | undefined {
  if (!repo.startsWith("https://")) return undefined;
  try {
    const { host, pathname } = new URL(repo);
    const [owner, name] = pathname
      .replace(/\.git$/, "")
      .split("/")
      .filter(Boolean);
    if (host !== "github.com" || !owner || !name) return undefined;
    return { owner, name, web: `https://github.com/${owner}/${name}` };
  } catch {
    return undefined;
  }
}

export function sourceLinks(app: Pick<MarketplaceApp, "repo" | "commit">): {
  tree?: string;
  commit?: string;
} {
  const hub = githubOf(app.repo);
  if (hub) {
    return {
      tree: `${hub.web}/tree/${app.commit}`,
      commit: `${hub.web}/commit/${app.commit}`,
    };
  }
  if (app.repo.startsWith("https://")) {
    return { tree: app.repo.replace(/\.git$/, "") };
  }
  return {};
}

export function repoShort(repo: string): string {
  if (repo.startsWith("https://")) return repo.slice("https://".length).replace(/\.git$/, "");
  if (!repo.startsWith("file://")) return repo;
  const tail = repo
    .slice("file://".length)
    .replace(/\/$/, "")
    .replace(/\.git$/, "")
    .split("/");
  return `…/${tail.slice(-2).join("/")}`;
}

export function publisherOf(
  app: Pick<MarketplaceApp, "publisher" | "repo">,
): { name: string; url?: string } | undefined {
  const own = app.publisher;
  if (own?.name?.trim()) {
    const url = own.url?.trim();
    return { name: own.name.trim(), url: url?.startsWith("https://") ? url : undefined };
  }
  const hub = githubOf(app.repo);
  if (hub) return { name: hub.owner, url: `https://github.com/${hub.owner}` };
  if (!app.repo.startsWith("https://")) return undefined;
  try {
    return { name: new URL(app.repo).host };
  } catch {
    return undefined;
  }
}

const KIND_NOUNS: Record<string, [string, string]> = {
  dashboard: ["dashboard", "dashboards"],
  agent: ["agent", "agents"],
  tool: ["tool", "tools"],
  service: ["service", "services"],
  trigger: ["trigger", "triggers"],
  llm: ["LLM backend", "LLM backends"],
  embedding: ["embedding backend", "embedding backends"],
  mcp: ["MCP server", "MCP servers"],
  template: ["template", "templates"],
  project: ["project", "projects"],
};

export function contentsPhrase(elements: MarketplaceElement[] | undefined): string {
  if (!elements?.length) return "";
  const counts = new Map<string, number>();
  for (const el of elements) {
    const kind = el.kind.trim().toLowerCase().replace(/s$/, "");
    if (!kind || kind === "project") continue;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const [kind, count] of counts) {
    const [singular, plural] = KIND_NOUNS[kind] ?? [kind, `${kind}s`];
    parts.push(count === 1 ? singular : `${count} ${plural}`);
  }
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

export function whatPhrase(
  app: Pick<MarketplaceApp, "tagline" | "elements" | "bundle">,
): string | undefined {
  const own = app.tagline?.trim();
  if (own) return own;
  const els = app.bundle?.elements.length ? app.bundle.elements : app.elements;
  const carried = contentsPhrase(els);
  return carried ? carried.charAt(0).toUpperCase() + carried.slice(1) : undefined;
}

/** Strip a leading `# <name>` heading from the readme so it doesn't duplicate the page `<h1>`. */
export function readmeBody(app: Pick<MarketplaceApp, "name" | "readme">): string | undefined {
  const readme = app.readme?.trim();
  if (!readme) return undefined;
  const [first = "", ...rest] = readme.split("\n");
  const title = /^#\s+(.*?)\s*#*$/.exec(first.trim())?.[1];
  const same = title?.toLowerCase() === app.name.trim().toLowerCase();
  return same ? rest.join("\n").trim() || undefined : readme;
}

export function formatDay(value: string): string {
  const trimmed = value.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return value;
  try {
    return new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(`${trimmed}T00:00:00Z`));
  } catch {
    return value;
  }
}

export function arrivalCopy(elements: MarketplaceElement[] | undefined): string {
  const normalized = (elements ?? []).map((el) => el.kind.trim().toLowerCase().replace(/s$/, ""));
  const out: string[] = [];
  const unknown = normalized.length === 0;
  if (unknown || normalized.includes("dashboard") || normalized.includes("service")) {
    out.push(
      "By default an install also starts what it lands — an app's servers, a hive service — so it is usable straight away. From a terminal, `--no-start` leaves everything inert until you start it.",
    );
  }
  if (normalized.includes("trigger")) {
    out.push("A trigger lands switched off, whatever the repository says.");
  }
  if (["agent", "tool", "llm", "embedding", "mcp"].some((k) => normalized.includes(k))) {
    out.push("An agent, a tool or a backend is only files until something you run calls it.");
  }
  return out.join(" ");
}

export function storeQuestions(app: MarketplaceApp): MarketplaceQuestion[] {
  const own = (app.faq ?? [])
    .filter((entry) => entry.q?.trim() && entry.a?.trim())
    .map((entry) => ({ q: entry.q.trim(), a: entry.a.trim() }));
  const name = app.name.trim();
  const where = `${app.marketplace}/${app.slug}`;
  const terms = app.license?.trim();
  const version = app.version?.trim();
  const els = app.bundle?.elements.length ? app.bundle.elements : app.elements;

  const builtIn: MarketplaceQuestion[] = [
    {
      q: `Is ${name} free?`,
      a:
        "The marketplace charges nothing and has no checkout: installing is a git clone." +
        (terms ? ` ${name} itself is published under ${terms}.` : ""),
    },
    {
      q: "Do I need an account, and where does it run?",
      a: `No account. Nothing is hosted elsewhere: ${name} is cloned onto your own machine and runs there, inside your own ADI.`,
    },
    {
      q: `What does installing ${name} start?`,
      a: [
        "Installing clones the repository at the pinned commit; every file of it can be read first.",
        arrivalCopy(els),
      ]
        .filter(Boolean)
        .join(" "),
    },
    {
      q: "Which version do I get?",
      a:
        `${version ? `Version ${version}, at commit` : "Commit"} \`${shortCommit(app.commit)}\`. ` +
        "Installing clones exactly that commit, so what you read on this page is what arrives. A later push to the repository changes nothing on your machine until you update.",
    },
    {
      q: `How do I update ${name}?`,
      a:
        `Refresh the catalog or run \`adi-mono marketplace sync\`, then update from this page or run \`adi-mono marketplace update ${where}\`. ` +
        "An update moves onto the newly published commit while preserving local changes when possible.",
    },
  ];

  return [...own, ...builtIn];
}

export function relatedApps(
  app: MarketplaceApp,
  all: MarketplaceApp[],
  limit = 4,
): MarketplaceApp[] {
  const ownCats = new Set(appCategories(app));
  const ownTags = new Set((app.keywords ?? []).map((k) => k.toLowerCase()));
  return all
    .filter((other) => !(other.marketplace === app.marketplace && other.slug === app.slug))
    .map((other) => {
      let score = 0;
      for (const cat of appCategories(other)) {
        if (ownCats.has(cat)) score += 3;
      }
      for (const kw of other.keywords ?? []) {
        if (ownTags.has(kw.toLowerCase())) score += 1;
      }
      return { other, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.other);
}
