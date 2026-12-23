/**
 * Single source of truth for the ADI Trust Center (trust.withadi.dev).
 *
 * Every security control, outbound endpoint, subprocessor, legal statement, and compliance entry
 * below reflects verified implementation in github.com/adi-family/mono. Never claim certifications
 * or controls that are not genuinely in place; distinguish clearly between `implemented`,
 * `configurable`, and `planned`.
 */

export const REPO_URL = "https://github.com/adi-family/mono";
export const DOCS_URL = "https://docs.withadi.dev";
export const WEBSITE_URL = "https://withadi.dev";
export const TRUST_URL = "https://trust.withadi.dev";
export const RELEASE_MANIFEST_URL =
  "https://github.com/adi-family/mono/releases/latest/download/manifest.json";

export const TRUST_META = {
  company: "With ADI, Inc.",
  product: "ADI",
  domain: "trust.withadi.dev",
  securityEmail: "security@withadi.dev",
  salesEmail: "sales@withadi.dev",
  lastVerifiedDate: "2026-12-23",
  licenseName: "Business Source License 1.1 (BSL 1.1)",
  licenseUrl: `${REPO_URL}/blob/main/LICENSE`,
} as const;

export type ControlDomain =
  "cryptography" | "access-control" | "network-isolation" | "audit-logging" | "supply-chain";

export type ControlStatus = "implemented" | "configurable" | "planned";

export interface SecurityControl {
  id: string;
  domain: ControlDomain;
  domainLabel: string;
  title: string;
  summary: string;
  mechanism: string;
  status: ControlStatus;
  /** Relative path inside github.com/adi-family/mono, verified by unit tests. */
  sourcePath: string;
  docsPath?: string;
}

export const CONTROL_DOMAINS: ReadonlyArray<{ id: ControlDomain | "all"; label: string }> = [
  { id: "all", label: "All controls" },
  { id: "cryptography", label: "Cryptography" },
  { id: "access-control", label: "Access control" },
  { id: "network-isolation", label: "Network & isolation" },
  { id: "audit-logging", label: "Audit & logging" },
  { id: "supply-chain", label: "Supply chain" },
];

