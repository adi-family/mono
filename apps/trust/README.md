# ADI Trust Center (`trust.withadi.dev`)

Public security, architecture, privacy, compliance, vulnerability disclosure, and release
verification portal for [ADI](https://withadi.dev). Built with Astro and deployed on Cloudflare
Pages with lightweight Pages Functions for live infrastructure checks and gated document requests.

## What lives here

- **Static portal (`src/`)** — Dark-theme UI following [`design/DESIGN.md`](../../design/DESIGN.md)
  and [`design/tokens.css`](../../design/tokens.css).
  - `/` — Main Trust Center: overview, live infrastructure & release verification (including an
    in-browser SHA-256 artifact verifier), data-flow architecture, filterable security controls
    linked directly to `github.com/adi-family/mono`, outbound network & opt-out table, compliance
    and subprocessor disclosures, territorial availability summary, document catalog & access
    request modal, searchable enterprise security FAQ, and vulnerability disclosure policy.
  - `/brief` — Print-ready Security & Architecture Brief (`⌘P` produces a clean enterprise PDF).
  - `/trust.json` — Machine-readable Trust Center manifest for automated vendor risk assessments.
  - `/llms.txt` — Concise plain-text summary for AI assistants and automated reviewers.
- **Public security files (`public/`)**
  - `/.well-known/security.txt` and `/security.txt` — RFC 9116 vulnerability disclosure metadata.
- **Cloudflare Pages Functions (`functions/api/`)**
  - `GET /api/status` — Live edge checks against ADI public services plus the latest published
    release manifest and platform SHA-256 checksums (cached 60s at the edge).
  - `POST /api/access-request` — Validates gated security-pack / NDA document requests and forwards
    them to `TRUST_REQUEST_WEBHOOK_URL` when configured.

## Develop

```bash
cd apps/trust
bun install
bun run dev          # Astro dev server (static site)
bun run typecheck    # astro check
bun run test         # unit tests for data integrity, security.txt, and API handlers
bun run build        # production static build -> dist/
bun run pages:dev    # test static site + Cloudflare Pages Functions together
```

## Deploy

First-time Cloudflare Pages project + `trust.withadi.dev` custom domain setup:

```bash
./scripts/setup-cf.sh
```

Continuous deployment runs via [`.github/workflows/trust.yml`](../../.github/workflows/trust.yml) on
pushes to `main` touching `apps/trust/**`.
