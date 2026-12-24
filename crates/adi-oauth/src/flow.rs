//! The authorization-code+PKCE mechanics: `state`/verifier generation, the authorize URL, and
//! the token-endpoint exchange/refresh calls — all pure functions over a [`crate::provider::ProviderDef`]
//! and a pair of local credentials, independent of [`crate::registry`]'s orchestration (which
//! calls these) so each is testable against a fake token endpoint on its own.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use base64::Engine as _;
use sha2::{Digest as _, Sha256};

use crate::provider::{ProviderDef, TokenAuth};

/// A URL-safe random string, `n` raw bytes base64url-encoded (no padding) — used for both
/// `state` (16 bytes is plenty for CSRF alone) and a PKCE `code_verifier` (32 bytes base64url
/// encodes to exactly 43 characters, inside RFC 7636's 43-128 char requirement).
///
/// # Panics
/// Never in practice: only if the OS random source itself is unavailable.
#[must_use]
pub fn random_token(n: usize) -> String {
    use rand::TryRng as _;
    let mut bytes = vec![0u8; n];
    rand::rngs::SysRng
        .try_fill_bytes(&mut bytes)
        .expect("the OS random source is unavailable");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// PKCE (RFC 7636) `S256` code challenge for a verifier: `base64url(sha256(verifier))`.
#[must_use]
pub fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

/// What a flow needs to remember locally between "redirect the browser" and "the code came
/// back" — never persisted beyond the flow's own lifetime (see `crate::registry`).
#[derive(Debug, Clone)]
pub struct PendingAuth {
    pub state: String,
    /// `Some` only for a PKCE provider.
    pub code_verifier: Option<String>,
}

/// Build the authorize URL for `provider`, redirecting to `redirect_uri` (the registered
/// callback relay URL) with `scopes` and a freshly generated `state`/verifier.
#[must_use]
pub fn start(
    provider: &ProviderDef,
    redirect_uri: &str,
    client_id: &str,
    scopes: &[String],
) -> (String, PendingAuth) {
    let state = random_token(16);
    let code_verifier = provider.pkce.then(|| random_token(32));

    let mut params: Vec<(String, String)> = vec![
        ("response_type".to_string(), "code".to_string()),
        ("client_id".to_string(), client_id.to_string()),
        ("redirect_uri".to_string(), redirect_uri.to_string()),
        ("scope".to_string(), scopes.join(" ")),
        ("state".to_string(), state.clone()),
    ];
    for (k, v) in provider.auth_params {
        params.push(((*k).to_string(), (*v).to_string()));
    }
    if let Some(verifier) = code_verifier.as_deref() {
        params.push(("code_challenge".to_string(), pkce_challenge(verifier)));
        params.push(("code_challenge_method".to_string(), "S256".to_string()));
    }

    let query = url_encode_form(&params);
    let url = format!("{}?{query}", provider.auth_url);
    (
        url,
        PendingAuth {
            state,
            code_verifier,
        },
    )
}

/// A successful token response, normalized across providers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenResponse {
    pub access_token: String,
    /// `None` when the provider didn't (re)issue one — a refresh that keeps the same refresh
    /// token forever is normal for some providers, so this isn't itself an error.
    pub refresh_token: Option<String>,
    pub expires_in: Option<u64>,
    pub scope: Option<String>,
}

fn ensure_crypto_provider() {
    rustls::crypto::ring::default_provider()
        .install_default()
        .ok();
}

fn http_client() -> reqwest::Client {
    ensure_crypto_provider();
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .unwrap_or_default()
}

/// The token-request body: `extra` plus `client_id`/`client_secret`, *unless* `provider`
/// authenticates with HTTP Basic instead (in which case the credentials belong only in the
/// `Authorization` header — see [`post_token`]).
fn token_body(
    provider: &ProviderDef,
    client_id: &str,
    client_secret: &str,
    extra: &[(&str, &str)],
) -> Vec<(String, String)> {
    let mut fields: Vec<(String, String)> = extra
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect();
    if provider.token_auth == TokenAuth::Body {
        fields.push(("client_id".to_string(), client_id.to_string()));
        fields.push(("client_secret".to_string(), client_secret.to_string()));
    }
    fields
}

fn url_encode_form(params: &[(String, String)]) -> String {
    params
        .iter()
        .map(|(k, v)| format!("{}={}", urlencoding_component(k), urlencoding_component(v)))
        .collect::<Vec<_>>()
        .join("&")
}