export const SECURITY_CONTROLS: ReadonlyArray<SecurityControl> = [
  {
    id: "SEC-01",
    domain: "cryptography",
    domainLabel: "Cryptography",
    title: "Authenticated encryption at rest for secrets",
    summary:
      "API keys and tokens stored in ADI are sealed with XChaCha20-Poly1305 (256-bit OS CSPRNG master key, fresh 192-bit random nonce per write). Each secret binds its `<scope>/<name>` path as Additional Authenticated Data (AAD) so moved or tampered ciphertexts fail decryption.",
    mechanism: "XChaCha20-Poly1305 AEAD · 0600 key file · ADI_SECRETS_KEY_FILE override",
    status: "implemented",
    sourcePath: "crates/adi-secrets/src/crypto.rs",
    docsPath: "/secrets/",
  },
  {
    id: "SEC-02",
    domain: "cryptography",
    domainLabel: "Cryptography",
    title: "End-to-end encrypted peer-to-peer mesh transport",
    summary:
      "Paired ADI nodes communicate over iroh using QUIC with TLS 1.3 and Ed25519 peer identities. Fallback relays forward encrypted QUIC packets only and cannot inspect request paths, headers, or payloads.",
    mechanism: "iroh QUIC · TLS 1.3 · Ed25519 peer auth",
    status: "implemented",
    sourcePath: "crates/adi-mesh/src/relay.rs",
    docsPath: "/mesh/",
  },
  {
    id: "SEC-03",
    domain: "cryptography",
    domainLabel: "Cryptography",
    title: "Sealed-box pull webhook relay",
    summary:
      "Inbound webhooks posted to `*.webhooks.withadi.dev` are sealed immediately to the destination node’s X25519 public key so the relay cannot decrypt its own SQLite queue. Nodes authenticate pulls with a separate Ed25519 signing key, and records are deleted immediately on pull.",
    mechanism: "Ed25519 request signing · X25519 sealed-box · delete-on-pull",
    status: "implemented",
    sourcePath: "crates/adi-relay-server/README.md",
  },
  {
    id: "SEC-04",
    domain: "cryptography",
    domainLabel: "Cryptography",
    title: "OAuth 2.1 remote MCP authorization",
    summary:
      "Remote MCP bridging (`mcp.withadi.dev`) enforces OAuth 2.1 with PKCE S256, RFC 8707 resource indicators, RFC 9207 issuer validation, HMAC-SHA256 signed tokens, rotating refresh tokens, and RFC 7009 token revocation.",
    mechanism: "OAuth 2.1 · PKCE S256 · rotating refresh tokens",
    status: "implemented",
    sourcePath: "apps/mcp-router/src/crypto.ts",
  },
  {
    id: "SEC-05",
    domain: "access-control",
    domainLabel: "Access control",
    title: "Role- and rule-based ACL across all API surfaces",
    summary:
      "Exhaustive permission catalog spanning 26 domains, 95 granular permissions, and 7 built-in presets (`admin`, `operator`, `developer`, `member`, `viewer`, `minimal`). Supports per-peer and per-invite allow/deny rules with `@<resource>` glob scoping and deny-overrides-allow evaluation.",
    mechanism: "26 domains · 95 permissions · deny-overrides-allow",
    status: "implemented",
    sourcePath: "crates/adi-acl/src/lib.rs",
  },
  {
    id: "SEC-06",
    domain: "access-control",
    domainLabel: "Access control",
    title: "Fail-closed route authorization",
    summary:
      "Every HTTP REST, binary, WebSocket, and GraphQL route is mapped to an explicit ACL requirement. Any unmapped route fails closed (`RouteRequirement::Unmapped`) for non-admin peers.",
    mechanism: "Fail-closed default on unmapped routes",
    status: "implemented",
    sourcePath: "crates/adi-acl/src/routes.rs",
  },
  {
    id: "SEC-07",
    domain: "access-control",
    domainLabel: "Access control",
    title: "Two-lock Fleet service access",
    summary:
      "Pairing a remote machine grants access only to `http:app` by default—empty grant lists admit nobody. Reaching any remote Hive service over Fleet requires both an explicit per-peer service grant (`http:<service>`) and the target node’s HTTP password.",
    mechanism: "Default-deny grants + per-node HTTP password",
    status: "implemented",
    sourcePath: "apps/docs/src/content/docs/fleet.mdx",
    docsPath: "/fleet/",
  },
  {
    id: "SEC-08",
    domain: "access-control",
    domainLabel: "Access control",
    title: "Per-agent least-privilege secret injection",
    summary:
      "Secret listings return only names and descriptions—never values. Secrets are decrypted solely into the environment of runs explicitly allowed on that agent’s definition, with project-scoped secrets isolated from other projects.",
    mechanism: "Explicit per-agent allowlist · project-scoped isolation",
    status: "implemented",
    sourcePath: "crates/adi-secrets/src/lib.rs",
    docsPath: "/secrets/",
  },
  {
    id: "SEC-09",
    domain: "network-isolation",
    domainLabel: "Network & isolation",
    title: "Local-first storage and zero inbound firewall ports",
    summary:
      "All transcripts, tasks, knowledge bases, code indexes, SQLite databases, and secrets live under `~/.adi/mono` on the user’s machine. Local services bind to loopback behind `.adi` split-DNS; optional remote features dial outbound only.",
    mechanism: "Loopback binding · ~/.adi/mono local state · outbound-only",
    status: "implemented",
    sourcePath: "apps/docs/src/content/docs/network.mdx",
    docsPath: "/network/",
  },
  {
    id: "SEC-10",
    domain: "network-isolation",
    domainLabel: "Network & isolation",
    title: "Zero-copy edge routers for MCP and chat channels",
    summary:
      "`mcp.withadi.dev` and `hooks.withadi.dev` hold only routing/OAuth state and forward payloads in memory over outbound node WebSockets without storing notes, tasks, or transcripts. Channel webhooks verify provider signatures (`X-Slack-Signature`, Telegram secret token) before routing.",
    mechanism: "In-memory WebSocket relay · webhook signature verification",
    status: "implemented",
    sourcePath: "apps/mcp-router/README.md",
  },
  {
    id: "SEC-11",
    domain: "network-isolation",
    domainLabel: "Network & isolation",
    title: "Self-hostable relays and offline/opt-out switches",
    summary:
      "Every optional ADI-hosted network hop can be disabled or self-hosted: run your own `iroh-relay` via `mesh.toml`, self-host `adi-relay-server` in `self-host` mode with `authorized_keys`, disable update polling (`adi-mono update disable`), and switch off telemetry (`DO_NOT_TRACK=1`).",
    mechanism: "Self-host mode · mesh.toml relays · DO_NOT_TRACK=1",
    status: "configurable",
    sourcePath: "crates/adi-relay-server/src/config.rs",
    docsPath: "/network/",
  },
  {
    id: "SEC-12",
    domain: "network-isolation",
    domainLabel: "Network & isolation",
    title: "Direct model provider billing and traffic path",
    summary:
      "LLM inference traffic travels directly from your machine to your chosen provider (Anthropic, OpenAI, Gemini, Moonshot, z.ai, or local Ollama) under your own credentials. ADI does not proxy or retain LLM prompts or completions.",
    mechanism: "Direct client-to-provider API calls · BYOK",
    status: "implemented",
    sourcePath: "apps/docs/src/content/docs/models.mdx",
    docsPath: "/models/",
  },
  {
    id: "SEC-13",
    domain: "audit-logging",
    domainLabel: "Audit & logging",
    title: "Unified local access and CLI audit log with secret redaction",
    summary:
      "Every `adi-hive` HTTP request, `adi-app` API call, and `adi-mono` CLI execution is logged locally to daily-rotated JSONL (`~/.adi/mono/access-log/access-YYYY-MM-DD.jsonl`) with automatic redaction of sensitive query parameters (`token`, `secret`, `api_key`, `password`) and CLI secret arguments.",
    mechanism: "Daily JSONL audit log · automatic credential redaction",
    status: "implemented",
    sourcePath: "observability/README.md",
  },
  {
    id: "SEC-14",
    domain: "audit-logging",
    domainLabel: "Audit & logging",
    title: "Strict fixed-schema telemetry with one-command forget",
    summary:
      "Optional usage events (`relay.withadi.dev/v1/app`) emit only 8 fixed lifecycle event types carrying version, OS, architecture, and a random local install ID—never prompts, tasks, files, paths, secrets, or costs. `adi-mono analytics forget` disables reporting and deletes the local ID.",
    mechanism: "8 fixed event types · DO_NOT_TRACK=1 · analytics forget",
    status: "implemented",
    sourcePath: "crates/adi-config/src/analytics.rs",
    docsPath: "/network/",
  },
  {
    id: "SEC-15",
    domain: "supply-chain",
    domainLabel: "Supply chain",
    title: "Signed and Apple-notarized macOS releases",
    summary:
      "macOS universal app bundles are Developer ID code-signed and submitted to Apple notarization during CI before release artifacts are published, ensuring Gatekeeper verification on every machine.",
    mechanism: "Developer ID codesign · Apple notarization · Gatekeeper",
    status: "implemented",
    sourcePath: ".github/workflows/release.yml",
  },
  {
    id: "SEC-16",
    domain: "supply-chain",
    domainLabel: "Supply chain",
    title: "SHA-256 release manifest verification prior to install",
    summary:
      "Every platform artifact (`macos`, `linux-x86_64`, `windows-x86_64`) publishes a 64-character hex SHA-256 digest in `manifest.json`. `adi-update` verifies the downloaded bytes against the manifest digest before mounting, unpacking, or running anything.",
    mechanism: "SHA-256 digest verification in adi-update",
    status: "implemented",
    sourcePath: "crates/adi-update/src/manifest.rs",
  },
  {
    id: "SEC-17",
    domain: "supply-chain",
    domainLabel: "Supply chain",
    title: "Source-available, auditable monorepo",
    summary:
      "The entire ADI runtime, CLI, ACL engine, encryption code, update engine, and Cloudflare edge routers are inspectable in `github.com/adi-family/mono` so security teams can audit exact behavior rather than relying on opaque binaries.",
    mechanism: "Public source tree · BSL 1.1 · reproducible checks",
    status: "implemented",
    sourcePath: "README.md",
  },
  {
    id: "SEC-18",
    domain: "supply-chain",
    domainLabel: "Supply chain",
    title: "Formal third-party penetration test & SOC 2 Type I attestation",
    summary:
      "Scheduled for ADI’s hosted enterprise relays and routers as enterprise adoption scales. Self-hosted ADI deployments operate wholly inside the customer’s existing security and compliance boundary today.",
    mechanism: "External audit roadmap for hosted enterprise plane",
    status: "planned",
    sourcePath: "crates/adi-relay-server/deploy/relay-enterprise.toml.tmpl",
  },
];

