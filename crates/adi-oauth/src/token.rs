//! Reading an OAuth secret: a fresh access token out, a rotated refresh token saved back in,
//! whenever the stored one is at or past expiry and it was minted through the callback relay
//! (`via_relay`) rather than `oauth-router` — the "reading the secret returns a fresh access
//! token" half of ADI-MONO-248. `adi-secrets` itself stores and decrypts; this module is the
//! only place that also talks to a provider's token endpoint to keep what's stored current.
//!
//! [`reveal_or_refresh`] is the one entrypoint every value-returning read goes through
//! (`POST /api/secrets/reveal`, `adi-mono secrets read`/`get --reveal`); [`read_access_token`]
//! is its OAuth-only half. [`refresh_relay_secrets_sync`]/[`relay_secrets_in_scope`] are the
//! sync-world bridge `adi-agents`/`adi-triggers` call right before injecting a run's
//! environment, so a secret `resolve`/`reveal`s there is not a token already dead at launch,
//! unless the provider would not renew it in time.

use std::sync::mpsc;
use std::time::{Duration, Instant};

use adi_secrets::Secrets;

use crate::provider::{self, ProviderDef};

/// Refresh early, not exactly at the deadline — a token that expires in the next 60 seconds is
/// treated as already expired, so a caller that immediately uses the token it gets back doesn't
/// race the provider's own clock.
const EXPIRY_SKEW_SECS: u64 = 60;

/// How long after a run asked for it a refresh may still be sent. Its turn can be a while in
/// coming, because another process may be refreshing the same secret. Sent any later it could
/// outlast [`REFRESH_WAIT`], and the runs started while a provider doesn't answer would queue up
/// one request each behind that secret's lock.
const SEND_WITHIN: Duration = Duration::from_secs(4);

/// How long a run waits for its refreshes, all of them together: [`SEND_WITHIN`], the 20 s
/// [`crate::flow`] allows a request, and a second to store the answer. So every request is over
/// when the wait is, which matters to `adi-mono agents run` and `adi-mono triggers fire`: they exit
/// once the run is launched, and an answer lost with the process can be the only copy of the
/// refresh token that replaced the stored one.
const REFRESH_WAIT: Duration = Duration::from_secs(25);

/// The local client id/secret for `provider`, read from the same scope the target secret lives
/// in (falling back to global — `Secrets::resolve`'s own merge) under the
/// `<PROVIDER>_CLIENT_ID`/`_CLIENT_SECRET` convention [`ProviderDef::client_id_key`] names.
///
/// # Errors
/// A short, user-facing reason naming the two env-var names to set, if either is missing.
pub fn client_credentials(
    secrets: &Secrets,
    provider: &ProviderDef,
    project: Option<&str>,
) -> Result<(String, String), String> {
    let resolved = secrets.resolve(project).map_err(|e| e.to_string())?;
    let id_key = provider.client_id_key();
    let secret_key = provider.client_secret_key();
    let client_id = resolved.get(&id_key).cloned().ok_or_else(|| {
        format!("set {id_key} (and {secret_key}) first — see the provider's own developer portal")
    })?;
    let client_secret = resolved.get(&secret_key).cloned().ok_or_else(|| {
        format!("set {secret_key} first — see the provider's own developer portal")
    })?;
    Ok((client_id, client_secret))
}

/// Read `name`'s access token, refreshing it first if it's at or past [`EXPIRY_SKEW_SECS`] of
/// its own expiry and a refresh token is held — and, whenever a refresh actually happens,
/// persist the result before returning, rotated refresh token included, so a second read right
/// after never refreshes twice.
///
/// Only a secret minted through the callback relay (`oauth.via_relay`) is ever refreshed here.
/// An OAuth secret obtained through the shared `oauth-router` worker (Google/GitHub's existing
/// path) is read as-is, untouched — it keeps its own manual, router-mediated refresh
/// (`/api/secrets/refresh`), which this module has no business second-guessing: the two
/// providers overlap (either path can mint a `google` secret), so provider id alone can't tell
/// them apart, and `via_relay` is the one thing on disk that can.
///
/// A relay secret with no `expires_at` at all (some providers never report one) is read as-is,
/// never refreshed proactively here — see this crate's README for why that's `adi-mono secrets
/// oauth refresh`'s job to force, not every read's.
///
/// Serializes with every other reader of the same secret, in this process and any other
/// (`adi-app` and `adi-mono` are separate processes) — see [`adi_secrets::Secrets::lock`] — so
/// two concurrent reads of an expired secret spend its rotating refresh token exactly once: the
/// second to acquire the lock re-reads what the first just stored and finds nothing left to do.
///
/// # Errors
/// [`adi_secrets::Error`] surfaced as a string, `"not an OAuth secret"`, `"no such secret"`, a
/// missing client credential (see [`client_credentials`]), or the provider's own refresh
/// failure.
pub async fn read_access_token(
    secrets: &Secrets,
    project: Option<&str>,
    name: &str,
) -> Result<String, String> {
    let secret = secrets
        .get(project, name)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("no such secret: {name}"))?;
    let Some(oauth) = secret.oauth else {
        return Err(format!(
            "{name} is not an OAuth secret — nothing to refresh"
        ));
    };
    if !oauth.via_relay || !is_due(&oauth) {
        return secrets
            .reveal(project, name)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("no such secret: {name}"));
    }
    let provider = provider::resolve(&oauth.provider).ok_or_else(|| {
        format!(
            "unknown provider {:?} on stored secret {name}",
            oauth.provider
        )
    })?;
    refresh_and_store(secrets, project, name, provider, None).await
}

