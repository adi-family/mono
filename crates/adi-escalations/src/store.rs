//! SQLite persistence for escalations and their message log (`~/.adi/mono/escalations/escalations.db`).

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use adi_config::Config;
use anyhow::Context as _;
use rusqlite::{Connection, OptionalExtension as _, params};
use serde_json::Value;

use crate::error::{Error, Result};
use crate::model::{
    CreateEscalation, DeliveryAttempt, Escalation, EscalationMessage, EscalationStatus, ListFilter,
    MessageDirection, SubmitEscalation,
};

const MODULE: &str = "escalations";
const DB_FILE: &str = "escalations.db";
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

static ID_SEQ: AtomicU64 = AtomicU64::new(0);

#[must_use]
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[must_use]
pub(crate) fn new_id(prefix: &str) -> String {
    let ms = now_ms();
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{ms:013}-{seq:04}")
}

/// Validates `schema` as a valid JSON Schema document.
pub fn validate_schema(schema: &Value) -> Result<()> {
    jsonschema::validator_for(schema)
        .map(|_| ())
        .map_err(|e| Error::InvalidSchema(e.to_string()))
}

/// Validates `payload` against `schema`, reporting concrete instance paths on failure.
pub fn validate_payload(schema: &Value, payload: &Value) -> Result<()> {
    let validator =
        jsonschema::validator_for(schema).map_err(|e| Error::InvalidSchema(e.to_string()))?;
    let errors: Vec<String> = validator
        .iter_errors(payload)
        .take(5)
        .map(|err| {
            let path = err.instance_path().to_string();
            if path.is_empty() {
                err.to_string()
            } else {
                format!("{path}: {err}")
            }
        })
        .collect();
    if errors.is_empty() {
        Ok(())
    } else {
        Err(Error::SchemaValidation(errors.join("; ")))
    }
}

/// SQLite-backed store for escalations. Cheap to clone; opens connections on demand.
#[derive(Debug, Clone)]
pub struct EscalationStore {
    config: Config,
}

