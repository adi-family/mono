use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, PoisonError};

use adi_triggers::Error as TriggerStoreError;
use adi_triggers::HookSecret;
use adi_triggers::RunState;
use adi_triggers::Supervisor;
use adi_triggers::Trigger;
use adi_triggers::TriggerManifest;
use adi_triggers::Triggers;
use adi_triggers::clean_trigger_on;
use subtle::ConstantTimeEq as _;

use crate::types::{
    EmitAck, EmitEvent, EventTypeDto, HookAck, HookSecretStatus, SaveTrigger, TriggerDto,
    TriggerFireResult, TriggerKindOption, TriggerLog, TriggerPreset, TriggerPresetField,
    TriggerRef, TriggerRuntimeOption, TriggersState,
};

use super::response::{FromBody, Response, clean, error, ok_json, require};

/// Trim dynamic backend parameters and drop empty or unsafe keys. Which keys are *meaningful*
/// is the code block's business (its preset declares them, and each reaches it as `ADI_<KEY>`),
/// so nothing here filters by kind — only by what can safely become an environment variable.
fn clean_extra(extra: BTreeMap<String, String>) -> BTreeMap<String, String> {
    extra
        .into_iter()
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .filter(|(k, v)| !k.is_empty() && !v.is_empty() && safe_extra_key(k))
        .collect()
}

fn safe_extra_key(key: &str) -> bool {
    key.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}

/// Trim and drop blank subscription patterns. Kept permissive — a pattern is matched, never used
/// as a path — so anything non-blank rides through (`adi.tasks.*`, `adi.**`, a bare exact name).
fn clean_events(events: Vec<String>) -> Vec<String> {
    events
        .into_iter()
        .map(|e| e.trim().to_string())
        .filter(|e| !e.is_empty())
        .collect()
}

/// `GET /api/triggers` — every registered trigger plus the editor's vocabulary. Each mutation
/// endpoint below returns a fresh [`TriggersState`], so the client refreshes from one round-trip.
#[must_use]
pub fn triggers(store: &Triggers) -> Response {
    match triggers_state(store) {
        Ok(state) => ok_json(&state),
        Err(e) => Response::from(&e),
    }
}

/// The full [`TriggersState`]: the stored definitions decorated with their last-fired time and
/// live run status, plus the server-owned kinds, runtimes, and presets.
fn triggers_state(store: &Triggers) -> Result<TriggersState, TriggerStoreError> {
    Ok(TriggersState {
        triggers: store
            .list()?
            .into_iter()
            .map(|t| trigger_dto(store, t))
            .collect(),
        kinds: trigger_kinds(),
        runtimes: trigger_runtimes(),
        presets: trigger_presets(),
        event_types: event_types(),
    })
}

/// The platform event catalog — assembled from every producer's own payload types (via
/// [`adi_core::event_catalog`]) so the editor shows a subscriber exactly which events exist and,
/// per event, the JSON Schema and a concrete example of the payload it delivers.
fn event_types() -> Vec<EventTypeDto> {
    adi_core::event_catalog()
        .into_iter()
        .map(|e| EventTypeDto {
            name: e.name.into(),
            summary: e.summary.into(),
            schema: e.schema,
            example: e.example,
        })
        .collect()
}

/// Decode a `/api/triggers/save` body into the `(name, TriggerManifest, clear_hook_secret,
/// expected_updated_at)` it describes, without writing anything. Split out of [`save_trigger`] so a
/// caller who needs to act *before* the write lands can inspect the manifest first — ADI-MONO-223's
/// relay register-on-save, which must not persist a trigger whose registration it just failed, and
/// ADI-MONO-242's hook-secret reconciliation, which needs the *previous* manifest this function
/// has no way to see.
///
/// # Errors
/// The 400 [`Response`] `name`/`kind` being absent or a malformed body would produce.
pub fn parse_save_trigger(
    body: &[u8],
) -> Result<(String, TriggerManifest, bool, Option<u64>), Response> {
    let req = require::<SaveTrigger>(body)?;
    let manifest = TriggerManifest {
        // The store normalizes both onto the kinds/runtimes this build understands.
        kind: req.kind.trim().to_string(),
        runtime: req.runtime.trim().to_string(),
        code: req.code,
        preset: clean(req.preset),
        description: req.description.trim().to_string(),
        enabled: req.enabled,
        project: clean(req.project),
        extra: clean_extra(req.extra),
        events: clean_events(req.events),
        trigger_on: clean_trigger_on(req.trigger_on),
        // The store owns the timestamps.
        created_at: 0,
        updated_at: 0,
    };
    Ok((
        req.name.trim().to_string(),
        manifest,
        req.clear_hook_secret,
        req.expected_updated_at,
    ))
}