/// Percent-encoding good enough for a query string's keys/values — the same unreserved-char
/// allowance `URLSearchParams` uses, no new crate for it.
fn urlencoding_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            b' ' => out.push('+'),
            _ => {
                let _ = write!(out, "%{b:02X}");
            }
        }
    }
    out
}

/// POST `provider.token_url`, Basic-authenticated if `provider.token_auth == Basic`, form body
/// otherwise — shared by [`exchange_code`] and [`refresh`], exactly like
/// `apps/oauth-router/src/router.ts`'s own `postToken` is shared by its exchange and refresh.
///
/// # Errors
/// A short, user-facing reason: a transport failure, a non-2xx response, or one whose body
/// didn't parse as JSON or didn't carry an `access_token`.
async fn post_token(
    provider: &ProviderDef,
    client_id: &str,
    client_secret: &str,
    extra: &[(&str, &str)],
) -> Result<TokenResponse, String> {
    let fields = token_body(provider, client_id, client_secret, extra);
    let body = url_encode_form(&fields);

    let mut req = http_client()
        .post(provider.token_url)
        .header("content-type", "application/x-www-form-urlencoded")
        // GitHub returns form-encoded unless asked for JSON; every other provider used here
        // already returns JSON.
        .header("accept", "application/json");
    if provider.token_auth == TokenAuth::Basic {
        let basic = base64::engine::general_purpose::STANDARD
            .encode(format!("{client_id}:{client_secret}"));
        req = req.header("authorization", format!("Basic {basic}"));
    }
    let resp = req
        .body(body)
        .send()
        .await
        .map_err(|e| format!("could not reach {}: {e}", provider.token_url))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
        format!(
            "{} answered a body that wasn't JSON: {text}",
            provider.token_url
        )
    })?;
    if !status.is_success() {
        let msg = v
            .get("error_description")
            .or_else(|| v.get("error"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("token request failed");
        return Err(format!("{} answered HTTP {status}: {msg}", provider.id));
    }
    let access_token = v
        .get("access_token")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| format!("{} answered no access_token", provider.id))?
        .to_string();
    Ok(TokenResponse {
        access_token,
        refresh_token: v
            .get("refresh_token")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        expires_in: v.get("expires_in").and_then(serde_json::Value::as_u64),
        scope: v
            .get("scope")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
    })
}

/// Exchange an authorization `code` for a token, locally, node-to-provider — never through any
/// intermediary. `code_verifier` is required (and sent) exactly when `provider.pkce` is set;
/// the caller ([`crate::registry`]) is the one holding [`PendingAuth`], so it decides whether to
/// pass one, not this function.
///
/// # Errors
/// See [`post_token`].
pub async fn exchange_code(
    provider: &ProviderDef,
    client_id: &str,
    client_secret: &str,
    code: &str,
    redirect_uri: &str,
    code_verifier: Option<&str>,
) -> Result<TokenResponse, String> {
    let mut extra = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect_uri),
    ];
    if let Some(verifier) = code_verifier {
        extra.push(("code_verifier", verifier));
    }
    post_token(provider, client_id, client_secret, &extra).await
}

/// Mint a fresh access token from a stored refresh token — same Basic/body rule as the original
/// exchange (both hit [`post_token`]).
///
/// # Errors
/// See [`post_token`].
pub async fn refresh(
    provider: &ProviderDef,
    client_id: &str,
    client_secret: &str,
    refresh_token: &str,
) -> Result<TokenResponse, String> {
    post_token(
        provider,
        client_id,
        client_secret,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ],
    )
    .await
}

