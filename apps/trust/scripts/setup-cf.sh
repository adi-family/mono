#!/usr/bin/env bash
#
# Stand the ADI Trust Center up on Cloudflare Pages from nothing. Modeled directly on
# apps/docs/scripts/setup-cf.sh.
#
# Idempotent: creates the `adi-trust` Pages project if needed, builds and deploys `dist/`
# (including `functions/api/*`), attaches `trust.withadi.dev`, and ensures the proxied CNAME
# record exists on the `withadi.dev` zone.
#
# Auth: CLOUDFLARE_API_TOKEN from `adi-mono secrets read CLOUDFLARE_API_TOKEN`.
#
# Usage:
#   ./scripts/setup-cf.sh
#   CLOUDFLARE_ACCOUNT_ID=… ./scripts/setup-cf.sh
#
set -euo pipefail

PROJECT="adi-trust"
DOMAIN="trust.withadi.dev"
PRODUCTION_BRANCH="main"
API="https://api.cloudflare.com/client/v4"

cd "$(dirname "$0")/.."

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) sed -n '2,/^set -euo/p' "$0" | grep '^#' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

die() { echo "error: $*" >&2; exit 1; }
step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

TOKEN="${CLOUDFLARE_API_TOKEN:-}"
if [ -z "$TOKEN" ]; then
  TOKEN="$(adi-mono secrets read CLOUDFLARE_API_TOKEN 2>/dev/null || adi-mono secrets read CF_TOKEN_WITHADI 2>/dev/null || true)"
fi
if [ -z "$TOKEN" ]; then
  cat <<MSG
CLOUDFLARE_API_TOKEN is not set — nothing to do yet.

Set it with:
  adi-mono secrets set CLOUDFLARE_API_TOKEN

Required scopes:
  Account > Cloudflare Pages > Edit
  Zone > Zone > Read        (on withadi.dev)
  Zone > DNS > Edit         (on withadi.dev)

Re-run this script once it's set.
MSG
  exit 0
fi
export CLOUDFLARE_API_TOKEN="$TOKEN"

cf() {
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -X "$method" "$API$path" -H "authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-H "content-type: application/json" -d "$body")
  local out; out="$(curl "${args[@]}")" || die "$method $path: curl failed"
  if [ "$(jq -r '.success' <<<"$out")" != "true" ]; then
    echo "$out" | jq -r '.errors[]? | "  cloudflare: [\(.code)] \(.message)"' >&2
    die "$method $path failed"
  fi
  jq -c '.result' <<<"$out"
}

cf_exists() {
  local out
  out="$(curl -sS -X GET "$API$1" -H "authorization: Bearer $TOKEN")" || return 1
  [ "$(jq -r '.success' <<<"$out")" = "true" ]
}

step "Checking credentials"
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  accounts="$(cf GET /accounts)"
  [ "$(jq 'length' <<<"$accounts")" = "1" ] ||
    die "this token sees $(jq 'length' <<<"$accounts") accounts; set CLOUDFLARE_ACCOUNT_ID"
  CLOUDFLARE_ACCOUNT_ID="$(jq -r '.[0].id' <<<"$accounts")"
fi
cf GET "/accounts/$CLOUDFLARE_ACCOUNT_ID" >/dev/null
echo "credentials ok, account $CLOUDFLARE_ACCOUNT_ID"

zone="$(cf GET "/zones?name=${DOMAIN#*.}")"
ZONE_ID="$(jq -r '.[0].id // ""' <<<"$zone")"

step "Pages project: $PROJECT"
if cf_exists "/accounts/$CLOUDFLARE_ACCOUNT_ID/pages/projects/$PROJECT"; then
  echo "already exists"
else
  npx wrangler pages project create "$PROJECT" --production-branch "$PRODUCTION_BRANCH"
fi

step "Build & test"
bun install
bun run test
bun run build

step "Deploy"
npx wrangler pages deploy dist --project-name "$PROJECT" --branch "$PRODUCTION_BRANCH" --commit-dirty=true

step "Custom domain: $DOMAIN"
DOMAINS_PATH="/accounts/$CLOUDFLARE_ACCOUNT_ID/pages/projects/$PROJECT/domains"
if cf GET "$DOMAINS_PATH" | jq -e --arg d "$DOMAIN" 'any(.[]; .name == $d)' >/dev/null; then
  echo "already attached"
else
  cf POST "$DOMAINS_PATH" "$(jq -nc --arg name "$DOMAIN" '{name: $name}')" >/dev/null
  echo "attached"
fi
domain_json="$(cf GET "$DOMAINS_PATH" | jq -c --arg d "$DOMAIN" '.[] | select(.name == $d)')"
domain_status="$(jq -r '.status' <<<"$domain_json")"
echo "  status $domain_status"

if [ "$domain_status" != "active" ] && [ -n "$ZONE_ID" ]; then
  step "DNS: $DOMAIN -> $PROJECT.pages.dev"
  if cf GET "/zones/$ZONE_ID/dns_records?name=$DOMAIN" | jq -e 'length > 0' >/dev/null; then
    cf GET "/zones/$ZONE_ID/dns_records?name=$DOMAIN" \
      | jq -r '.[] | "  record exists: \(.type) \(.name) -> \(.content) (proxied: \(.proxied))"'
  else
    cf POST "/zones/$ZONE_ID/dns_records" "$(jq -nc \
      --arg name "$DOMAIN" --arg content "$PROJECT.pages.dev" \
      '{type: "CNAME", name: $name, content: $content, proxied: true,
        comment: "adi-trust Pages custom domain"}')" >/dev/null
    echo "  created CNAME $DOMAIN -> $PROJECT.pages.dev (proxied)"
  fi
  cf PATCH "$DOMAINS_PATH/$DOMAIN" '{}' \
    | jq -r '"  now: \(.status) (\(.verification_data.error_message // "no error"))"'
fi

step "Verify"
echo "  https://$PROJECT.pages.dev/ -> $(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://$PROJECT.pages.dev/" 2>/dev/null || true)"
echo "  https://$DOMAIN/ -> $(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://$DOMAIN/" 2>/dev/null || true)"
