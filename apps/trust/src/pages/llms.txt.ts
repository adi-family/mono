import type { APIRoute } from "astro";
import {
  COMPLIANCE_ITEMS,
  DOCS_URL,
  OUTBOUND_CONNECTIONS,
  REPO_URL,
  SECURITY_CONTROLS,
  SUBPROCESSORS,
  TRUST_META,
  TRUST_URL,
  VDP_POLICY,
} from "../data/trust";

export const GET: APIRoute = () => {
  const lines: string[] = [
    `# ${TRUST_META.product} Trust Center (${TRUST_URL})`,
    "",
    `Entity: ${TRUST_META.company}`,
    `Source repository: ${REPO_URL}`,
    `Documentation: ${DOCS_URL}`,
    `Security contact: ${VDP_POLICY.contactEmail}`,
    `Commercial / DPA contact: ${TRUST_META.salesEmail}`,
    `License: ${TRUST_META.licenseName}`,
    `Last verified against source: ${TRUST_META.lastVerifiedDate}`,
    `Machine-readable JSON: ${TRUST_URL}/trust.json`,
    `RFC 9116 security.txt: ${VDP_POLICY.securityTxtUrl}`,
    "",
    "## Architecture Summary",
    "- Local-first AI agent runtime. All prompts, transcripts, files, knowledge, tasks, SQLite databases, and encrypted secrets reside under ~/.adi/mono on customer hardware.",
    "- Zero bytes of workspace data are stored on ADI servers.",
    "- Secrets encrypted at rest with XChaCha20-Poly1305 (256-bit key, 192-bit nonce, <scope>/<name> AAD) under 0600 ~/.adi/mono/secrets/.master-key (relocatable via ADI_SECRETS_KEY_FILE).",
    "- Role- and rule-based ACL across 26 domains, 95 permissions, 7 presets, deny-overrides-allow, fail-closed unmapped routes.",
    "- Optional peer-to-peer Fleet/Mesh over iroh (QUIC + TLS 1.3 + Ed25519), two-lock HTTP service access (default-deny grants + node password), self-hostable fallback relays.",
    "- Optional pull-based webhook relay seals payloads to node X25519 public key and deletes on pull.",
    "- Direct BYOK model provider calls (Anthropic, OpenAI, Gemini, Moonshot, z.ai, or local Ollama).",
    "",
    "## Security Controls",
    ...SECURITY_CONTROLS.map(
      (c) =>
        `- [${c.id}] (${c.status}) ${c.title}: ${c.mechanism} — ${REPO_URL}/blob/main/${c.sourcePath}`,
    ),
    "",
    "## Outbound Network Connections",
    ...OUTBOUND_CONNECTIONS.map(
      (conn) => `- ${conn.service} (${conn.defaultOn}) -> ${conn.host} | Off: ${conn.offSwitch}`,
    ),
    "",
    "## Compliance Posture",
    ...COMPLIANCE_ITEMS.map((c) => `- ${c.framework}: ${c.statusLabel} (${c.scope})`),
    "",
    "## Subprocessors (Optional Hosted Plane & Distribution)",
    ...SUBPROCESSORS.map(
      (s) => `- ${s.name}: ${s.role} [${s.regions}] — Local-only: ${s.requiredForLocal}`,
    ),
    "",
    "## Vulnerability Disclosure",
    `- Contact: ${VDP_POLICY.contactEmail}`,
    `- SLA: Acknowledgment within ${VDP_POLICY.acknowledgmentSla}; triage within ${VDP_POLICY.triageSla}.`,
    `- Reward model: ${VDP_POLICY.rewardPolicy}`,
    `- Safe harbor: ${VDP_POLICY.safeHarbor}`,
    "",
  ];

  return new Response(lines.join("\n"), {
    headers: {
      "content-type": "text/plain; charset=utf-8",
    },
  });
};