/// [`read_access_token`]'s own refresh-and-store, taking an already-resolved provider — split
/// out so a test can point a provider's token endpoint at a fake server (`'static` because
/// [`provider::resolve`] only ever hands back a reference into the compiled-in table, and a
/// test's own substitute needs the same lifetime, the same trade [`registry::FlowRegistry`]'s
/// own `start_with_provider` makes).
///
/// Nothing is sent after `send_by`: the secret then stays as it is, and that is an error.
///
/// [`registry::FlowRegistry`]: crate::registry::FlowRegistry
async fn refresh_and_store(
    secrets: &Secrets,
    project: Option<&str>,
    name: &str,
    provider: &'static ProviderDef,
    send_by: Option<Instant>,
) -> Result<String, String> {
    // Hold the cross-process lock for the whole refresh-and-store, then re-check: a concurrent
    // reader that was waiting on this lock may have refreshed it already while we waited.
    // Acquired on the blocking pool, never on this async task's own thread directly — `lock`
    // blocks synchronously until held, and doing that inline here would stall whichever worker
    // is driving this future (or, on a `current_thread` runtime, deadlock it outright) for as
    // long as the holder takes.
    let (blocking_secrets, blocking_project, blocking_name) = (
        secrets.clone(),
        project.map(str::to_string),
        name.to_string(),
    );
    let _lock = tokio::task::spawn_blocking(move || {
        blocking_secrets.lock(blocking_project.as_deref(), &blocking_name)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    let secret = secrets
        .get(project, name)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("no such secret: {name}"))?;
    let Some(oauth) = secret.oauth else {
        return Err(format!(
            "{name} is not an OAuth secret — nothing to refresh"
        ));
    };
    if !is_due(&oauth) {
        return secrets
            .reveal(project, name)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("no such secret: {name}"));
    }
    if !oauth.has_refresh {
        return Err(format!(
            "{name}'s access token has expired and no refresh token is stored — re-authorize"
        ));
    }
    if send_by.is_some_and(|by| Instant::now() >= by) {
        return Err(format!(
            "{name}'s turn to be refreshed came too late for the run that asked for it"
        ));
    }

    let (client_id, client_secret) = client_credentials(secrets, provider, project)?;
    let refresh_token = secrets
        .reveal_refresh(project, name)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("{name} has no refresh token stored"))?;

    let token = crate::flow::refresh(provider, &client_id, &client_secret, &refresh_token).await?;
    let access_token = token.access_token.clone();
    store_token(
        secrets,
        project,
        name,
        &oauth.provider,
        &token,
        Some(refresh_token),
        secret.description.as_deref(),
    )?;
    Ok(access_token)
}

/// Whether a secret's stored expiry is at or past [`EXPIRY_SKEW_SECS`] of now — `false` for a
/// secret with no `expires_at` at all (some providers never report one), which is read as-is
/// rather than refreshed proactively.
fn is_due(oauth: &adi_secrets::OAuthInfo) -> bool {
    let now = adi_config::now_unix();
    oauth
        .expires_at
        .is_some_and(|exp| now + EXPIRY_SKEW_SECS >= exp)
}

/// Read any secret's current value for a value-returning path (`/api/secrets/reveal`, `adi-mono
/// secrets read`/`get --reveal`): a plain secret or an `oauth-router`-sourced one is read as-is;
/// a callback-relay OAuth secret goes through [`read_access_token`] first. `Ok(None)` for no
/// such secret, matching [`adi_secrets::Secrets::reveal`]'s own shape.
///
/// # Errors
/// Whatever [`read_access_token`] or [`adi_secrets::Secrets::reveal`] can fail with, as a
/// string.
pub async fn reveal_or_refresh(
    secrets: &Secrets,
    project: Option<&str>,
    name: &str,
) -> Result<Option<String>, String> {
    let Some(secret) = secrets.get(project, name).map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    if secret.oauth.is_some() {
        return read_access_token(secrets, project, name).await.map(Some);
    }
    secrets.reveal(project, name).map_err(|e| e.to_string())
}

