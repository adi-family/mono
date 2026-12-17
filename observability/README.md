# ADI System Access Log & Observability

All system requests (`adi-hive` HTTP proxy, `adi-app` API, and `adi-mono` CLI runs) are recorded as daily-rotated JSONL files and shipped into **VictoriaLogs** for querying in **Grafana** or via CLI/HTTP.

## Where the Data Lives

| What | Location | Notes |
|---|---|---|
| **Raw JSONL access logs** | `~/.adi/mono/access-log/access-YYYY-MM-DD.jsonl` | Source of truth. Respects `$ADI_DIR` and `--flavor`. Disable with `ADI_ACCESS_LOG=0`. |
| **VictoriaLogs data** | `observability/data/victorialogs/` | Compressed log store, 30-day retention (`-retentionPeriod=30d`). |
| **Shipper cursor state** | `observability/data/shipper-state.json` | Byte offset per daily JSONL file so restarts never duplicate or drop lines. |
| **Shipper log** | `~/.adi/mono/projects/adi/logs/access-log-shipper.log` | Runtime output of `ship-access-log.ts`. |
| **Grafana data & plugins** | `observability/data/grafana/` | Persistent Grafana state + `victoriametrics-logs-datasource`. |
| **Live Hive config** | `~/.adi/mono/projects/adi/.adi/hive.yaml` | Supervises `victorialogs` (`always`), `access-log-shipper` (`always`), and `grafana` (`on-demand`). |

## Dashboards & UIs

- **Grafana (on-demand — 0 RAM when idle):** https://grafana.adi
  - [ADI System Access Log](https://grafana.adi/d/adi-access-log/adi-system-access-log)
  - [ADI Machine Debug — Errors & Latency](https://grafana.adi/d/adi-machine-debug/adi-machine-debug-e28094-errors-and-latency)
  - [ADI CLI & Command Audit](https://grafana.adi/d/adi-cli-audit/adi-cli-and-command-audit)
- **VictoriaLogs built-in UI:** https://victorialogs.adi/select/vmui/

## Record Schema

Every line in `access-YYYY-MM-DD.jsonl` is a VictoriaLogs-compatible JSON object produced by `crates/adi-events/src/access_log.rs`:

```json
{
  "_time": "2026-12-17T06:43:59.575Z",
  "_msg": "GET app.adi/api/health -> 200 (0ms)",
  "kind": "api",
  "source": "adi-app",
  "action": "GET /api/health",
  "host": "app.adi",
  "method": "GET",
  "path": "/api/health",
  "upstream": "app",
  "status": 200,
  "duration_ms": 0,
  "actor": "local",
  "meta": { "bytes_out": 65 }
}
```

- `kind`: `"http"` (`adi-hive` front door), `"api"` (`adi-app` `/api/*`), `"cli"` (`adi-mono`).
- Sensitive query params (`token`, `secret`, `api_key`, `password`, etc.) and CLI secret values (`secrets set <NAME> <VALUE>`, `--token`, etc.) are redacted before writing.

## Quick Analysis Commands

### Query raw JSONL directly (fastest for ad-hoc scripts)
```bash
# Tail live requests
tail -f ~/.adi/mono/access-log/access-$(date -u +%F).jsonl | jq -c '{t:._time, kind, source, action, status, ms:.duration_ms}'

# Top slowest endpoints today
jq -s 'sort_by(-.duration_ms) | .[:15] | map({ms:.duration_ms, status, source, action})' \
  ~/.adi/mono/access-log/access-$(date -u +%F).jsonl

# All errors today (HTTP >= 400 or CLI exit != 0)
jq -c 'select(((.kind=="http" or .kind=="api") and .status>=400) or (.kind=="cli" and .status!=0))' \
  ~/.adi/mono/access-log/access-$(date -u +%F).jsonl
```

### Query VictoriaLogs via HTTP (LogsQL)
```bash
# Latest 20 errors
curl -sk -G 'https://victorialogs.adi/select/logsql/query' \
  --data-urlencode 'query=((kind:in(http,api) status:>=400) OR (kind:cli status:>0))' \
  --data-urlencode 'limit=20'

# Slowest endpoints (max & avg latency)
curl -sk -G 'https://victorialogs.adi/select/logsql/stats_query' \
  --data-urlencode 'query=* | stats by (source, host, action) count() as hits, avg(duration_ms) as avg_ms, max(duration_ms) as max_ms | sort by (max_ms desc) | limit 20'

# Latency percentiles (p50 / p95 / p99)
curl -sk -G 'https://victorialogs.adi/select/logsql/stats_query' \
  --data-urlencode 'query=* | stats quantile(0.5, duration_ms) as p50, quantile(0.95, duration_ms) as p95, quantile(0.99, duration_ms) as p99'
```