/// What is stored under `name` now, for a save that is about to replace it. A save that was made
/// from another version is refused; see [`SaveTrigger::expected_updated_at`].
///
/// # Errors
/// The 409 [`Response`] for that, or the one for a stored definition that cannot be read. Taken for
/// none, a new trigger would replace it, and a webhook would lose the secret that no save sends
/// along and be open to anybody.
pub fn check_trigger_version(
    store: &Triggers,
    name: &str,
    expected: Option<u64>,
) -> Result<Option<Trigger>, Response> {
    let stored = store.get(name).map_err(|e| Response::from(&e))?;
    let stamp = stored.as_ref().map(|trigger| trigger.manifest.updated_at);
    let what = match (expected, stamp) {
        (None, _) | (Some(0), None) => return Ok(stored),
        (Some(expected), Some(stamp)) if expected != 0 && expected == stamp => return Ok(stored),
        (Some(0), Some(_)) => "already exists, so the new one was not saved",
        (Some(_), Some(_)) => "was changed since it was opened, so it was not saved",
        (Some(_), None) => "was deleted since it was opened, so it was not saved",
    };
    Err(error(409, &format!("trigger {name} {what}")))
}

/// Held by a save while it compares and writes, so that of two that start from one version the
/// second finds what the first wrote, and by a delete, so that no save in progress brings the
/// trigger back. Other processes are not kept out: what the CLI writes in the milliseconds between
/// the comparison and the write is still replaced.
static WRITES: Mutex<()> = Mutex::new(());

/// Write `manifest` under `name` and report the fresh list — the tail half of
/// `/api/triggers/save`, after whatever pre-write work (if any) a caller like
/// [`parse_save_trigger`]'s needed to do first. That work can take seconds, so the `expected`
/// version is compared here, right before the write, whether or not the caller did so before.
///
/// Saving is also how a background trigger is started and stopped: the supervisor runs exactly
/// the enabled ones, so it is poked here to pick the change up now rather than at its next tick.
///
/// # Errors
/// The [`Response`] for a save that wrote nothing.
pub fn commit_trigger(
    store: &Triggers,
    supervisor: &Supervisor,
    name: &str,
    manifest: TriggerManifest,
    expected: Option<u64>,
) -> Result<Response, Response> {
    {
        let _turn = WRITES.lock().unwrap_or_else(PoisonError::into_inner);
        check_trigger_version(store, name, expected)?;
        store.save(name, manifest).map_err(|e| Response::from(&e))?;
    }
    supervisor.poke();
    Ok(triggers(store))
}

/// `POST /api/triggers/save` — create or update a trigger definition (an upsert keyed by
/// `name`), then report the fresh list. `name` and `kind` are required.
///
/// Reconciles the hook secret against whatever the trigger previously had
/// ([`adi_triggers::reconcile_hook_secret`]) before writing — the panel never receives the real
/// inline value to round-trip, so a save that doesn't touch the secret section must not be read
/// as clearing it.
#[must_use]
pub fn save_trigger(store: &Triggers, supervisor: &Supervisor, body: &[u8]) -> Response {
    let saved = parse_save_trigger(body).and_then(|parsed| {
        let (name, mut manifest, clear_hook_secret, expected) = parsed;
        let previous = check_trigger_version(store, &name, expected)?;
        adi_triggers::reconcile_hook_secret(
            previous.as_ref().map(|trigger| &trigger.manifest.extra),
            clear_hook_secret,
            &mut manifest.extra,
        );
        commit_trigger(store, supervisor, &name, manifest, expected)
    });
    let (Ok(resp) | Err(resp)) = saved;
    resp
}