export interface OutboundConnection {
  service: string;
  host: string;
  defaultOn: "Yes" | "Yes, once" | "No (opt-in)" | "Enterprise only";
  dataSent: string;
  offSwitch: string;
}

export const OUTBOUND_CONNECTIONS: ReadonlyArray<OutboundConnection> = [
  {
    service: "Release update check",
    host: "github.com/adi-family/mono/releases/latest/download/manifest.json",
    defaultOn: "Yes",
    dataSent: "Static HTTP GET for release version & SHA-256 manifest (every 6h)",
    offSwitch: "adi-mono update disable",
  },
  {
    service: "Usage events",
    host: "relay.withadi.dev/v1/app",
    defaultOn: "Yes",
    dataSent: "8 lifecycle event names, ADI version, OS/arch, random install ID (no content)",
    offSwitch: "DO_NOT_TRACK=1 or adi-mono analytics forget",
  },
  {
    service: "Local embedding model",
    host: "huggingface.co",
    defaultOn: "Yes, once",
    dataSent: "One-time download of jina-embeddings-v2-base-code weights for local inference",
    offSwitch: "adi-mono embeddings settings --assign indexer=hash --assign knowledge=hash",
  },
  {
    service: "Mesh fallback relay",
    host: "mad.mono-relay.withadi.dev · iad.mono-relay.withadi.dev",
    defaultOn: "No (opt-in)",
    dataSent: "End-to-end encrypted QUIC ciphertext between your paired Fleet nodes",
    offSwitch: "adi-mono mesh disable (or set custom relays in mesh.toml)",
  },
  {
    service: "Inbound webhook relay",
    host: "eu.webhooks.withadi.dev · us.webhooks.withadi.dev",
    defaultOn: "No (opt-in)",
    dataSent: "Ed25519-signed long-poll; queued webhook payloads are X25519 sealed-box encrypted",
    offSwitch: "Do not register relay endpoints, or self-host adi-relay-server",
  },
  {
    service: "Remote MCP bridge",
    host: "mcp.withadi.dev",
    defaultOn: "No (opt-in)",
    dataSent:
      "Zero-copy in-memory MCP JSON-RPC over outbound node WebSocket; OAuth 2.1 metadata in D1",
    offSwitch: "Do not connect remote MCP clients",
  },
  {
    service: "Chat channel router",
    host: "hooks.withadi.dev",
    defaultOn: "No (opt-in)",
    dataSent: "Signed Telegram/Slack events routed over outbound node WebSocket",
    offSwitch: "Do not link Telegram/Slack channels",
  },
  {
    service: "OAuth secret broker",
    host: "oauth-router.withadi.dev",
    defaultOn: "No (opt-in)",
    dataSent: "OAuth code exchange and refresh token renewals for Google/GitHub secrets",
    offSwitch: "Enter API keys/tokens directly instead of OAuth secret source",
  },
  {
    service: "Enterprise licence check",
    host: "licence.withadi.dev",
    defaultOn: "Enterprise only",
    dataSent: "Deployment ID and issued auth header when configured in update/config.toml",
    offSwitch: "Point manifest_url back to GitHub or a private update mirror",
  },
  {
    service: "Model providers (BYOK)",
    host: "api.anthropic.com · api.openai.com · generativelanguage.googleapis.com · local Ollama",
    defaultOn: "Yes",
    dataSent: "Prompts & tool output sent directly under your own provider account/keys",
    offSwitch: "Configure local Ollama backend for on-device models",
  },
];

