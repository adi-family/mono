//! The provider registry: public, deployment-independent facts about an OAuth 2.0 provider —
//! the authorize/token endpoints, default scopes, whether it needs PKCE, and how it
//! authenticates at the token endpoint. This is the same shape `apps/oauth-router/src/providers.ts`
//! settled on, moved node-side (ADI-MONO-248): adding a provider is copying a block here, never
//! touching [`crate::flow`]. Credentials never live here — they're read from `adi-secrets` at
//! flow time, under `<PROVIDER>_CLIENT_ID`/`<PROVIDER>_CLIENT_SECRET`.

/// How a provider authenticates at its token endpoint. `Body` (the historical default) sends
/// `client_id`/`client_secret` as form fields; `Basic` sends them as an `Authorization: Basic`
/// header and omits them from the body — what a confidential client like X's requires, for
/// both the code exchange and a refresh.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenAuth {
    Body,
    Basic,
}

/// One provider's public facts — `'static` because the registry is a fixed, compiled-in table,
/// not something a deployment configures.
#[derive(Debug, Clone, Copy)]
pub struct ProviderDef {
    /// Registry key, also the `--provider` value and the env-var prefix
    /// (`<ID.to_uppercase()>_CLIENT_ID`/`_CLIENT_SECRET`).
    pub id: &'static str,
    /// Authorization endpoint the browser is sent to.
    pub auth_url: &'static str,
    /// Token endpoint the code (or a refresh token) is exchanged at, node-to-provider.
    pub token_url: &'static str,
    /// Scopes requested when a flow doesn't override them.
    pub default_scopes: &'static [&'static str],
    /// Whether this provider requires PKCE (RFC 7636): a `code_challenge`/`code_challenge_method`
    /// on the authorize request, and the matching `code_verifier` at the token exchange.
    pub pkce: bool,
    /// How the client authenticates at the token endpoint — see [`TokenAuth`].
    pub token_auth: TokenAuth,
    /// Extra static params appended to the authorize URL (e.g. Google's `access_type`).
    pub auth_params: &'static [(&'static str, &'static str)],
}

/// Built-in providers. Add more by copying a block — see this module's own doc comment.
pub const PROVIDERS: &[ProviderDef] = &[GOOGLE, GITHUB, SLACK, X];

pub const GOOGLE: ProviderDef = ProviderDef {
    id: "google",
    auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    default_scopes: &["openid", "email", "profile"],
    pkce: false,
    token_auth: TokenAuth::Body,
    // access_type=offline + prompt=consent are what make Google return a refresh_token.
    auth_params: &[("access_type", "offline"), ("prompt", "consent")],
};

pub const GITHUB: ProviderDef = ProviderDef {
    id: "github",
    auth_url: "https://github.com/login/oauth/authorize",
    token_url: "https://github.com/login/oauth/access_token",
    default_scopes: &["read:user", "user:email"],
    pkce: false,
    token_auth: TokenAuth::Body,
    auth_params: &[],
};

pub const SLACK: ProviderDef = ProviderDef {
    id: "slack",
    auth_url: "https://slack.com/oauth/v2/authorize",
    token_url: "https://slack.com/api/oauth.v2.access",
    // A Slack app's own scopes are app-specific (there is no universal default) — a flow must
    // pass `--scope` for Slack; see `flow::start`'s own empty-scopes check.
    default_scopes: &[],
    pkce: false,
    token_auth: TokenAuth::Body,
    auth_params: &[],
};

/// X (`developer.x.com`) OAuth 2.0: a confidential client, PKCE-mandatory, Basic auth at the
/// token endpoint — the task's own worked example (ADI-MONO-248). `offline.access` is what
/// makes X hand back a refresh token.
pub const X: ProviderDef = ProviderDef {
    id: "x",
    auth_url: "https://x.com/i/oauth2/authorize",
    token_url: "https://api.x.com/2/oauth2/token",
    default_scopes: &["tweet.read", "tweet.write", "users.read", "offline.access"],
    pkce: true,
    token_auth: TokenAuth::Basic,
    auth_params: &[],
};

/// Look up a provider by id (case-insensitive).
#[must_use]
pub fn resolve(id: &str) -> Option<&'static ProviderDef> {
    PROVIDERS.iter().find(|p| p.id.eq_ignore_ascii_case(id))
}

impl ProviderDef {
    /// The `adi-secrets` env-var names a flow reads its client credentials from —
    /// `<ID_UPPER>_CLIENT_ID`/`_CLIENT_SECRET`, the exact convention
    /// `apps/oauth-router` already uses, moved node-side.
    #[must_use]
    pub fn client_id_key(&self) -> String {
        format!("{}_CLIENT_ID", self.id.to_ascii_uppercase())
    }

    #[must_use]
    pub fn client_secret_key(&self) -> String {
        format!("{}_CLIENT_SECRET", self.id.to_ascii_uppercase())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_is_case_insensitive_and_covers_the_builtins() {
        assert_eq!(resolve("x").unwrap().id, "x");
        assert_eq!(resolve("X").unwrap().id, "x");
        assert_eq!(resolve("Google").unwrap().id, "google");
        assert!(resolve("not-a-real-provider").is_none());
    }

    #[test]
    fn x_requires_pkce_and_basic_auth_with_offline_access() {
        let x = resolve("x").unwrap();
        assert!(x.pkce);
        assert_eq!(x.token_auth, TokenAuth::Basic);
        assert!(x.default_scopes.contains(&"offline.access"));
    }

    #[test]
    fn google_and_github_need_neither_pkce_nor_basic_auth() {
        for id in ["google", "github"] {
            let p = resolve(id).unwrap();
            assert!(!p.pkce, "{id} should not require pkce");
            assert_eq!(p.token_auth, TokenAuth::Body, "{id} should use body auth");
        }
    }

    #[test]
    fn client_credential_keys_follow_the_uppercase_convention() {
        let x = resolve("x").unwrap();
        assert_eq!(x.client_id_key(), "X_CLIENT_ID");
        assert_eq!(x.client_secret_key(), "X_CLIENT_SECRET");
    }
}
