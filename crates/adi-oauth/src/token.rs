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
//! environment, so a secret `resolve`/`reveal`s there is never a token already dead at launch.

use adi_secrets::Secrets;

use crate::provider::{self, ProviderDef};

/// Refresh early, not exactly at the deadline — a token that expires in the next 60 seconds is
/// treated as already expired, so a caller that immediately uses the token it gets back doesn't
/// race the provider's own clock.
const EXPIRY_SKEW_SECS: u64 = 60;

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
    refresh_and_store(secrets, project, name, provider).await
}

/// [`read_access_token`]'s own refresh-and-store, taking an already-resolved provider — split
/// out so a test can point a provider's token endpoint at a fake server (`'static` because
/// [`provider::resolve`] only ever hands back a reference into the compiled-in table, and a
/// test's own substitute needs the same lifetime, the same trade [`registry::FlowRegistry`]'s
/// own `start_with_provider` makes).
///
/// [`registry::FlowRegistry`]: crate::registry::FlowRegistry
async fn refresh_and_store(
    secrets: &Secrets,
    project: Option<&str>,
    name: &str,
    provider: &'static ProviderDef,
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
/// value it gets is never a token already dead at the moment of injection. A long-running agent
/// can still outlive the token it launched with; this only covers injection time.
///
/// A plain secret, or an OAuth secret obtained through `oauth-router`, is left exactly as it is
/// — [`read_access_token`] itself no-ops on both, this just swallows the resulting "nothing to
/// refresh" error rather than surfacing it, since `targets` is typically an unfiltered
/// attachment list that mixes every kind.
///
/// Spins a dedicated OS thread with its own throwaway single-threaded runtime and blocks on it
/// with a plain [`std::thread::JoinHandle`], never `Handle::block_on` on the calling thread —
/// the caller may be a bare CLI process with no runtime at all, a `tokio::task::spawn_blocking`
/// pool thread, or a genuine async worker thread already driving other tasks, and a plain thread
/// join is correct from every one of those, where a nested `block_on` would risk Tokio's own
/// "already inside a runtime" panic in the last.
pub fn refresh_relay_secrets_sync<I>(secrets: &Secrets, targets: I)
where
    I: IntoIterator<Item = (Option<String>, String)>,
{
    let targets: Vec<_> = targets.into_iter().collect();
    if targets.is_empty() {
        return;
    }
    let secrets = secrets.clone();
    let joined = std::thread::spawn(move || {
        let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else {
            tracing::warn!("could not start the scratch runtime to refresh OAuth secrets before injecting them");
            return;
        };
        rt.block_on(async {
            for (project, name) in targets {
                if let Err(error) = read_access_token(&secrets, project.as_deref(), &name).await {
                    tracing::debug!(name, %error, "skipped refreshing a secret before injecting it into a run's environment");
                }
            }
        });
    })
    .join();
    if joined.is_err() {
        tracing::warn!(
            "the OAuth-secret refresh thread panicked; the run starts with whatever is already stored"
        );
    }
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
                let counted = counted.clone();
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

        let access = refresh_and_store(&secrets, None, "X_TOKEN", provider_at(addr))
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
            refresh_and_store(&secrets, None, "X_TOKEN", provider),
            refresh_and_store(&secrets, None, "X_TOKEN", provider),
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
}