export type ComplianceState = "active" | "aligned" | "planned";

export interface ComplianceItem {
  id: string;
  framework: string;
  status: ComplianceState;
  statusLabel: string;
  scope: string;
  notes: string;
}

export const COMPLIANCE_ITEMS: ReadonlyArray<ComplianceItem> = [
  {
    id: "local-first",
    framework: "Local-first data residency",
    status: "active",
    statusLabel: "Active by architecture",
    scope: "Core ADI runtime, agents, knowledge, tasks, secrets, databases",
    notes:
      "All workspace state remains on customer-controlled hardware under `~/.adi/mono`. Data residency follows the host machine automatically.",
  },
  {
    id: "gdpr",
    framework: "GDPR data minimization",
    status: "aligned",
    statusLabel: "Aligned · DPA available",
    scope: "Core runtime + optional EU/US hosted edge services",
    notes:
      "Minimal telemetry with `DO_NOT_TRACK=1` and `analytics forget`; EU relay endpoints (`mad.mono-relay.withadi.dev`, `eu.webhooks.withadi.dev`); Data Processing Addendum available for enterprise customers.",
  },
  {
    id: "sanctions",
    framework: "Export controls & OFAC/BIS/EU screening",
    status: "active",
    statusLabel: "Active",
    scope: "Commercial & enterprise distribution",
    notes:
      "Published binding sanctions clause and audited jurisdiction dataset (`legal/terms-of-use.gen.md`), plus person-level OFAC SDN screening before enterprise sales.",
  },
  {
    id: "bsl",
    framework: "Commercial licensing (BSL 1.1)",
    status: "active",
    statusLabel: "Active",
    scope: "All ADI monorepo software",
    notes:
      "Free for personal, educational, research, and non-commercial use. Commercial business use and Startup Program licensing managed by With ADI, Inc.",
  },
  {
    id: "soc2",
    framework: "SOC 2 Type I / II",
    status: "planned",
    statusLabel: "On roadmap",
    scope: "Hosted enterprise relays & routers (`*.withadi.dev`)",
    notes:
      "Formal SOC 2 attestation is planned for hosted enterprise infrastructure. Self-hosted ADI deployments operate entirely within the customer’s existing SOC 2 boundary.",
  },
  {
    id: "iso27001",
    framework: "ISO/IEC 27001",
    status: "planned",
    statusLabel: "On roadmap",
    scope: "With ADI, Inc. ISMS & hosted plane",
    notes:
      "Security controls are mapped against ISO 27001 domains; formal external certification is scheduled for a future enterprise milestone.",
  },
];