/// Decode a `{ "name": "…" }` body into the trimmed name it names — the shape
/// `/api/triggers/delete`, `/fire`, `/restart`, and `/log` all share. Split out for the same
/// reason [`parse_save_trigger`] is: a caller needing to act *before* the delete lands
/// (ADI-MONO-223's relay deregister-on-delete, a best-effort call this crate has no business
/// making) needs the name without yet deleting anything.
///
/// # Errors
/// The 400 [`Response`] a missing or blank `name` produces.
pub fn parse_trigger_ref(body: &[u8]) -> Result<String, Response> {
    let req = require::<TriggerRef>(body)?;
    Ok(req.name.trim().to_string())
}

/// Delete `name` and report the fresh list — the tail half of `/api/triggers/delete`. A deleted
/// background trigger's process is stopped by the supervisor on its next reconcile.
#[must_use]
pub fn commit_delete_trigger(store: &Triggers, supervisor: &Supervisor, name: &str) -> Response {
    let deleted = {
        let _turn = WRITES.lock().unwrap_or_else(PoisonError::into_inner);
        store.delete(name)
    };
    match deleted {
        Ok(_) => {
            supervisor.poke();
            triggers(store)
        }
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/triggers/delete` — delete a trigger definition, then report the fresh list.
#[must_use]
pub fn delete_trigger(store: &Triggers, supervisor: &Supervisor, body: &[u8]) -> Response {
    match parse_trigger_ref(body) {
        Ok(name) => commit_delete_trigger(store, supervisor, &name),
        Err(resp) => resp,
    }
}

/// `POST /api/triggers/restart` — replace a supervised background trigger's process with a
/// fresh one, without changing its definition. A no-op for a trigger that isn't running: the
/// supervisor starts whatever should be up anyway.
#[must_use]
pub fn restart_trigger(store: &Triggers, supervisor: &Supervisor, body: &[u8]) -> Response {
    let req = require!(body, TriggerRef);
    let name = req.name.trim();
    match store.get(name) {
        Ok(Some(trigger)) => {
            supervisor.request_restart(&trigger.name);
            match triggers_state(store) {
                Ok(state) => ok_json(&TriggerFireResult {
                    message: format!("Restarting “{}”.", trigger.name),
                    state,
                }),
                Err(e) => Response::from(&e),
            }
        }
        Ok(None) => Response::from(&TriggerStoreError::NotFound(name.to_string())),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/triggers/fire` — run a trigger's code block once, by hand. An explicit user
/// action, so it works even on a disabled trigger — only the *external* sources are gated by
/// `enabled`. Replies with the spawned pid plus fresh state.
#[must_use]
pub fn fire_trigger(store: &Triggers, body: &[u8]) -> Response {
    let req = require!(body, TriggerRef);
    let name = req.name.trim();
    let firing = match store.fire(name, None, None) {
        Ok(firing) => firing,
        Err(e) => return Response::from(&e),
    };
    match triggers_state(store) {
        Ok(state) => ok_json(&TriggerFireResult {
            message: format!("Fired “{name}” (pid {}).", firing.pid),
            state,
        }),
        Err(e) => Response::from(&e),
    }
}

/// `POST /api/triggers/log` — the tail of a trigger's most recent run log. A registered
/// trigger that never ran answers `fired: false` (200, not an error); only an unknown name
/// is a 404.
#[must_use]
pub fn trigger_log(store: &Triggers, body: &[u8]) -> Response {
    let req = require!(body, TriggerRef);
    let name = req.name.trim();
    match store.get(name) {
        Ok(Some(trigger)) => {
            let output = store.read_log(&trigger.name);
            ok_json(&TriggerLog {
                fired: output.is_some(),
                output: output.unwrap_or_default(),
                fired_at: store.last_fired(&trigger.name),
                name: trigger.name,
            })
        }
        Ok(None) => Response::from(&TriggerStoreError::NotFound(name.to_string())),
        Err(e) => Response::from(&e),
    }
}

/// `POST|GET /api/hooks/<name>` — the public webhook endpoint: launch the named trigger with the
/// request body as its payload and the request's headers (`headers`, lowercase names) handed to
/// the code block via `ADI_HEADERS_FILE` — the only way a trigger can check a provider's HMAC
/// signature header (`X-Hub-Signature-256`, `Stripe-Signature`, …). Only an **enabled** trigger
/// of the `webhook` kind launches; when it has a hook secret configured
/// ([`adi_triggers::Triggers::hook_secret`] — by reference or, for an older trigger, inline), the
/// caller must present the same value, as either an `X-ADI-Hook-Secret` header or a `?secret=`
/// query parameter (the header is checked first; either alone is enough). A secret that names a
/// reference which doesn't currently resolve refuses every request rather than falling open. An
/// unknown name and a background trigger answer the same 404, so the endpoint doesn't reveal
/// which internal names exist.
#[must_use]
pub fn hook_trigger(
    store: &Triggers,
    name: &str,
    query: &str,
    headers: &HashMap<String, String>,
    payload: &[u8],
) -> Response {
    let trigger = match store.get(name) {
        Ok(Some(t)) => t,
        // An unregistered and an unsafely-named hook answer identically, revealing nothing.
        Ok(None) | Err(TriggerStoreError::InvalidName(_)) => {
            return error(404, &format!("no such hook: {name}"));
        }
        Err(e) => return Response::from(&e),
    };
    if trigger.manifest.kind != adi_triggers::KIND_WEBHOOK {
        return error(404, &format!("no such hook: {name}"));
    }
    if !trigger.manifest.enabled {
        return error(403, &format!("hook {name} is disabled"));
    }
    match store.hook_secret(&trigger) {
        HookSecret::Open => {}
        // Refuse rather than fall open: the trigger names a secret this node doesn't currently
        // have, which is a misconfiguration to fix, never a reason to let every caller through.
        HookSecret::Missing => return error(403, "bad or missing secret"),
        HookSecret::Value(expected) => {
            let presented = headers
                .get(HOOK_SECRET_HEADER)
                .map(String::as_str)
                .or_else(|| query_param(query, "secret"));
            if !presented.is_some_and(|p| constant_time_eq(p, &expected)) {
                return error(403, "bad or missing secret");
            }
        }
    }
    // A project-restricted hook (`trigger_on`) only fires for a request body that names an allowed
    // project — read from the body's top-level `project` field, the same gate the event dispatcher
    // applies to event payloads.
    if !trigger
        .manifest
        .allows_project(adi_triggers::payload_project(payload).as_deref())
    {
        return error(403, &format!("hook {name} is not enabled for this project"));
    }
    match store.fire(&trigger.name, Some(payload), Some(headers)) {
        Ok(_) => ok_json(&HookAck {
            ok: true,
            trigger: trigger.name,
        }),
        Err(e) => Response::from(&e),
    }
}

/// The header a hook secret may ride as, instead of the `?secret=` query parameter — a proxy or
/// an access log is far less likely to capture a header than a URL. Lowercase: `headers` arrives
/// with every name already folded to lowercase (see [`hook_trigger`]'s own doc).
const HOOK_SECRET_HEADER: &str = "x-adi-hook-secret";

/// The value of `key` in a raw query string (`a=1&b=2`), undecoded. Webhook secrets are plain
/// tokens (letters/digits/dashes), so URL-decoding is deliberately skipped.
fn query_param<'q>(query: &'q str, key: &str) -> Option<&'q str> {
    query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(k, _)| *k == key)
        .map(|(_, v)| v)
}