impl EscalationStore {
    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self { config }
    }

    #[must_use]
    pub fn config(&self) -> &Config {
        &self.config
    }

    #[must_use]
    pub fn db_path(&self) -> PathBuf {
        self.config.module(MODULE).dir().join(DB_FILE)
    }

    fn connect(&self) -> Result<Connection> {
        let path = self.db_path();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn =
            Connection::open(&path).with_context(|| format!("opening {}", path.display()))?;
        conn.busy_timeout(BUSY_TIMEOUT)
            .context("setting sqlite busy_timeout")?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS escalations (
                 id                      TEXT PRIMARY KEY,
                 status                  TEXT NOT NULL,
                 recipient               TEXT NOT NULL,
                 title                   TEXT NOT NULL,
                 message                 TEXT NOT NULL,
                 criteria                TEXT,
                 context_json            TEXT,
                 output_schema_json      TEXT,
                 caller_agent            TEXT,
                 caller_run_id           TEXT,
                 handler_agent           TEXT,
                 handler_run_id          TEXT,
                 chat_room_id            TEXT,
                 workflow_run            TEXT,
                 step_key                TEXT,
                 timeout_at              INTEGER,
                 default_payload_json    TEXT,
                 resolution_outcome      TEXT,
                 resolution_payload_json TEXT,
                 resolution_summary      TEXT,
                 resolved_by             TEXT,
                 created_at              INTEGER NOT NULL,
                 updated_at              INTEGER NOT NULL,
                 resolved_at             INTEGER
             );
             CREATE INDEX IF NOT EXISTS idx_escalations_status ON escalations(status);
             CREATE INDEX IF NOT EXISTS idx_escalations_room ON escalations(chat_room_id);
             CREATE INDEX IF NOT EXISTS idx_escalations_timeout ON escalations(status, timeout_at);
             CREATE TABLE IF NOT EXISTS escalation_messages (
                 id                   TEXT PRIMARY KEY,
                 escalation_id        TEXT NOT NULL REFERENCES escalations(id) ON DELETE CASCADE,
                 direction            TEXT NOT NULL,
                 sender               TEXT NOT NULL,
                 recipient            TEXT,
                 text                 TEXT NOT NULL,
                 source_channel       TEXT NOT NULL,
                 deliveries_json      TEXT,
                 created_at           INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_escalation_messages_esc
                 ON escalation_messages(escalation_id, created_at);",
        )
        .context("initializing escalations schema")?;
        Ok(conn)
    }

    /// Create a new open escalation record.
    pub fn create(&self, req: &CreateEscalation) -> Result<Escalation> {
        let recipient = req.recipient.trim();
        if recipient.is_empty() {
            return Err(Error::Invalid("recipient must not be empty".to_string()));
        }
        let message = req.message.trim();
        if message.is_empty() {
            return Err(Error::Invalid("message must not be empty".to_string()));
        }
        if let Some(schema) = &req.output_schema {
            validate_schema(schema)?;
        }

        let now = now_ms();
        let id = new_id("esc");
        let title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map_or_else(|| derive_title(message), ToString::to_string);

        let handler_agent = req
            .handler_agent
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| req.caller_agent.clone());

        let is_self_handled = match (&req.caller_agent, &handler_agent) {
            (Some(c), Some(h)) => c == h,
            _ => false,
        };
        let handler_run_id = if is_self_handled {
            req.caller_run_id.clone()
        } else {
            None
        };

        let timeout_at = req
            .timeout_seconds
            .filter(|&s| s > 0)
            .map(|s| now.saturating_add(s.saturating_mul(1000)));

        let esc = Escalation {
            id: id.clone(),
            status: EscalationStatus::Open,
            recipient: recipient.to_string(),
            title,
            message: message.to_string(),
            criteria: clean_opt(req.criteria.as_deref()),
            context: req.context.clone(),
            output_schema: req.output_schema.clone(),
            caller_agent: clean_opt(req.caller_agent.as_deref()),
            caller_run_id: clean_opt(req.caller_run_id.as_deref()),
            handler_agent,
            handler_run_id,
            chat_room_id: None,
            workflow_run: clean_opt(req.workflow_run.as_deref()),
            step_key: clean_opt(req.step_key.as_deref()),
            timeout_at,
            default_payload: req.default_payload.clone(),
            resolution_outcome: None,
            resolution_payload: None,
            resolution_summary: None,
            resolved_by: None,
            created_at: now,
            updated_at: now,
            resolved_at: None,
        };

        let conn = self.connect()?;
        conn.execute(
            "INSERT INTO escalations (
                id, status, recipient, title, message, criteria, context_json, output_schema_json,
                caller_agent, caller_run_id, handler_agent, handler_run_id, chat_room_id,
                workflow_run, step_key, timeout_at, default_payload_json,
                created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
            params![
                esc.id,
                esc.status.as_str(),
                esc.recipient,
                esc.title,
                esc.message,
                esc.criteria,
                to_json_opt(esc.context.as_ref())?,
                to_json_opt(esc.output_schema.as_ref())?,
                esc.caller_agent,
                esc.caller_run_id,
                esc.handler_agent,
                esc.handler_run_id,
                esc.chat_room_id,
                esc.workflow_run,
                esc.step_key,
                esc.timeout_at,
                to_json_opt(esc.default_payload.as_ref())?,
                esc.created_at,
                esc.updated_at,
            ],
        )
        .context("inserting escalation")?;

        Ok(esc)
    }

    pub fn get(&self, id: &str) -> Result<Option<Escalation>> {
        let conn = self.connect()?;
        let row = conn
            .query_row(
                &format!("SELECT {ESCALATION_COLUMNS} FROM escalations WHERE id = ?1"),
                params![id],
                row_to_escalation,
            )
            .optional()
            .context("reading escalation")?;
        Ok(row)
    }

    pub fn require(&self, id: &str) -> Result<Escalation> {
        self.get(id)?.ok_or_else(|| Error::NotFound(id.to_string()))
    }

    pub fn find_by_room(&self, room_id: &str) -> Result<Option<Escalation>> {
        let conn = self.connect()?;
        let row = conn
            .query_row(
                &format!(
                    "SELECT {ESCALATION_COLUMNS} FROM escalations
                     WHERE chat_room_id = ?1
                     ORDER BY created_at DESC LIMIT 1"
                ),
                params![room_id],
                row_to_escalation,
            )
            .optional()
            .context("looking up escalation by chat_room_id")?;
        Ok(row)
    }

    /// Whether `agent` / `run_id` is currently the active handler of any open escalation.
    pub fn is_active_handler(&self, agent: &str, run_id: &str) -> Result<bool> {
        let conn = self.connect()?;
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(1) FROM escalations
                 WHERE status = 'open' AND handler_agent = ?1 AND handler_run_id = ?2",
                params![agent, run_id],
                |r| r.get(0),
            )
            .context("checking active escalation handler")?;
        Ok(count > 0)
    }

    pub fn list(&self, filter: &ListFilter) -> Result<Vec<Escalation>> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {ESCALATION_COLUMNS} FROM escalations ORDER BY created_at DESC"
            ))
            .context("preparing escalation list")?;
        let rows = stmt
            .query_map([], row_to_escalation)
            .context("querying escalations")?;
        let mut out = Vec::new();
        for item in rows {
            let esc = item.context("reading escalation row")?;
            if let Some(status) = filter.status
                && esc.status != status
            {
                continue;
            }
            if let Some(recipient) = &filter.recipient
                && !esc.recipient.eq_ignore_ascii_case(recipient)
            {
                continue;
            }
            if let Some(caller) = &filter.caller_agent
                && esc.caller_agent.as_deref() != Some(caller.as_str())
            {
                continue;
            }
            if let Some(handler) = &filter.handler_agent
                && esc.handler_agent.as_deref() != Some(handler.as_str())
            {
                continue;
            }
            out.push(esc);
            if let Some(limit) = filter.limit
                && out.len() >= limit
            {
                break;
            }
        }
        Ok(out)
    }

    pub fn set_chat_room(&self, id: &str, room_id: &str) -> Result<()> {
        let conn = self.connect()?;
        let now = now_ms();
        conn.execute(
            "UPDATE escalations SET chat_room_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![room_id, now, id],
        )
        .context("updating escalation chat_room_id")?;
        Ok(())
    }

    pub fn set_handler_run(&self, id: &str, run_id: &str) -> Result<()> {
        let conn = self.connect()?;
        let now = now_ms();
        conn.execute(
            "UPDATE escalations SET handler_run_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![run_id, now, id],
        )
        .context("updating escalation handler_run_id")?;
        Ok(())
    }

    /// Record a message (outbound, inbound, or system) on an escalation thread.
    #[allow(clippy::too_many_arguments)]
    pub fn record_message(
        &self,
        escalation_id: &str,
        direction: MessageDirection,
        sender: &str,
        recipient: Option<&str>,
        text: &str,
        source_channel: &str,
        deliveries: &[DeliveryAttempt],
    ) -> Result<EscalationMessage> {
        let now = now_ms();
        let msg = EscalationMessage {
            id: new_id("emsg"),
            escalation_id: escalation_id.to_string(),
            direction,
            sender: sender.to_string(),
            recipient: recipient.map(ToString::to_string),
            text: text.to_string(),
            source_channel: source_channel.to_string(),
            deliveries: deliveries.to_vec(),
            created_at: now,
        };
        let conn = self.connect()?;
        let deliveries_json = if deliveries.is_empty() {
            None
        } else {
            Some(serde_json::to_string(deliveries).context("serializing deliveries")?)
        };
        conn.execute(
            "INSERT INTO escalation_messages (
                id, escalation_id, direction, sender, recipient, text, source_channel,
                deliveries_json, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                msg.id,
                msg.escalation_id,
                msg.direction.as_str(),
                msg.sender,
                msg.recipient,
                msg.text,
                msg.source_channel,
                deliveries_json,
                msg.created_at,
            ],
        )
        .context("inserting escalation message")?;
        conn.execute(
            "UPDATE escalations SET updated_at = ?1 WHERE id = ?2",
            params![now, escalation_id],
        )
        .context("touching escalation updated_at")?;
        Ok(msg)
    }

    pub fn list_messages(&self, escalation_id: &str) -> Result<Vec<EscalationMessage>> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, escalation_id, direction, sender, recipient, text, source_channel,
                        deliveries_json, created_at
                 FROM escalation_messages
                 WHERE escalation_id = ?1
                 ORDER BY created_at ASC, id ASC",
            )
            .context("preparing list_messages")?;
        let rows = stmt
            .query_map(params![escalation_id], row_to_message)
            .context("querying escalation messages")?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item.context("reading escalation message")?);
        }
        Ok(out)
    }

    /// Atomically finalize an open escalation via `SubmitRequestEscalation`.
    pub fn submit(&self, id: &str, req: &SubmitEscalation) -> Result<Escalation> {
        let summary = req.summary.trim();
        if summary.is_empty() {
            return Err(Error::Invalid("summary must not be empty".to_string()));
        }
        let existing = self.require(id)?;
        if !existing.status.is_open() {
            return Err(Error::AlreadySettled {
                id: existing.id,
                status: existing.status.to_string(),
            });
        }

        let outcome = req
            .outcome
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("resolved")
            .to_string();
        let next_status =
            if outcome.eq_ignore_ascii_case("rejected") || outcome.eq_ignore_ascii_case("denied") {
                EscalationStatus::Rejected
            } else {
                EscalationStatus::Resolved
            };

        // Schema validation runs on non-rejected submissions when an output_schema is declared.
        if next_status == EscalationStatus::Resolved
            && let Some(schema) = &existing.output_schema
        {
            let payload = req.payload.as_ref().ok_or_else(|| {
                Error::SchemaValidation(
                    "escalation declares an output_schema, so `payload` is required".to_string(),
                )
            })?;
            validate_payload(schema, payload)?;
        }

        let now = now_ms();
        let payload_json = to_json_opt(req.payload.as_ref())?;
        let conn = self.connect()?;
        let updated = conn
            .execute(
                "UPDATE escalations
                 SET status = ?1,
                     resolution_outcome = ?2,
                     resolution_payload_json = ?3,
                     resolution_summary = ?4,
                     resolved_by = ?5,
                     updated_at = ?6,
                     resolved_at = ?6
                 WHERE id = ?7 AND status = 'open'",
                params![
                    next_status.as_str(),
                    outcome,
                    payload_json,
                    summary,
                    clean_opt(req.submitted_by.as_deref()),
                    now,
                    id,
                ],
            )
            .context("submitting escalation")?;
        if updated == 0 {
            let current = self.require(id)?;
            return Err(Error::AlreadySettled {
                id: current.id,
                status: current.status.to_string(),
            });
        }
        self.require(id)
    }

    /// Atomically cancel an open escalation.
    pub fn cancel(&self, id: &str, reason: Option<&str>, by: Option<&str>) -> Result<Escalation> {
        let existing = self.require(id)?;
        if !existing.status.is_open() {
            return Err(Error::AlreadySettled {
                id: existing.id,
                status: existing.status.to_string(),
            });
        }
        let now = now_ms();
        let summary = reason
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Escalation cancelled");
        let conn = self.connect()?;
        let updated = conn
            .execute(
                "UPDATE escalations
                 SET status = 'cancelled',
                     resolution_outcome = 'cancelled',
                     resolution_summary = ?1,
                     resolved_by = ?2,
                     updated_at = ?3,
                     resolved_at = ?3
                 WHERE id = ?4 AND status = 'open'",
                params![summary, clean_opt(by), now, id],
            )
            .context("cancelling escalation")?;
        if updated == 0 {
            let current = self.require(id)?;
            return Err(Error::AlreadySettled {
                id: current.id,
                status: current.status.to_string(),
            });
        }
        self.require(id)
    }

    /// Atomically mark every open escalation whose `timeout_at <= now` as `timed_out` and return
    /// the ones transitioned by this call.
    pub fn timeout_overdue(&self, now: u64) -> Result<Vec<Escalation>> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare(
                "SELECT id FROM escalations
                 WHERE status = 'open' AND timeout_at IS NOT NULL AND timeout_at <= ?1",
            )
            .context("querying overdue escalations")?;
        let ids: Vec<String> = stmt
            .query_map(params![now], |row| row.get(0))
            .context("reading overdue escalation ids")?
            .collect::<std::result::Result<Vec<_>, _>>()
            .context("collecting overdue escalation ids")?;
        drop(stmt);

        let mut timed_out = Vec::new();
        for id in ids {
            let changed = conn
                .execute(
                    "UPDATE escalations
                     SET status = 'timed_out',
                         resolution_outcome = 'timed_out',
                         resolution_payload_json = default_payload_json,
                         resolution_summary = 'Escalation timed out before a sufficient reply arrived',
                         resolved_by = 'platform:timeout',
                         updated_at = ?1,
                         resolved_at = ?1
                     WHERE id = ?2 AND status = 'open'",
                    params![now, id],
                )
                .context("timing out escalation")?;
            if changed == 1
                && let Some(esc) = self.get(&id)?
            {
                timed_out.push(esc);
            }
        }
        Ok(timed_out)
    }
}