export interface Subprocessor {
  name: string;
  role: string;
  services: string;
  regions: string;
  requiredForLocal: string;
}

export const SUBPROCESSORS: ReadonlyArray<Subprocessor> = [
  {
    name: "Cloudflare, Inc.",
    role: "Edge compute, DNS, Workers, Durable Objects, D1, Pages",
    services:
      "docs.withadi.dev, trust.withadi.dev, mcp.withadi.dev, hooks.withadi.dev, oauth-router.withadi.dev",
    regions: "Global edge network",
    requiredForLocal: "No — opt-in routers only",
  },
  {
    name: "GitHub, Inc. (Microsoft)",
    role: "Source hosting, CI/CD release pipeline, static release manifest distribution",
    services: "github.com/adi-family/mono, release artifacts & manifest.json",
    regions: "United States / Global CDN",
    requiredForLocal: "Only if auto-updates are enabled",
  },
  {
    name: "Hetzner Online GmbH / AWS",
    role: "Optional fallback mesh relays, pull-based webhook relays, usage collector",
    services: "mad/iad.mono-relay.withadi.dev, eu/us.webhooks.withadi.dev, relay.withadi.dev",
    regions: "EU (Frankfurt/Germany) & US (N. Virginia)",
    requiredForLocal: "No — opt-in or self-hostable",
  },
  {
    name: "Apple Inc.",
    role: "macOS Developer ID code signing & notarization",
    services: "macOS universal DMG distribution verification",
    regions: "United States / Global",
    requiredForLocal: "macOS installation verification only",
  },
];

export interface TerritorySummary {
  jurisdiction: string;
  tier: string;
  status: "settled" | "open question";
  reviewed: string;
  authority: string;
}

/**
 * Mirrors legal/src/jurisdictions.ts (informational summary; binding authority clause governs).
 */
export const TERRITORY_AVAILABILITY: ReadonlyArray<TerritorySummary> = [
  {
    jurisdiction: "Cuba",
    tier: "Comprehensive embargo",
    status: "settled",
    reviewed: "2026-08-22",
    authority: "OFAC 31 CFR Part 515",
  },
  {
    jurisdiction: "Iran",
    tier: "Comprehensive embargo",
    status: "settled",
    reviewed: "2026-08-22",
    authority: "OFAC 31 CFR Part 560",
  },
  {
    jurisdiction: "North Korea",
    tier: "Comprehensive embargo",
    status: "settled",
    reviewed: "2026-08-22",
    authority: "OFAC 31 CFR Part 510",
  },
  {
    jurisdiction: "Syria",
    tier: "Comprehensive embargo (conservative hold)",
    status: "open question",
    reviewed: "2026-08-22",
    authority: "OFAC programme index review pending",
  },
  {
    jurisdiction: "Belarus",
    tier: "Product category prohibited",
    status: "open question",
    reviewed: "2026-08-22",
    authority: "BIS 15 CFR 746.8(a)(8)",
  },
  {
    jurisdiction: "Russia",
    tier: "Product category prohibited",
    status: "open question",
    reviewed: "2026-08-22",
    authority: "OFAC E.O. 14071 · BIS 15 CFR 746.8 · EU 833/2014",
  },
  {
    jurisdiction: "Ukraine",
    tier: "Available — 3 occupied-region carve-outs",
    status: "settled",
    reviewed: "2026-08-22",
    authority: "OFAC E.O. 13685 & E.O. 14065",
  },
];