/// Constant-time string comparison for the hook secret — a webhook endpoint is exactly the kind
/// of unauthenticated-until-proven-otherwise input `adi-mesh`/`adi-relay-server`'s own auth
/// checks already use `subtle` for. Lengths differing is checked up front (not secret, and
/// `ConstantTimeEq` on slices requires equal length), so only the byte comparison itself runs
/// in constant time.
fn constant_time_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.as_bytes().ct_eq(b.as_bytes()).into()
}

/// The two trigger kinds — a kind answers only "how does this launch?". What a trigger *does*
/// comes from its code block, prefilled by a [preset](trigger_presets).
fn trigger_kinds() -> Vec<TriggerKindOption> {
    vec![
        TriggerKindOption {
            id: adi_triggers::KIND_WEBHOOK.into(),
            label: "Webhook".into(),
            hint: "runs on a call to /api/hooks/<name>".into(),
        },
        TriggerKindOption {
            id: adi_triggers::KIND_BACKGROUND.into(),
            label: "Background".into(),
            hint: "runs continuously; auto-restarts".into(),
        },
        TriggerKindOption {
            id: adi_triggers::KIND_EVENT.into(),
            label: "Event".into(),
            hint: "runs when a matching platform event fires".into(),
        },
    ]
}

/// The runtimes a code block can be written in.
fn trigger_runtimes() -> Vec<TriggerRuntimeOption> {
    vec![
        TriggerRuntimeOption {
            id: adi_triggers::RUNTIME_SH.into(),
            label: "Shell".into(),
            hint: "run with sh -c".into(),
        },
        TriggerRuntimeOption {
            id: adi_triggers::RUNTIME_TS.into(),
            label: "TypeScript".into(),
            hint: "run with bun".into(),
        },
    ]
}