const ESCALATION_COLUMNS: &str = "id, status, recipient, title, message, criteria, context_json, \
    output_schema_json, caller_agent, caller_run_id, handler_agent, handler_run_id, chat_room_id, \
    workflow_run, step_key, timeout_at, default_payload_json, resolution_outcome, \
    resolution_payload_json, resolution_summary, resolved_by, created_at, updated_at, resolved_at";

fn row_to_escalation(row: &rusqlite::Row<'_>) -> rusqlite::Result<Escalation> {
    let status_raw: String = row.get(1)?;
    let status = EscalationStatus::parse(&status_raw).unwrap_or(EscalationStatus::Open);
    Ok(Escalation {
        id: row.get(0)?,
        status,
        recipient: row.get(2)?,
        title: row.get(3)?,
        message: row.get(4)?,
        criteria: row.get(5)?,
        context: parse_json_opt(row.get::<_, Option<String>>(6)?),
        output_schema: parse_json_opt(row.get::<_, Option<String>>(7)?),
        caller_agent: row.get(8)?,
        caller_run_id: row.get(9)?,
        handler_agent: row.get(10)?,
        handler_run_id: row.get(11)?,
        chat_room_id: row.get(12)?,
        workflow_run: row.get(13)?,
        step_key: row.get(14)?,
        timeout_at: row.get(15)?,
        default_payload: parse_json_opt(row.get::<_, Option<String>>(16)?),
        resolution_outcome: row.get(17)?,
        resolution_payload: parse_json_opt(row.get::<_, Option<String>>(18)?),
        resolution_summary: row.get(19)?,
        resolved_by: row.get(20)?,
        created_at: row.get(21)?,
        updated_at: row.get(22)?,
        resolved_at: row.get(23)?,
    })
}