export interface TrustDocument {
  id: string;
  title: string;
  category: "Architecture" | "Compliance" | "Legal" | "Verification" | "Enterprise";
  access: "public" | "gated";
  format: string;
  description: string;
  href?: string;
}

export const TRUST_DOCUMENTS: ReadonlyArray<TrustDocument> = [
  {
    id: "security-brief",
    title: "ADI Security & Architecture Brief",
    category: "Architecture",
    access: "public",
    format: "Web / Print PDF",
    description:
      "Print-ready technical overview covering local-first isolation, XChaCha20-Poly1305 secrets, 95-permission ACL, iroh mesh, and self-hosted relays.",
    href: "/brief",
  },
  {
    id: "network-disclosure",
    title: "Outbound Network & Telemetry Disclosure",
    category: "Architecture",
    access: "public",
    format: "Docs",
    description:
      "Exact list of every outbound endpoint ADI can contact, what payloads leave the host, and the exact switch to disable each one.",
    href: `${DOCS_URL}/network/`,
  },
  {
    id: "trust-manifest-json",
    title: "Machine-Readable Trust Manifest",
    category: "Verification",
    access: "public",
    format: "JSON",
    description:
      "Structured JSON inventory of ADI’s security controls, outbound hosts, subprocessors, compliance status, and VDP metadata.",
    href: "/trust.json",
  },
  {
    id: "llms-txt",
    title: "Plain-Text Trust Summary (llms.txt)",
    category: "Verification",
    access: "public",
    format: "TXT",
    description:
      "Concise plain-text summary designed for automated vendor-risk workflows and security review assistants.",
    href: "/llms.txt",
  },
  {
    id: "license-bsl",
    title: "Business Source License 1.1",
    category: "Legal",
    access: "public",
    format: "Markdown",
    description:
      "Governing software license for ADI: free non-commercial use, commercial licensing and Startup Program terms.",
    href: `${REPO_URL}/blob/main/LICENSE`,
  },
  {
    id: "terms-territories",
    title: "Terms of Use & Territory Sanctions Dataset (Draft)",
    category: "Legal",
    access: "public",
    format: "Markdown",
    description:
      "Binding OFAC/BIS/EU sanctions clause and audited informational jurisdiction table generated from `legal/src/jurisdictions.ts`.",
    href: `${REPO_URL}/blob/main/legal/terms-of-use.gen.md`,
  },
  {
    id: "sig-caiq",
    title: "Enterprise Security Questionnaire (SIG Lite / CAIQ)",
    category: "Enterprise",
    access: "gated",
    format: "Spreadsheet / PDF",
    description:
      "Pre-filled enterprise vendor security questionnaire covering self-hosted deployment and optional hosted edge services.",
  },
  {
    id: "dpa-enterprise",
    title: "Data Processing Addendum (DPA) & Commercial Terms",
    category: "Compliance",
    access: "gated",
    format: "PDF",
    description:
      "Standard GDPR Data Processing Addendum and commercial BSL 1.1 enterprise license agreement from With ADI, Inc.",
  },
  {
    id: "self-hosted-enterprise-guide",
    title: "Enterprise Self-Hosted Relay & Licence Deployment Pack",
    category: "Enterprise",
    access: "gated",
    format: "Bundle",
    description:
      "Reference architecture and deployment templates for air-gapped networks, private update mirrors, and customer-hosted `adi-relay-server` / `iroh-relay`.",
  },
  {
    id: "security-review-nda",
    title: "Architecture Threat Model & Security Review Summary",
    category: "Enterprise",
    access: "gated",
    format: "PDF (under NDA)",
    description:
      "Detailed threat model across `adi-hive`, `adi-acl`, `adi-secrets`, `adi-mesh`, and edge routers shared under mutual NDA.",
  },
];

export interface FaqItem {
  id: string;
  category: "Data & privacy" | "Architecture" | "Access & audit" | "Enterprise & legal";
  question: string;
  answer: string;
}