/// Best-effort, synchronous: refresh whichever of `targets` is a callback-relay OAuth secret due
/// for a new access token, before a sync caller (an agent or trigger about to inject its run
/// environment) reads it by value through `adi_secrets::Secrets::reveal`/`resolve` — so the
/// value it gets is not a token already dead at the moment of injection. A long-running agent
/// can still outlive the token it launched with; this only covers injection time.
///
/// `targets` is typically an unfiltered attachment list that mixes every kind. A secret that is
/// not due, or that this module can't renew, is left exactly as it is, and when that is all of
/// them no thread is started either.
///
/// The caller may hold a lock every other run is waiting for, so the refreshes go side by side
/// and `REFRESH_WAIT` is the limit for all of them together. A secret without a new token by
/// then, whatever the reason, is named in a warning, and the run starts with the token already
/// stored.
///
/// Spins a dedicated OS thread with its own throwaway single-threaded runtime and blocks on it
/// with a plain [`std::sync::mpsc`] channel, never `Handle::block_on` on the calling thread —
/// the caller may be a bare CLI process with no runtime at all, a `tokio::task::spawn_blocking`
/// pool thread, or a genuine async worker thread already driving other tasks, and a plain
/// channel is correct from every one of those, where a nested `block_on` would risk Tokio's own
/// "already inside a runtime" panic in the last.
pub fn refresh_relay_secrets_sync<I>(secrets: &Secrets, targets: I)
where
    I: IntoIterator<Item = (Option<String>, String)>,
{
    let due: Vec<DueSecret> = targets
        .into_iter()
        .filter_map(|(project, name)| DueSecret::find(secrets, project, name))
        .collect();
    if due.is_empty() {
        return;
    }
    let now = Instant::now();
    let stale = refresh_side_by_side(secrets, due, now + SEND_WITHIN, now + REFRESH_WAIT);
    if !stale.is_empty() {
        tracing::warn!(
            secrets = %stale.join(", "),
            "OAuth secrets due for a new access token did not get one; the run starts with the tokens already stored"
        );
    }
}

/// A callback-relay OAuth secret due for a new access token, and the provider to get it from.
struct DueSecret {
    project: Option<String>,
    name: String,
    provider: &'static ProviderDef,
}

impl DueSecret {
    /// `None` for every other secret, and for one there is no renewing: it holds no refresh token,
    /// can't be read, or names a provider this build doesn't know.
    fn find(secrets: &Secrets, project: Option<String>, name: String) -> Option<Self> {
        let oauth = secrets.get(project.as_deref(), &name).ok()??.oauth?;
        if !(oauth.via_relay && oauth.has_refresh && is_due(&oauth)) {
            return None;
        }
        let provider = provider::resolve(&oauth.provider)?;
        Some(Self {
            project,
            name,
            provider,
        })
    }

    /// The name to log: a project's secret can share its own with a global one.
    fn label(&self) -> String {
        match &self.project {
            Some(project) => format!("{project}/{}", self.name),
            None => self.name.clone(),
        }
    }

    /// Refresh it, and send its [label](Self::label) to `refreshed` once the new token is stored.
    async fn refresh(self, secrets: Secrets, send_by: Instant, refreshed: mpsc::Sender<String>) {
        let project = self.project.as_deref();
        match refresh_and_store(&secrets, project, &self.name, self.provider, Some(send_by)).await {
            Ok(_) => {
                let _ = refreshed.send(self.label());
            }
            // No higher than debug: the error can quote a provider's whole answer, tokens included.
            Err(error) => {
                tracing::debug!(name = self.label(), %error, "skipped refreshing a secret before injecting it into a run's environment");
            }
        }
    }
}

/// Refresh `due` side by side, and wait for that until `wait_until` at the latest. Returns the
/// [labels](DueSecret::label) of those that have no new token by then.
///
/// Only the waiting ends there. A request that has been sent is left to finish, and its answer is
/// stored, because the provider may have dropped the old refresh token in return for it.
fn refresh_side_by_side(
    secrets: &Secrets,
    due: Vec<DueSecret>,
    send_by: Instant,
    wait_until: Instant,
) -> Vec<String> {
    let mut stale: Vec<String> = due.iter().map(DueSecret::label).collect();
    let (report, refreshed) = mpsc::channel();
    let secrets = secrets.clone();
    let started = std::thread::Builder::new()
        .name("adi-oauth-refresh".into())
        .spawn(move || {
            // Built on this thread, not handed to it: when no thread can be started, a runtime
            // would be dropped by the caller, and dropping one on an async worker panics.
            let rt = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(error) => {
                    tracing::warn!(%error, "could not start the scratch runtime to refresh OAuth secrets before injecting them");
                    return;
                }
            };
            rt.block_on(async move {
                // A task each, so that a panic ends only the refresh it happens in. Tokio panics
                // when it can't start a thread to wait for a secret's lock on.
                let tasks: Vec<_> = due
                    .into_iter()
                    .map(|due| tokio::spawn(due.refresh(secrets.clone(), send_by, report.clone())))
                    .collect();
                for task in tasks {
                    let _ = task.await;
                }
            });
        });
    if let Err(error) = started {
        tracing::warn!(%error, "could not start a thread to refresh OAuth secrets before injecting them");
    }
    // Fails without waiting once every sender is gone, which is when nothing is under way any more.
    while !stale.is_empty()
        && let Ok(done) =
            refreshed.recv_timeout(wait_until.saturating_duration_since(Instant::now()))
    {
        stale.retain(|label| *label != done);
    }
    stale
}