/// The preset catalog, straight from the trigger library so the CLI and the UI offer the same
/// starting points.
fn trigger_presets() -> Vec<TriggerPreset> {
    adi_triggers::presets::all()
        .iter()
        .map(|p| TriggerPreset {
            id: p.id.into(),
            label: p.label.into(),
            description: p.description.into(),
            kind: p.kind.into(),
            runtime: p.runtime.into(),
            code: p.code.into(),
            fields: p
                .fields
                .iter()
                .map(|f| TriggerPresetField {
                    key: f.key.into(),
                    label: f.label.into(),
                    hint: f.hint.into(),
                    default: f.default.into(),
                })
                .collect(),
            events: p.events.iter().map(|&e| e.into()).collect(),
        })
        .collect()
}

/// Flatten a stored trigger into its wire [`TriggerDto`], decorated with its last-run time and
/// — for a background trigger — the live process the supervisor publishes.
///
/// `extra`'s inline hook-secret value, when one is set, never makes it into the DTO at all —
/// dropped here, not redacted to a placeholder, because a placeholder would round-trip back as
/// the literal secret on the panel's next unrelated save (see [`save_trigger`]'s own reconcile
/// step, which exists for exactly the key this drops). `hook_secret_status` carries everything
/// the client is allowed to know about it instead.
fn trigger_dto(store: &Triggers, trigger: adi_triggers::Trigger) -> TriggerDto {
    let last_fired_at = store.last_fired(&trigger.name);
    let status = store.status(&trigger.name);
    let hook_secret_status = hook_secret_status(store, &trigger);
    let name = trigger.name;
    let m = trigger.manifest;
    let mut extra = m.extra;
    extra.remove(adi_triggers::HOOK_SECRET_EXTRA);
    TriggerDto {
        name,
        kind: m.kind,
        runtime: m.runtime,
        code: m.code,
        preset: m.preset,
        description: m.description,
        enabled: m.enabled,
        project: m.project,
        extra,
        events: m.events,
        trigger_on: m.trigger_on,
        created_at: m.created_at,
        updated_at: m.updated_at,
        last_fired_at,
        running: status.is_some(),
        pid: status.as_ref().map(|s| s.pid),
        uptime_secs: status.as_ref().and_then(RunState::uptime_secs),
        restarts: status.as_ref().map_or(0, |s| s.restarts),
        hook_secret_status,
    }
}