export const SECURITY_FAQ: ReadonlyArray<FaqItem> = [
  {
    id: "train-on-data",
    category: "Data & privacy",
    question: "Does ADI train AI models on our code, prompts, or transcripts?",
    answer:
      "No. ADI runs locally on your machine and does not receive, store, or proxy your prompts, code, knowledge bases, or agent transcripts. Model calls go directly from your host to the LLM provider you configure under your own API keys and enterprise terms (or to local Ollama models).",
  },
  {
    id: "secrets-storage",
    category: "Architecture",
    question: "How are API keys and secrets protected on disk?",
    answer:
      "Secrets are encrypted at rest under `~/.adi/mono/secrets/` using XChaCha20-Poly1305 AEAD with a 256-bit OS CSPRNG key and a fresh 192-bit random nonce per write. Each secret binds its `<scope>/<name>` path as AAD. The master key file is created with `0600` permissions and can be moved off synced disks using `ADI_SECRETS_KEY_FILE`.",
  },
  {
    id: "air-gapped",
    category: "Architecture",
    question: "Can we run ADI without ADI-hosted relays, telemetry, or update polling?",
    answer:
      "Yes. Disable background update checks (`adi-mono update disable`), disable usage events (`DO_NOT_TRACK=1` or `adi-mono analytics forget`), assign embeddings to local `ollama` or `hash`, and either leave Mesh/Relays disabled or point `mesh.toml` and `adi-relay-server` at your own self-hosted infrastructure.",
  },
  {
    id: "relay-visibility",
    category: "Architecture",
    question: "What can ADI’s hosted mesh relays and webhook relays see?",
    answer:
      "Mesh fallback relays (`mad/iad.mono-relay.withadi.dev`) forward QUIC packets encrypted end-to-end with TLS 1.3 between your paired nodes; they see endpoint connectivity metadata and volume, never plaintext HTTP or payloads. Webhook relays (`*.webhooks.withadi.dev`) seal inbound webhook payloads immediately to your node’s X25519 public key and delete records as soon as your node pulls them.",
  },
  {
    id: "acl-enforcement",
    category: "Access & audit",
    question: "How does ADI restrict permissions when sharing a node across a team?",
    answer:
      "ADI enforces a centralized ACL engine (`crates/adi-acl`) with 95 permissions across 26 domains and 7 built-in presets (`admin`, `operator`, `developer`, `member`, `viewer`, `minimal`). Rules support `@<resource>` glob scoping, deny always overrides allow, and unmapped routes fail closed for non-admin peers. Fleet HTTP access additionally requires both a service grant and the node password.",
  },
  {
    id: "audit-logs",
    category: "Access & audit",
    question: "What audit logging is available for compliance and incident investigation?",
    answer:
      "Every `adi-hive` proxy request, `adi-app` API call, and `adi-mono` CLI invocation is recorded locally in daily-rotated VictoriaLogs-compatible JSONL (`~/.adi/mono/access-log/access-YYYY-MM-DD.jsonl`) with sensitive query parameters and secret values automatically redacted. Teams can ship these logs to local VictoriaLogs/Grafana or their existing SIEM.",
  },
  {
    id: "release-integrity",
    category: "Architecture",
    question: "How can we verify downloaded ADI binaries and desktop updates?",
    answer:
      "macOS universal DMGs are Developer ID code-signed and Apple notarized (verifiable via `codesign --verify` and `spctl --assess`). Every platform release (`macos`, `linux-x86_64`, `windows-x86_64`) ships a 64-character SHA-256 checksum in `manifest.json`, automatically checked by `adi-update` and verifiable locally with our in-browser SHA-256 tool above.",
  },
  {
    id: "telemetry-contents",
    category: "Data & privacy",
    question: "Exactly what telemetry does ADI send by default?",
    answer:
      "By default, ADI sends 8 fixed lifecycle events (`app_first_launch`, `onboarding_completed`, `agent_run_started`, `agent_run_finished`, `app_daily_active`, `dashboard_created`, `store_item_installed`, `fleet_invite_created`) to `relay.withadi.dev/v1/app` with ADI version, OS, architecture, and a random install ID. No prompts, file paths, secrets, tasks, or costs are included. Set `DO_NOT_TRACK=1` or run `adi-mono analytics forget` to turn it off completely.",
  },
  {
    id: "soc2-timeline",
    category: "Enterprise & legal",
    question: "Is ADI SOC 2 Type II certified?",
    answer:
      "Not yet. Because core ADI is self-hosted on your own machines, your prompts, files, and secrets remain inside your own existing SOC 2 / ISO 27001 boundary today. Formal SOC 2 attestation for ADI’s optional hosted enterprise relays and routers is on our roadmap; in the meantime, we provide our full architecture brief, open source auditability, and enterprise security review under NDA.",
  },
  {
    id: "commercial-license",
    category: "Enterprise & legal",
    question: "What license applies to commercial and enterprise teams?",
    answer:
      "ADI is distributed under the Business Source License 1.1 (BSL 1.1) by With ADI, Inc. Personal, educational, research, and non-commercial use is free. Businesses require a commercial license (or an approved Startup Program license at withadi.dev/startups). Contact sales@withadi.dev for commercial terms and enterprise DPAs.",
  },
];