fn row_to_message(row: &rusqlite::Row<'_>) -> rusqlite::Result<EscalationMessage> {
    let dir_raw: String = row.get(2)?;
    let direction = MessageDirection::parse(&dir_raw).unwrap_or(MessageDirection::Outbound);
    let deliveries_raw: Option<String> = row.get(7)?;
    let deliveries = deliveries_raw
        .and_then(|s| serde_json::from_str::<Vec<DeliveryAttempt>>(&s).ok())
        .unwrap_or_default();
    Ok(EscalationMessage {
        id: row.get(0)?,
        escalation_id: row.get(1)?,
        direction,
        sender: row.get(3)?,
        recipient: row.get(4)?,
        text: row.get(5)?,
        source_channel: row.get(6)?,
        deliveries,
        created_at: row.get(8)?,
    })
}

fn clean_opt(s: Option<&str>) -> Option<String> {
    s.map(str::trim)
        .filter(|v| !v.is_empty())
        .map(ToString::to_string)
}

fn to_json_opt(val: Option<&Value>) -> Result<Option<String>> {
    match val {
        Some(v) => Ok(Some(
            serde_json::to_string(v).context("serializing json field")?,
        )),
        None => Ok(None),
    }
}

fn parse_json_opt(raw: Option<String>) -> Option<Value> {
    raw.and_then(|s| serde_json::from_str(&s).ok())
}

fn derive_title(message: &str) -> String {
    let first_line = message
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or(message);
    let trimmed = first_line.trim();
    if trimmed.chars().count() <= 80 {
        trimmed.to_string()
    } else {
        let mut out: String = trimmed.chars().take(79).collect();
        out.push('…');
        out
    }
}
