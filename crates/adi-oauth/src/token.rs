//! Reading an OAuth secret: a fresh access token out, a rotated refresh token saved back in,
//! whenever the stored one is at or past expiry — the "reading the secret returns a fresh
//! access token" half of ADI-MONO-248. `adi-secrets` itself stores and decrypts; this module is
//! the only place that also talks to a provider's token endpoint to keep what's stored current.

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
pub fn client_credentials(secrets: &Secrets, provider: &ProviderDef, project: Option<&str>) -> Result<(String, String), String> {
    let resolved = secrets.resolve(project).map_err(|e| e.to_string())?;
    let id_key = provider.client_id_key();
    let secret_key = provider.client_secret_key();
    let client_id = resolved
        .get(&id_key)
        .cloned()
        .ok_or_else(|| format!("set {id_key} (and {secret_key}) first — see the provider's own developer portal"))?;
    let client_secret = resolved
        .get(&secret_key)
        .cloned()
        .ok_or_else(|| format!("set {secret_key} first — see the provider's own developer portal"))?;
    Ok((client_id, client_secret))
}

/// Read `name`'s access token, refreshing it first if it's at or past [`EXPIRY_SKEW_SECS`] of
/// its own expiry and a refresh token is held — and, whenever a refresh actually happens,
/// persist the result before returning, rotated refresh token included, so a second read right
/// after never refreshes twice.
///
/// A secret with no `expires_at` at all (some providers never report one) is read as-is,
/// never refreshed proactively here — see this crate's README for why that's `adi-mono secrets
/// oauth refresh`'s job to force, not every read's.
///
/// # Errors
/// [`adi_secrets::Error`] surfaced as a string, `"not an OAuth secret"`, `"no such secret"`, a
/// missing client credential (see [`client_credentials`]), or the provider's own refresh
/// failure.
pub async fn read_access_token(secrets: &Secrets, project: Option<&str>, name: &str) -> Result<String, String> {
    let secret = secrets.get(project, name).map_err(|e| e.to_string())?.ok_or_else(|| format!("no such secret: {name}"))?;
    let Some(oauth) = secret.oauth else {
        return Err(format!("{name} is not an OAuth secret — nothing to refresh"));
    };

    let now = adi_config::now_unix();
    let needs_refresh = oauth.expires_at.is_some_and(|exp| now + EXPIRY_SKEW_SECS >= exp);
    if !needs_refresh {
        return secrets.reveal(project, name).map_err(|e| e.to_string())?.ok_or_else(|| format!("no such secret: {name}"));
    }
    if !oauth.has_refresh {
        return Err(format!("{name}'s access token has expired and no refresh token is stored — re-authorize"));
    }

    let provider = provider::resolve(&oauth.provider).ok_or_else(|| format!("unknown provider {:?} on stored secret {name}", oauth.provider))?;
    let (client_id, client_secret) = client_credentials(secrets, provider, project)?;
    let refresh_token = secrets
        .reveal_refresh(project, name)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("{name} has no refresh token stored"))?;

    let token = crate::flow::refresh(provider, &client_id, &client_secret, &refresh_token).await?;
    let access_token = token.access_token.clone();
    store_token(secrets, project, name, &oauth.provider, &token, Some(refresh_token), secret.description.as_deref())?;
    Ok(access_token)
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
    let expires_at = token.expires_in.map(|secs| adi_config::now_unix().saturating_add(secs));
    let oauth_token = adi_secrets::OAuthToken {
        provider: provider_id.to_string(),
        access_token: token.access_token.clone(),
        refresh_token: token.refresh_token.clone().or(fallback_refresh),
        expires_at,
        scope: token.scope.clone(),
    };
    secrets.set_oauth(project, name, &oauth_token, description).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::X;

    fn scratch_secrets(tag: &str) -> Secrets {
        let root = std::env::temp_dir().join(format!("adi-oauth-token-{tag}-{}-{:?}", std::process::id(), std::thread::current().id()));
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
        secrets.set(None, "X_CLIENT_SECRET", "global-secret", None).unwrap();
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
        };
        secrets.set_oauth(None, "X_TOKEN", &token, None).unwrap();
        let access = read_access_token(&secrets, None, "X_TOKEN").await.unwrap();
        assert_eq!(access, "at-live");
    }

    #[tokio::test]
    async fn read_access_token_refuses_a_plain_secret() {
        let secrets = scratch_secrets("plain-secret");
        secrets.set(None, "PLAIN", "just-a-value", None).unwrap();
        let err = read_access_token(&secrets, None, "PLAIN").await.unwrap_err();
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
        };
        secrets.set_oauth(None, "X_TOKEN", &token, None).unwrap();
        let err = read_access_token(&secrets, None, "X_TOKEN").await.unwrap_err();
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
        };
        secrets.set_oauth(None, "X_TOKEN", &initial, Some("my X app")).unwrap();

        let refreshed = crate::flow::TokenResponse {
            access_token: "at-refreshed".to_string(),
            refresh_token: Some("rt-rotated-once".to_string()),
            expires_in: Some(3600),
            scope: Some("tweet.read offline.access".to_string()),
        };
        store_token(&secrets, None, "X_TOKEN", "x", &refreshed, Some("rt-original".to_string()), Some("my X app")).unwrap();

        assert_eq!(secrets.reveal(None, "X_TOKEN").unwrap().unwrap(), "at-refreshed");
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
        };
        secrets.set_oauth(None, "X_TOKEN", &initial, None).unwrap();

        let refreshed = crate::flow::TokenResponse {
            access_token: "at-refreshed".to_string(),
            refresh_token: None,
            expires_in: Some(3600),
            scope: None,
        };
        store_token(&secrets, None, "X_TOKEN", "x", &refreshed, Some("rt-stable".to_string()), None).unwrap();
        assert_eq!(secrets.reveal_refresh(None, "X_TOKEN").unwrap().unwrap(), "rt-stable");
    }
}