/// What kind of hook secret currently gates `trigger`, for the wire — never the value.
fn hook_secret_status(store: &Triggers, trigger: &adi_triggers::Trigger) -> HookSecretStatus {
    let has_ref = trigger
        .manifest
        .extra
        .get(adi_triggers::HOOK_SECRET_REF_EXTRA)
        .is_some_and(|s| !s.is_empty());
    match store.hook_secret(trigger) {
        HookSecret::Open => HookSecretStatus::None,
        HookSecret::Missing => HookSecretStatus::RefMissing,
        HookSecret::Value(_) if has_ref => HookSecretStatus::Ref,
        HookSecret::Value(_) => HookSecretStatus::Inline,
    }
}

// Map a trigger-store error to an HTTP status: bad name / no code → 400, missing → 404, else 500.
impl From<&TriggerStoreError> for Response {
    fn from(e: &TriggerStoreError) -> Self {
        let status = match e {
            TriggerStoreError::InvalidName(_) | TriggerStoreError::NoCode(_) => 400,
            TriggerStoreError::NotFound(_) => 404,
            TriggerStoreError::Config(_)
            | TriggerStoreError::Io(_)
            | TriggerStoreError::Launch(_) => 500,
        };
        error(status, &e.to_string())
    }
}

impl FromBody for SaveTrigger {
    const EXPECTED: &'static str =
        "expected JSON body { \"name\": \"…\", \"kind\": \"…\", … } with a non-empty name and kind";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.kind.trim().is_empty()
    }
}

impl FromBody for TriggerRef {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty()
    }
}

/// `POST /api/events/emit` — publish one platform event by hand, exactly as a task or agent
/// mutation does automatically. The app's event dispatcher then fires every enabled event trigger
/// whose patterns match. Handy for testing a subscription without waiting for the real source.
#[must_use]
pub fn emit_event(events: &adi_events::Events, body: &[u8]) -> Response {
    let Ok(req) = serde_json::from_slice::<EmitEvent>(body) else {
        return error(
            400,
            "expected JSON body { \"name\": \"…\", \"payload\"?: \"…\" }",
        );
    };
    let name = req.name.trim();
    if name.is_empty() {
        return error(400, "an event name is required");
    }
    match events.emit(name, req.payload) {
        Ok(()) => ok_json(&EmitAck {
            ok: true,
            event: name.to_string(),
        }),
        Err(e @ adi_events::Error::InvalidName(_)) => error(400, &e.to_string()),
        Err(e) => error(500, &e.to_string()),
    }
}