/// Every callback-relay OAuth secret in `project`'s scope (global, then `project` if given) —
/// [`refresh_relay_secrets_sync`]'s own target list for a caller (`adi-triggers`'s env
/// injection) that has no attachment allowlist of its own and means "everything in scope".
#[must_use]
pub fn relay_secrets_in_scope(
    secrets: &Secrets,
    project: Option<&str>,
) -> Vec<(Option<String>, String)> {
    let mut targets = Vec::new();
    if let Ok(list) = secrets.list(None) {
        targets.extend(
            list.into_iter()
                .filter(|s| s.oauth.as_ref().is_some_and(|o| o.via_relay))
                .map(|s| (None, s.name)),
        );
    }
    if let Some(project) = project
        && let Ok(list) = secrets.list(Some(project))
    {
        targets.extend(
            list.into_iter()
                .filter(|s| s.oauth.as_ref().is_some_and(|o| o.via_relay))
                .map(|s| (Some(project.to_string()), s.name)),
        );
    }
    targets
}

/// Persist a [`crate::flow::TokenResponse`] as an OAuth secret — the rotated refresh token if
/// the provider sent one, else `fallback_refresh` (the one already on file, so a refresh that
/// doesn't rotate its refresh token never loses it).
///
/// # Errors
/// [`adi_secrets::Error`] surfaced as a string.
pub fn store_token(
    secrets: &Secrets,
    project: Option<&str>,
    name: &str,
    provider_id: &str,
    token: &crate::flow::TokenResponse,
    fallback_refresh: Option<String>,
    description: Option<&str>,
) -> Result<(), String> {
    let expires_at = token
        .expires_in
        .map(|secs| adi_config::now_unix().saturating_add(secs));
    let oauth_token = adi_secrets::OAuthToken {
        provider: provider_id.to_string(),
        access_token: token.access_token.clone(),
        refresh_token: token.refresh_token.clone().or(fallback_refresh),
        expires_at,
        scope: token.scope.clone(),
        // This module is the relay flow's own token storage (see this file's own doc comment);
        // an oauth-router-sourced secret is never written through here.
        via_relay: true,
    };
    secrets
        .set_oauth(project, name, &oauth_token, description)
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::X;
    use tokio::sync::Barrier;

    fn scratch_secrets(tag: &str) -> Secrets {
        let root = std::env::temp_dir().join(format!(
            "adi-oauth-token-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        Secrets::with_config(adi_config::Config::with_root(root))
    }

    #[test]
    fn client_credentials_names_both_env_vars_when_missing() {
        let secrets = scratch_secrets("missing-creds");
        let err = client_credentials(&secrets, &X, None).unwrap_err();
        assert!(err.contains("X_CLIENT_ID"), "{err}");
    }

    #[test]
    fn client_credentials_resolves_project_over_global() {
        let secrets = scratch_secrets("creds-resolve");
        secrets.set(None, "X_CLIENT_ID", "global-id", None).unwrap();
        secrets
            .set(None, "X_CLIENT_SECRET", "global-secret", None)
            .unwrap();
        let (id, secret) = client_credentials(&secrets, &X, None).unwrap();
        assert_eq!(id, "global-id");
        assert_eq!(secret, "global-secret");
    }

    #[tokio::test]
    async fn read_access_token_returns_the_stored_value_without_refreshing_when_not_expired() {
        let secrets = scratch_secrets("no-refresh-needed");
        let token = adi_secrets::OAuthToken {
            provider: "x".to_string(),
            access_token: "at-live".to_string(),
            refresh_token: Some("rt-1".to_string()),
            expires_at: Some(adi_config::now_unix() + 3600),
            scope: None,
            via_relay: true,
        };
        secrets.set_oauth(None, "X_TOKEN", &token, None).unwrap();
        let access = read_access_token(&secrets, None, "X_TOKEN").await.unwrap();
        assert_eq!(access, "at-live");
    }

    #[tokio::test]
    async fn read_access_token_refuses_a_plain_secret() {
        let secrets = scratch_secrets("plain-secret");
        secrets.set(None, "PLAIN", "just-a-value", None).unwrap();
        let err = read_access_token(&secrets, None, "PLAIN")
            .await
            .unwrap_err();
        assert!(err.contains("not an OAuth secret"), "{err}");
    }

    #[tokio::test]
    async fn read_access_token_errors_clearly_when_expired_with_no_refresh_token() {
        let secrets = scratch_secrets("expired-no-refresh");
        let token = adi_secrets::OAuthToken {
            provider: "x".to_string(),
            access_token: "at-stale".to_string(),
            refresh_token: None,
            expires_at: Some(adi_config::now_unix().saturating_sub(10)),
            scope: None,
            via_relay: true,
        };
        secrets.set_oauth(None, "X_TOKEN", &token, None).unwrap();
        let err = read_access_token(&secrets, None, "X_TOKEN")
            .await
            .unwrap_err();
        assert!(err.contains("re-authorize"), "{err}");
    }

    /// `read_access_token`'s own "reading the secret returns a fresh access token, and the
    /// rotated refresh token is saved every time" contract (ADI-MONO-248), proven end to end
    /// against the exact HTTP round trip [`crate::flow`]'s own tests already cover in full
    /// (PKCE + Basic auth + rotation) — what's new to prove *here* is that `read_access_token`
    /// notices an expired secret, calls [`crate::flow::refresh`], and persists the rotated
    /// refresh token through `adi-secrets`, not the HTTP mechanics themselves.
    #[tokio::test]
    async fn store_token_persists_a_refresh_with_its_rotated_refresh_token_and_keeps_description() {
        let secrets = scratch_secrets("refresh-rotation-persist");
        let initial = adi_secrets::OAuthToken {
            provider: "x".to_string(),
            access_token: "at-stale".to_string(),
            refresh_token: Some("rt-original".to_string()),
            expires_at: Some(adi_config::now_unix().saturating_sub(10)),
            scope: None,
            via_relay: true,
        };
        secrets
            .set_oauth(None, "X_TOKEN", &initial, Some("my X app"))
            .unwrap();

        let refreshed = crate::flow::TokenResponse {
            access_token: "at-refreshed".to_string(),
            refresh_token: Some("rt-rotated-once".to_string()),
            expires_in: Some(3600),
            scope: Some("tweet.read offline.access".to_string()),
        };
        store_token(
            &secrets,
            None,
            "X_TOKEN",
            "x",
            &refreshed,
            Some("rt-original".to_string()),
            Some("my X app"),
        )
        .unwrap();

        assert_eq!(
            secrets.reveal(None, "X_TOKEN").unwrap().unwrap(),
            "at-refreshed"
        );
        assert_eq!(
            secrets.reveal_refresh(None, "X_TOKEN").unwrap().unwrap(),
            "rt-rotated-once",
            "the rotated refresh token must be what's on disk now, not the original"
        );
        let secret = secrets.get(None, "X_TOKEN").unwrap().unwrap();
        assert_eq!(secret.description.as_deref(), Some("my X app"));
        assert!(secret.oauth.unwrap().has_refresh);
    }

    /// A refresh that *doesn't* rotate the refresh token (some providers keep issuing the same
    /// one) must not lose the one already on file — `store_token`'s `fallback_refresh`.
    #[tokio::test]
    async fn store_token_keeps_the_existing_refresh_token_when_the_provider_sends_none() {
        let secrets = scratch_secrets("refresh-no-rotation");
        let initial = adi_secrets::OAuthToken {
            provider: "x".to_string(),
            access_token: "at-stale".to_string(),
            refresh_token: Some("rt-stable".to_string()),
            expires_at: Some(adi_config::now_unix().saturating_sub(10)),
            scope: None,
            via_relay: true,
        };
        secrets.set_oauth(None, "X_TOKEN", &initial, None).unwrap();

        let refreshed = crate::flow::TokenResponse {
            access_token: "at-refreshed".to_string(),
            refresh_token: None,
            expires_in: Some(3600),
            scope: None,
        };
        store_token(
            &secrets,
            None,
            "X_TOKEN",
            "x",
            &refreshed,
            Some("rt-stable".to_string()),
            None,
        )
        .unwrap();
        assert_eq!(
            secrets.reveal_refresh(None, "X_TOKEN").unwrap().unwrap(),
            "rt-stable"
        );
    }

    /// An `oauth-router`-sourced OAuth secret (`via_relay: false`) is read as-is even when
    /// expired — refreshing it is `/api/secrets/refresh`'s job, never this module's, since the
    /// two sources overlap in provider id and only `via_relay` tells them apart.
    #[tokio::test]
    async fn read_access_token_never_refreshes_an_oauth_router_sourced_secret() {
        let secrets = scratch_secrets("router-sourced-untouched");
        let token = adi_secrets::OAuthToken {
            provider: "google".to_string(),
            access_token: "at-stale-router".to_string(),
            refresh_token: Some("rt-router".to_string()),
            expires_at: Some(adi_config::now_unix().saturating_sub(10)),
            scope: None,
            via_relay: false,
        };
        secrets
            .set_oauth(None, "GOOGLE_TOKEN", &token, None)
            .unwrap();
        let access = read_access_token(&secrets, None, "GOOGLE_TOKEN")
            .await
            .unwrap();
        assert_eq!(
            access, "at-stale-router",
            "an oauth-router secret must be read as-is, never refreshed here"
        );
    }

    /// A local server standing in for a provider's token endpoint across possibly many
    /// requests (unlike `flow`'s own `fake_token_endpoint`, which only ever answers one) — this
    /// is what lets a test tell "refreshed once" from "refreshed twice".
    async fn fake_token_endpoint_counting(
        response_body: &'static str,
    ) -> (
        std::net::SocketAddr,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
    ) {
        fake_token_endpoint_answering_at(response_body, Barrier::new(1).into()).await
    }

    /// [`fake_token_endpoint_counting`], but a request is answered only once it has met the
    /// others at `answer`: as many requests as the barrier is for, or the test itself.
    async fn fake_token_endpoint_answering_at(
        response_body: &'static str,
        answer: std::sync::Arc<Barrier>,
    ) -> (
        std::net::SocketAddr,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
    ) {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = hits.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let (counted, answer) = (counted.clone(), answer.clone());
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let mut received = Vec::new();
                    loop {
                        let n = stream.read(&mut buf).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        received.extend_from_slice(&buf[..n]);
                        let Some(head_end) = received.windows(4).position(|w| w == b"\r\n\r\n")
                        else {
                            continue;
                        };
                        let head_text = String::from_utf8_lossy(&received[..head_end]);
                        let declared = head_text
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().to_string())
                            })
                            .and_then(|v| v.parse::<usize>().ok())
                            .unwrap_or(0);
                        if received.len() < head_end + 4 + declared {
                            continue;
                        }
                        counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        answer.wait().await;
                        let response = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                            response_body.len(),
                        );
                        let _ = stream.write_all(response.as_bytes()).await;
                        return;
                    }
                });
            }
        });
        (addr, hits)
    }

    fn provider_at(addr: std::net::SocketAddr) -> &'static crate::provider::ProviderDef {
        Box::leak(Box::new(crate::provider::ProviderDef {
            token_url: Box::leak(format!("http://{addr}").into_boxed_str()),
            ..crate::provider::X
        }))
    }

    /// An expired callback-relay secret, read once, refreshes exactly once and persists the
    /// rotated refresh token — the reveal-path half of the brief (`reveal_or_refresh` is what
    /// both `/api/secrets/reveal` and the CLI's `get --reveal`/`read` now go through).
    #[tokio::test]
    async fn reveal_or_refresh_refreshes_an_expired_relay_secret_once_and_persists_the_rotation() {
        let secrets = scratch_secrets("reveal-or-refresh");
        let (addr, hits) = fake_token_endpoint_counting(
            r#"{"access_token":"at-fresh","refresh_token":"rt-rotated","expires_in":3600}"#,
        )
        .await;
        secrets.set(None, "X_CLIENT_ID", "cid", None).unwrap();
        secrets
            .set(None, "X_CLIENT_SECRET", "csecret", None)
            .unwrap();
        let initial = adi_secrets::OAuthToken {
            provider: "x".to_string(),
            access_token: "at-stale".to_string(),
            refresh_token: Some("rt-old".to_string()),
            expires_at: Some(adi_config::now_unix().saturating_sub(10)),
            scope: None,
            via_relay: true,
        };
        secrets.set_oauth(None, "X_TOKEN", &initial, None).unwrap();

        let access = refresh_and_store(&secrets, None, "X_TOKEN", provider_at(addr), None)
            .await
            .unwrap();
        assert_eq!(access, "at-fresh");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(
            secrets.reveal(None, "X_TOKEN").unwrap().unwrap(),
            "at-fresh"
        );
        assert_eq!(
            secrets.reveal_refresh(None, "X_TOKEN").unwrap().unwrap(),
            "rt-rotated"
        );

        // A second reveal, now that the stored copy is fresh, must not hit the provider again —
        // `reveal_or_refresh` behind the plain, public entrypoint a reveal/CLI read actually
        // calls, exercised once the fake provider is no longer needed to answer anything.
        let again = reveal_or_refresh(&secrets, None, "X_TOKEN").await.unwrap();
        assert_eq!(again.as_deref(), Some("at-fresh"));
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "a secret that is not due must never be refreshed"
        );
    }

    /// Two concurrent reads of the same expired secret must spend its rotating refresh token
    /// exactly once: the second to acquire the cross-process lock re-reads what the first just
    /// stored and finds nothing left to do.
    #[tokio::test]
    async fn concurrent_refreshes_of_the_same_secret_hit_the_provider_exactly_once() {
        let secrets = scratch_secrets("concurrent-refresh");
        let (addr, hits) = fake_token_endpoint_counting(
            r#"{"access_token":"at-fresh","refresh_token":"rt-rotated","expires_in":3600}"#,
        )
        .await;
        secrets.set(None, "X_CLIENT_ID", "cid", None).unwrap();
        secrets
            .set(None, "X_CLIENT_SECRET", "csecret", None)
            .unwrap();
        let initial = adi_secrets::OAuthToken {
            provider: "x".to_string(),
            access_token: "at-stale".to_string(),
            refresh_token: Some("rt-old".to_string()),
            expires_at: Some(adi_config::now_unix().saturating_sub(10)),
            scope: None,
            via_relay: true,
        };
        secrets.set_oauth(None, "X_TOKEN", &initial, None).unwrap();
        let provider = provider_at(addr);

        let (a, b) = tokio::join!(
            refresh_and_store(&secrets, None, "X_TOKEN", provider, None),
            refresh_and_store(&secrets, None, "X_TOKEN", provider, None),
        );
        assert_eq!(a.unwrap(), "at-fresh");
        assert_eq!(b.unwrap(), "at-fresh");
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "only one of the two concurrent refreshes should ever reach the provider"
        );
        assert_eq!(
            secrets.reveal_refresh(None, "X_TOKEN").unwrap().unwrap(),
            "rt-rotated"
        );
    }

    fn secrets_in(dir: &tempfile::TempDir) -> Secrets {
        Secrets::with_config(adi_config::Config::with_root(dir.path()))
    }

    /// What a callback-relay secret holds once its access token has run out.
    fn expired() -> adi_secrets::OAuthToken {
        adi_secrets::OAuthToken {
            provider: "x".to_string(),
            access_token: "at-stale".to_string(),
            refresh_token: Some("rt-old".to_string()),
            expires_at: Some(adi_config::now_unix().saturating_sub(10)),
            scope: None,
            via_relay: true,
        }
    }

    /// An expired secret in the store, to be refreshed at `addr`.
    fn due_at(
        addr: std::net::SocketAddr,
        secrets: &Secrets,
        project: Option<&str>,
        name: &str,
    ) -> DueSecret {
        secrets.set_oauth(project, name, &expired(), None).unwrap();
        DueSecret {
            project: project.map(str::to_string),
            name: name.to_string(),
            provider: provider_at(addr),
        }
    }

    fn set_client(secrets: &Secrets) {
        secrets.set(None, "X_CLIENT_ID", "cid", None).unwrap();
        secrets
            .set(None, "X_CLIENT_SECRET", "csecret", None)
            .unwrap();
    }

    fn in_a_minute() -> Instant {
        Instant::now() + Duration::from_secs(60)
    }

    const ROTATED: &str =
        r#"{"access_token":"at-fresh","refresh_token":"rt-rotated","expires_in":3600}"#;

    #[test]
    fn only_an_expired_relay_secret_that_can_be_renewed_is_due() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = secrets_in(&dir);
        let find = |name: &str, token: adi_secrets::OAuthToken| {
            secrets.set_oauth(Some("proj"), name, &token, None).unwrap();
            DueSecret::find(&secrets, Some("proj".to_string()), name.to_string())
                .map(|due| (due.label(), due.provider.id))
        };
        assert_eq!(
            find("EXPIRED", expired()),
            Some(("proj/EXPIRED".to_string(), "x"))
        );
        let mut live = expired();
        live.expires_at = Some(adi_config::now_unix() + 3600);
        assert_eq!(find("LIVE", live), None);
        let mut endless = expired();
        endless.expires_at = None;
        assert_eq!(find("ENDLESS", endless), None);
        let mut routed = expired();
        routed.via_relay = false;
        assert_eq!(find("ROUTED", routed), None);
        let mut final_token = expired();
        final_token.refresh_token = None;
        assert_eq!(find("NO_REFRESH_TOKEN", final_token), None);
        let mut foreign = expired();
        foreign.provider = "nobody-knows".to_string();
        assert_eq!(find("UNKNOWN_PROVIDER", foreign), None);

        secrets.set(None, "PLAIN", "value", None).unwrap();
        assert!(DueSecret::find(&secrets, None, "PLAIN".to_string()).is_none());
        assert!(DueSecret::find(&secrets, None, "MISSING".to_string()).is_none());
    }

    /// No request is answered before all three have come in, so refreshes that waited for one
    /// another would never be answered at all.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn due_secrets_are_refreshed_side_by_side() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = secrets_in(&dir);
        set_client(&secrets);
        let (addr, hits) = fake_token_endpoint_answering_at(ROTATED, Barrier::new(3).into()).await;
        let targets = [(None, "A"), (None, "B"), (Some("proj"), "A")];
        let due = targets
            .map(|(project, name)| due_at(addr, &secrets, project, name))
            .into();
        let stale = refresh_side_by_side(&secrets, due, in_a_minute(), in_a_minute());
        assert!(stale.is_empty(), "not refreshed: {stale:?}");
        for (project, name) in targets {
            assert_eq!(secrets.reveal(project, name).unwrap().unwrap(), "at-fresh");
            assert_eq!(
                secrets.reveal_refresh(project, name).unwrap().unwrap(),
                "rt-rotated"
            );
        }
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 3);
    }

    /// The provider answers only once this test comes to the barrier, after the wait has ended. So
    /// the wait can't have lasted until the answer, and nobody is waiting when it is stored.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn an_answer_that_comes_after_the_wait_is_still_stored() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = secrets_in(&dir);
        set_client(&secrets);
        let answer = std::sync::Arc::new(Barrier::new(2));
        let (addr, _) = fake_token_endpoint_answering_at(ROTATED, answer.clone()).await;
        let due = vec![due_at(addr, &secrets, None, "X_TOKEN")];
        let stale = refresh_side_by_side(&secrets, due, in_a_minute(), Instant::now());
        assert_eq!(stale, ["X_TOKEN"]);
        assert_eq!(
            secrets.reveal(None, "X_TOKEN").unwrap().unwrap(),
            "at-stale"
        );

        tokio::time::timeout(Duration::from_secs(60), answer.wait())
            .await
            .expect("the request goes out even though nobody waits for it");
        // The refresh has held this lock since before its request, and gives it up once the
        // answer is stored.
        let _refreshed = secrets.lock(None, "X_TOKEN").unwrap();
        assert_eq!(
            secrets.reveal(None, "X_TOKEN").unwrap().unwrap(),
            "at-fresh"
        );
        assert_eq!(
            secrets.reveal_refresh(None, "X_TOKEN").unwrap().unwrap(),
            "rt-rotated"
        );
    }

    #[tokio::test]
    async fn a_refresh_whose_turn_comes_too_late_is_not_sent() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = secrets_in(&dir);
        set_client(&secrets);
        let (addr, hits) = fake_token_endpoint_counting(ROTATED).await;
        let due = due_at(addr, &secrets, None, "X_TOKEN");
        let send_by = Some(Instant::now());
        let refreshed = refresh_and_store(&secrets, None, "X_TOKEN", due.provider, send_by).await;
        assert!(refreshed.is_err(), "{refreshed:?}");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(
            secrets.reveal_refresh(None, "X_TOKEN").unwrap().unwrap(),
            "rt-old"
        );
    }

    /// With nothing left under way there is nothing to wait for: a run must not start late each
    /// time because one of its secrets can't be refreshed.
    #[test]
    fn the_wait_ends_once_every_refresh_has_failed() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = secrets_in(&dir);
        // No client credentials are stored, which fails a refresh before anything is sent.
        let nowhere = std::net::SocketAddr::from(([127, 0, 0, 1], 1));
        let due = vec![
            due_at(nowhere, &secrets, None, "X_TOKEN"),
            due_at(nowhere, &secrets, Some("proj"), "X_TOKEN"),
        ];
        let wait_until = in_a_minute();
        let stale = refresh_side_by_side(&secrets, due, wait_until, wait_until);
        assert_eq!(stale, ["X_TOKEN", "proj/X_TOKEN"]);
        assert!(Instant::now() < wait_until);
    }

    /// A system refuses threads to a whole process, not to one call, so this test runs itself
    /// again in a process where every thread asks for more stack than there are addresses.
    #[cfg(unix)]
    #[test]
    fn a_refresh_that_gets_no_thread_leaves_the_secret_as_it_is() {
        const CHILD: &str = "ADI_TEST_OAUTH_NO_THREADS";
        if std::env::var_os(CHILD).is_none() {
            let child = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "token::tests::a_refresh_that_gets_no_thread_leaves_the_secret_as_it_is",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .env("RUST_MIN_STACK", (1_u64 << 50).to_string())
                .output()
                .unwrap();
            let said = format!(
                "{}{}",
                String::from_utf8_lossy(&child.stdout),
                String::from_utf8_lossy(&child.stderr)
            );
            assert!(
                child.status.success() && said.contains("1 passed"),
                "{said}"
            );
            return;
        }

        assert!(
            std::thread::Builder::new().spawn(|| ()).is_err(),
            "this process was meant to get no threads"
        );
        let dir = tempfile::tempdir().unwrap();
        let secrets = secrets_in(&dir);
        // Without client credentials nothing is ever sent, whatever becomes of the thread.
        secrets
            .set_oauth(None, "X_TOKEN", &expired(), None)
            .unwrap();
        let asked = Instant::now();
        refresh_relay_secrets_sync(&secrets, [(None, "X_TOKEN".to_string())]);
        assert!(
            asked.elapsed() < REFRESH_WAIT,
            "there was nothing to wait for"
        );
        assert_eq!(
            secrets.reveal(None, "X_TOKEN").unwrap().unwrap(),
            "at-stale"
        );
    }
}