export const VDP_POLICY = {
  contactEmail: "security@withadi.dev",
  securityTxtUrl: `${TRUST_URL}/.well-known/security.txt`,
  acknowledgmentSla: "2 business days",
  triageSla: "5 business days",
  rewardPolicy:
    "Coordinated Vulnerability Disclosure Program (VDP) — no standing cash bug bounty is currently offered. We provide safe harbor, transparent remediation updates, and optional public credit upon fix.",
  safeHarbor:
    "Good-faith security research conducted in accordance with this policy—without accessing or modifying other users’ data, degrading service availability, or performing social engineering—is authorized. With ADI, Inc. will not pursue legal action against researchers who report vulnerabilities privately and allow reasonable time for remediation before public disclosure.",
  inScope: [
    "ADI desktop & CLI binaries (`adi-app`, `adi-hive`, `adi-mono`, `adi-dns`, `adi-mesh`, `adi-update`)",
    "Cryptographic & authorization crates (`adi-secrets`, `adi-acl`, `adi-relay`, `adi-relay-server`)",
    "Hosted edge routers (`mcp.withadi.dev`, `hooks.withadi.dev`, `oauth-router.withadi.dev`, `*.webhooks.withadi.dev`)",
    "Public web properties (`trust.withadi.dev`, `docs.withadi.dev`, `withadi.dev`)",
  ],
  outOfScope: [
    "Denial-of-service (DoS/DDoS), volumetric flooding, or automated scanning that degrades availability",
    "Social engineering, phishing, or physical attacks against personnel or infrastructure",
    "Vulnerabilities in third-party LLM providers or user-configured local tools outside ADI’s codebase",
    "Missing best-practice headers without a demonstrable security impact",
  ],
} as const;

export const LIVE_ENDPOINTS = [
  {
    id: "docs",
    name: "Documentation",
    host: "docs.withadi.dev",
    url: "https://docs.withadi.dev/",
    role: "Public documentation & network disclosures",
  },
  {
    id: "channel-router",
    name: "Channel router",
    host: "hooks.withadi.dev",
    url: "https://hooks.withadi.dev/health",
    role: "Opt-in Telegram & Slack webhook bridge",
  },
  {
    id: "mcp-router",
    name: "MCP OAuth 2.1 router",
    host: "mcp.withadi.dev",
    url: "https://mcp.withadi.dev/.well-known/oauth-authorization-server",
    role: "Opt-in zero-copy remote MCP gateway",
  },
  {
    id: "oauth-router",
    name: "OAuth secret broker",
    host: "oauth-router.withadi.dev",
    url: "https://oauth-router.withadi.dev/",
    role: "Opt-in Google/GitHub OAuth token exchange",
  },
  {
    id: "release-manifest",
    name: "Release manifest",
    host: "github.com/adi-family/mono",
    url: RELEASE_MANIFEST_URL,
    role: "Signed release versions & SHA-256 checksums",
  },
] as const;

export function buildTrustManifest() {
  return {
    schema_version: "1.0",
    generated_for: TRUST_URL,
    ...TRUST_META,
    posture_summary: {
      architecture: "local-first",
      customer_data_stored_on_adi_servers_bytes: 0,
      secrets_cipher: "XChaCha20-Poly1305",
      acl_domains: 26,
      acl_permissions: 95,
      acl_presets: 7,
      mesh_transport: "iroh QUIC + TLS 1.3 + Ed25519",
      webhook_relay_encryption: "X25519 sealed-box + Ed25519 request signing",
      telemetry_opt_out: [
        "DO_NOT_TRACK=1",
        "adi-mono analytics disable",
        "adi-mono analytics forget",
      ],
    },
    controls: SECURITY_CONTROLS,
    outbound_connections: OUTBOUND_CONNECTIONS,
    compliance: COMPLIANCE_ITEMS,
    subprocessors: SUBPROCESSORS,
    territory_availability: {
      status: "informational-draft",
      binding_rule:
        "ADI is not available in jurisdictions subject to comprehensive OFAC sanctions or where provision of the software is otherwise prohibited; OFAC SDN person-level screening applies everywhere.",
      entries: TERRITORY_AVAILABILITY,
    },
    documents: TRUST_DOCUMENTS,
    vulnerability_disclosure: VDP_POLICY,
    faq: SECURITY_FAQ,
  };
}