/// Parse a callback's raw query string (`code=…&state=…` or `error=…&error_description=…`)
/// into a plain map — the shape [`crate::registry`] reads `code`/`state`/`error` out of.
#[must_use]
pub fn parse_query(query: &str) -> BTreeMap<String, String> {
    query
        .split('&')
        .filter(|s| !s.is_empty())
        .map(|pair| {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            (percent_decode(k), percent_decode(v))
        })
        .collect()
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                // Read from the bytes, never sliced out of `s`: the two bytes after a `%` need
                // not end on a char boundary (`%€`), and slicing a `str` there panics.
                if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3])
                    && let Ok(byte) = u8::from_str_radix(hex, 16)
                {
                    out.push(byte);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{GITHUB, X};

    #[test]
    fn start_adds_pkce_params_only_for_a_pkce_provider() {
        let (url, pending) = start(
            &X,
            "https://callback.withadi.dev/cb_1",
            "cid",
            &["tweet.read".to_string()],
        );
        assert!(url.contains("code_challenge="));
        assert!(url.contains("code_challenge_method=S256"));
        assert!(pending.code_verifier.is_some());
        assert_eq!(
            pending.state.len(),
            22,
            "16 raw bytes base64url-encode to 22 chars with no padding"
        );

        let (url, pending) = start(
            &GITHUB,
            "https://callback.withadi.dev/cb_2",
            "cid",
            &["read:user".to_string()],
        );
        assert!(!url.contains("code_challenge"));
        assert!(pending.code_verifier.is_none());
    }

    #[test]
    fn pkce_challenge_is_deterministic_for_a_given_verifier() {
        assert_eq!(pkce_challenge("abc"), pkce_challenge("abc"));
        assert_ne!(pkce_challenge("abc"), pkce_challenge("abd"));
    }

    #[test]
    fn parse_query_decodes_percent_and_plus() {
        let q = parse_query("code=a%2Fb&state=s1&redirect=https%3A%2F%2Fx");
        assert_eq!(q.get("code"), Some(&"a/b".to_string()));
        assert_eq!(q.get("state"), Some(&"s1".to_string()));
        assert_eq!(q.get("redirect"), Some(&"https://x".to_string()));
    }

    #[test]
    fn parse_query_reads_an_error_response() {
        let q = parse_query("error=access_denied&error_description=user+said+no&state=s1");
        assert_eq!(q.get("error"), Some(&"access_denied".to_string()));
        assert_eq!(
            q.get("error_description"),
            Some(&"user said no".to_string())
        );
    }

    /// The query is whatever hit the relay's unauthenticated callback URL, so a `%` can be
    /// followed by anything — including two bytes that stop partway through a multi-byte
    /// character. Such a `%` is no escape at all and has to come out literal, like `%zz` does.
    #[test]
    fn parse_query_keeps_a_percent_literal_when_a_multi_byte_character_follows() {
        let q = parse_query("state=%€&a=%a€&b=%41%2B&c=%zz&%\u{FFFD}=d");
        assert_eq!(q.get("state"), Some(&"%€".to_string()));
        assert_eq!(q.get("a"), Some(&"%a€".to_string()));
        assert_eq!(q.get("b"), Some(&"A+".to_string()));
        assert_eq!(q.get("c"), Some(&"%zz".to_string()));
        assert_eq!(q.get("%\u{FFFD}"), Some(&"d".to_string()));
    }

    /// A tiny in-process HTTP/1.1 server standing in for a provider's token endpoint: reads one
    /// request fully (head + declared body), records it, and answers with a fixed JSON body.
    async fn fake_token_endpoint(
        status: &'static str,
        response_body: &'static str,
    ) -> (std::net::SocketAddr, tokio::sync::oneshot::Receiver<String>) {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let mut received = Vec::new();
            let body_len = loop {
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    break 0;
                }
                received.extend_from_slice(&buf[..n]);
                let Some(head_end) = received.windows(4).position(|w| w == b"\r\n\r\n") else {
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
                if received.len() >= head_end + 4 + declared {
                    break declared;
                }
            };
            let _ = body_len;
            let request = String::from_utf8_lossy(&received).into_owned();
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                response_body.len(),
            );
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = tx.send(request);
        });
        (addr, rx)
    }

    fn provider_at(base: &ProviderDef, addr: std::net::SocketAddr) -> ProviderDef {
        ProviderDef {
            token_url: Box::leak(format!("http://{addr}").into_boxed_str()),
            ..*base
        }
    }

    /// The full exchange round trip for a PKCE + Basic-auth provider (X's own shape): the
    /// `Authorization: Basic` header carries the credentials, the body carries `code_verifier`
    /// and *not* `client_id`/`client_secret`, and the response's `access_token`/`refresh_token`
    /// land in the returned [`TokenResponse`].
    #[tokio::test]
    async fn exchange_code_sends_basic_auth_and_pkce_verifier_for_a_basic_pkce_provider() {
        let (addr, rx) = fake_token_endpoint(
            "200 OK",
            r#"{"access_token":"at-1","refresh_token":"rt-1","expires_in":7200,"scope":"tweet.read offline.access"}"#,
        )
        .await;
        let provider = provider_at(&X, addr);
        let token = exchange_code(
            &provider,
            "cid",
            "csecret",
            "auth-code",
            "https://callback.withadi.dev/cb_1",
            Some("verifier-123"),
        )
        .await
        .expect("exchanges");
        assert_eq!(token.access_token, "at-1");
        assert_eq!(token.refresh_token.as_deref(), Some("rt-1"));
        assert_eq!(token.expires_in, Some(7200));

        let request = rx.await.unwrap();
        let expected_basic = base64::engine::general_purpose::STANDARD.encode("cid:csecret");
        assert!(
            request.contains(&format!("authorization: Basic {expected_basic}")),
            "{request}"
        );
        assert!(request.contains("code_verifier=verifier-123"), "{request}");
        assert!(
            !request.contains("client_id="),
            "basic-auth providers must not also send credentials in the body"
        );
        assert!(!request.contains("client_secret="), "{request}");
    }

    /// The same round trip for a body-auth, non-PKCE provider (GitHub's own shape): credentials
    /// ride in the body, no `Authorization` header, no PKCE params at all.
    #[tokio::test]
    async fn exchange_code_sends_body_credentials_and_no_pkce_for_a_body_auth_provider() {
        let (addr, rx) = fake_token_endpoint("200 OK", r#"{"access_token":"at-2"}"#).await;
        let provider = provider_at(&GITHUB, addr);
        let token = exchange_code(
            &provider,
            "cid",
            "csecret",
            "auth-code",
            "https://callback.withadi.dev/cb_2",
            None,
        )
        .await
        .expect("exchanges");
        assert_eq!(token.access_token, "at-2");
        assert!(token.refresh_token.is_none());

        let request = rx.await.unwrap();
        assert!(
            !request
                .to_ascii_lowercase()
                .contains("authorization: basic"),
            "{request}"
        );
        assert!(request.contains("client_id=cid"), "{request}");
        assert!(request.contains("client_secret=csecret"), "{request}");
        assert!(!request.contains("code_verifier"), "{request}");
    }

    /// Refresh-token rotation: the provider hands back a *new* refresh token alongside a fresh
    /// access token, and the request is a `grant_type=refresh_token` call authenticated the
    /// same Basic way the original exchange was.
    #[tokio::test]
    async fn refresh_rotates_the_refresh_token_and_uses_the_same_basic_auth() {
        let (addr, rx) = fake_token_endpoint(
            "200 OK",
            r#"{"access_token":"at-new","refresh_token":"rt-rotated","expires_in":3600}"#,
        )
        .await;
        let provider = provider_at(&X, addr);
        let token = refresh(&provider, "cid", "csecret", "rt-old")
            .await
            .expect("refreshes");
        assert_eq!(token.access_token, "at-new");
        assert_eq!(
            token.refresh_token.as_deref(),
            Some("rt-rotated"),
            "the rotated refresh token must come back distinctly from the old one"
        );

        let request = rx.await.unwrap();
        assert!(request.contains("grant_type=refresh_token"), "{request}");
        assert!(request.contains("refresh_token=rt-old"), "{request}");
        let expected_basic = base64::engine::general_purpose::STANDARD.encode("cid:csecret");
        assert!(
            request.contains(&format!("authorization: Basic {expected_basic}")),
            "{request}"
        );
    }

    /// A provider that refuses the exchange (bad code, expired PKCE verifier, …) surfaces its
    /// `error_description` rather than a bare "token request failed", and `post_token` is
    /// reached at all even on a non-2xx — not short-circuited by the HTTP layer.
    #[tokio::test]
    async fn exchange_code_surfaces_the_providers_own_error_on_a_non_2xx() {
        let (addr, _rx) = fake_token_endpoint(
            "400 Bad Request",
            r#"{"error":"invalid_grant","error_description":"code_verifier does not match"}"#,
        )
        .await;
        let provider = provider_at(&X, addr);
        let err = exchange_code(
            &provider,
            "cid",
            "csecret",
            "auth-code",
            "https://callback.withadi.dev/cb_3",
            Some("wrong-verifier"),
        )
        .await
        .unwrap_err();
        assert!(err.contains("code_verifier does not match"), "{err}");
    }
}