// MARK: mesh — peer-to-peer port-forwarding config over the adi-mesh library

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Barrier};

    use super::*;

    /// When `hook` was last saved: so long ago that a save made by a test moves its stamp.
    const STAMP: u64 = 1_700_000_000;

    /// A store in which somebody else has saved the trigger `hook`.
    struct Panel {
        store: Triggers,
        supervisor: Arc<Supervisor>,
        _dir: tempfile::TempDir,
    }

    impl Panel {
        fn new() -> Self {
            let dir = tempfile::tempdir().expect("tempdir");
            let store = Triggers::with_config(adi_config::Config::with_root(dir.path()));
            std::fs::create_dir_all(store.dir()).expect("mkdir");
            let panel = Self {
                supervisor: Supervisor::inert(store.clone()),
                store,
                _dir: dir,
            };
            panel.write(&format!(
                "kind = \"webhook\"\ncode = \"theirs\"\nupdated_at = {STAMP}\n"
            ));
            panel
        }

        fn write(&self, definition: &str) {
            std::fs::write(self.store.dir().join("hook.toml"), definition).expect("write");
        }

        /// What the file of `hook` holds, if there is one.
        fn stored(&self) -> Option<String> {
            std::fs::read_to_string(self.store.dir().join("hook.toml")).ok()
        }

        /// Save `hook` from a form that was opened on the version `expected`.
        fn save(&self, expected: Option<u64>) -> Response {
            let body = serde_json::json!({
                "name": "hook", "kind": "webhook", "code": "ours",
                "expected_updated_at": expected,
            });
            save_trigger(&self.store, &self.supervisor, body.to_string().as_bytes())
        }

        /// Have that save refused, and nothing written.
        fn refused(&self, expected: u64) -> String {
            let before = self.stored();
            let Response { status, body } = self.save(Some(expected));
            assert_eq!(status, 409, "from {expected}: {body}");
            assert_eq!(self.stored(), before, "from {expected}");
            let answer: crate::types::ApiError = serde_json::from_str(&body).expect("an error");
            answer.error
        }
    }

    #[test]
    fn a_save_lands_only_on_the_version_it_started_from() {
        let panel = Panel::new();
        for other in [STAMP - 1, STAMP + 1] {
            assert_eq!(
                panel.refused(other),
                "trigger hook was changed since it was opened, so it was not saved"
            );
        }
        assert_eq!(
            panel.refused(0),
            "trigger hook already exists, so the new one was not saved"
        );

        let Response { status, body } = panel.save(Some(STAMP));
        assert_eq!(status, 200, "{body}");
        let state: TriggersState = serde_json::from_str(&body).expect("the new state");
        assert_eq!(state.triggers[0].code, "ours");
        panel.refused(STAMP);
        // The form stays open, and goes on from the version that its own save made.
        let own = state.triggers[0].updated_at;
        assert_eq!(panel.save(Some(own)).status, 200);
    }

    #[test]
    fn a_save_does_not_bring_back_a_trigger_that_was_deleted() {
        let panel = Panel::new();
        panel.store.delete("hook").expect("delete");
        assert_eq!(
            panel.refused(STAMP),
            "trigger hook was deleted since it was opened, so it was not saved"
        );
        assert_eq!(panel.stored(), None);
        assert_eq!(panel.save(Some(0)).status, 200, "a new trigger");
    }

    #[test]
    fn a_save_that_states_no_version_replaces_whatever_is_there() {
        let panel = Panel::new();
        assert_eq!(panel.save(None).status, 200);
        assert!(panel.stored().expect("a definition").contains("ours"));
    }

    /// One written by hand is listed with an `updated_at` of 0, and yet it is there.
    #[test]
    fn a_new_trigger_does_not_replace_one_that_has_no_stamp() {
        let panel = Panel::new();
        panel.write("kind = \"webhook\"\ncode = \"by hand\"\n");
        panel.refused(0);
        assert_eq!(panel.save(None).status, 200);
    }

    /// Its version is unknown then, and so is the secret of its webhook. Taken for none, a new trigger
    /// would replace what is there, and the webhook would be open to anybody.
    #[test]
    fn a_save_leaves_a_definition_that_does_not_load() {
        let panel = Panel::new();
        let broken = "kind = \"";
        panel.write(broken);
        for expected in [None, Some(0), Some(STAMP)] {
            let Response { status, body } = panel.save(expected);
            assert_eq!(status, 500, "{body}");
            assert_eq!(panel.stored().as_deref(), Some(broken));
        }
    }

    /// Two tabs, or the pages of two people, with the same trigger open.
    #[test]
    fn of_saves_at_once_that_start_from_one_version_only_one_lands() {
        for _ in 0..50 {
            let panel = Panel::new();
            let start = Barrier::new(4);
            let answers: Vec<u16> = std::thread::scope(|scope| {
                let tabs: Vec<_> = (0..4)
                    .map(|_| {
                        scope.spawn(|| {
                            start.wait();
                            panel.save(Some(STAMP)).status
                        })
                    })
                    .collect();
                tabs.into_iter()
                    .map(|tab| tab.join().expect("join"))
                    .collect()
            });
            let landed = answers.iter().filter(|status| **status == 200).count();
            assert_eq!(landed, 1, "{answers:?}");
        }
    }

    /// Whichever of the two comes first.
    #[test]
    fn a_trigger_that_is_deleted_during_a_save_of_it_is_gone() {
        for _ in 0..200 {
            let panel = Panel::new();
            let start = Barrier::new(2);
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    start.wait();
                    panel.save(Some(STAMP));
                });
                start.wait();
                let deleted =
                    delete_trigger(&panel.store, &panel.supervisor, br#"{"name":"hook"}"#);
                assert_eq!(deleted.status, 200, "{}", deleted.body);
            });
            assert_eq!(panel.stored(), None);
        }
    }
}
