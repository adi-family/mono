//! Translating this run's declared MCP servers — plus ADI's own `adi-mono mcp-serve` server —
//! into Codex's `-c mcp_servers.<id>.…` config overrides.
//!
//! Codex's `mcp_servers` table accepts:
//! - stdio servers: `command`, `args`, `env.<KEY>` (the shape `codex mcp add -- …` writes).
//! - streamable HTTP servers: `url`, plus optionally either `bearer_token_env_var` (for a single
//!   `Authorization: Bearer <token>` header) or `env_http_headers={…}` (an inline TOML table
//!   mapping arbitrary header names to environment variable names). Passing header values through
//!   child environment variables keeps secrets off the process command line.

use std::collections::BTreeMap;

use crate::backends::harness::adi_loop::adi_mono_program;
use crate::backends::mcp::{CALL_TIMEOUT_SECS, SERVER as ADI_MCP_SERVER};
use crate::error::Result;
use crate::mcp_servers::{ResolvedHeader, ResolvedMcpServer, ResolvedTransport};

const BEARER_PREFIX: &str = adi_mcp::BEARER_PREFIX;

fn safe_env_id(server_id: &str) -> String {
    server_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect()
}

/// The env var name a server's bearer token travels under — shared between [`config_flags`]
/// (which names it to Codex) and [`header_env`] (which sets it), so the two can never disagree.
fn bearer_env_var(server_id: &str) -> String {
    format!("ADI_MCP_{}_BEARER", safe_env_id(server_id))
}

/// The env var name one arbitrary HTTP header travels under when a server uses `env_http_headers`.
fn header_env_var(server_id: &str, index: usize) -> String {
    format!("ADI_MCP_{}_HDR_{index}", safe_env_id(server_id))
}

/// The single header a bearer-token server carries, as the *raw* token Codex's
/// `bearer_token_env_var` knob wants — `Some` only when there is exactly one header, it is named
/// `Authorization`, and it resolves to a bearer scheme.
fn bearer_header(headers: &BTreeMap<String, ResolvedHeader>) -> Option<&str> {
    let mut iter = headers.iter();
    let (name, value) = iter.next()?;
    if iter.next().is_some() || name != "Authorization" {
        return None;
    }
    match value {
        ResolvedHeader::Prefixed { prefix, raw } if prefix == BEARER_PREFIX => Some(raw.as_str()),
        ResolvedHeader::Prefixed { .. } => None,
        ResolvedHeader::Plain(rendered) => rendered.strip_prefix(BEARER_PREFIX),
    }
}

/// Validate declared MCP servers for Codex. Both stdio and HTTP servers (unauthenticated, single
/// bearer, or arbitrary headers via `env_http_headers`) are supported.
///
/// # Errors
/// Currently infallible; kept as `Result<()>` for symmetry with other runner checks.
pub(crate) fn validate(_servers: &[ResolvedMcpServer]) -> Result<()> {
    Ok(())
}

/// The `-c key=value` pairs registering ADI's own `adi-mono mcp-serve` stdio server under
/// `mcp_servers.adi`, giving Codex agents `Bash`, `Await`, `Ask`, `PyCode`, and `TsCode`.
pub(crate) fn adi_server_flags(agent: &str, session_id: &str, cwd: &str) -> Vec<String> {
    let prefix = format!("mcp_servers.{ADI_MCP_SERVER}");
    let args = vec![
        "mcp-serve".to_string(),
        "--agent".to_string(),
        agent.to_string(),
        "--session".to_string(),
        session_id.to_string(),
        "--dir".to_string(),
        cwd.to_string(),
    ];
    vec![
        format!("{prefix}.command={}", toml_string(&adi_mono_program())),
        format!("{prefix}.args={}", toml_array(&args)),
        format!("{prefix}.tool_timeout_sec={CALL_TIMEOUT_SECS}"),
    ]
}

/// The `-c key=value` pairs that configure these servers — appended to Codex's own command line
/// alongside its other `-c` overrides (`reasoning_effort`, `web_search`, …).
pub(crate) fn config_flags(servers: &[ResolvedMcpServer]) -> Vec<String> {
    let mut flags = Vec::new();
    for server in servers {
        let prefix = format!("mcp_servers.{}", server.id);
        match &server.transport {
            ResolvedTransport::Stdio { command, args, env } => {
                flags.push(format!("{prefix}.command={}", toml_string(command)));
                if !args.is_empty() {
                    flags.push(format!("{prefix}.args={}", toml_array(args)));
                }
                for (key, value) in env {
                    flags.push(format!("{prefix}.env.{key}={}", toml_string(value)));
                }
            }
            ResolvedTransport::Http { url, headers } => {
                flags.push(format!("{prefix}.url={}", toml_string(url)));
                if headers.is_empty() {
                    continue;
                }
                if bearer_header(headers).is_some() {
                    flags.push(format!(
                        "{prefix}.bearer_token_env_var={}",
                        toml_string(&bearer_env_var(&server.id))
                    ));
                } else {
                    let entries: Vec<String> = headers
                        .keys()
                        .enumerate()
                        .map(|(index, name)| {
                            format!(
                                "{}={}",
                                toml_string(name),
                                toml_string(&header_env_var(&server.id, index))
                            )
                        })
                        .collect();
                    flags.push(format!(
                        "{prefix}.env_http_headers={{{}}}",
                        entries.join(",")
                    ));
                }
            }
        }
    }
    flags
}

/// The env vars [`config_flags`] named by `bearer_token_env_var` and `env_http_headers` — set on
/// the spawned Codex process so every token/header value stays off `argv`.
pub(crate) fn header_env(servers: &[ResolvedMcpServer]) -> Vec<(String, String)> {
    let mut env = Vec::new();
    for server in servers {
        let ResolvedTransport::Http { headers, .. } = &server.transport else {
            continue;
        };
        if headers.is_empty() {
            continue;
        }
        if let Some(token) = bearer_header(headers) {
            env.push((bearer_env_var(&server.id), token.to_string()));
        } else {
            for (index, value) in headers.values().enumerate() {
                env.push((header_env_var(&server.id, index), value.rendered()));
            }
        }
    }
    env
}

/// A TOML-literal string, the same way `argv`'s own `add_dir` override already builds one: JSON's
/// string escaping is a strict subset of TOML's.
pub(crate) fn toml_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("{value:?}"))
}

/// A TOML-literal array of strings, same reasoning as [`toml_string`].
fn toml_array(values: &[String]) -> String {
    serde_json::to_string(values).unwrap_or_else(|_| "[]".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stdio(id: &str, env: &[(&str, &str)]) -> ResolvedMcpServer {
        ResolvedMcpServer {
            id: id.to_string(),
            transport: ResolvedTransport::Stdio {
                command: "npx".to_string(),
                args: vec!["-y".to_string(), "n8n-mcp".to_string()],
                env: env
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect(),
            },
        }
    }

    /// Builds the http fixture from a bearer secret already split into prefix/raw — the shape
    /// [`crate::mcp_servers::resolve`] produces for `{ secret = "…", prefix = "Bearer " }`.
    fn http_bearer(id: &str, raw: &str) -> ResolvedMcpServer {
        ResolvedMcpServer {
            id: id.to_string(),
            transport: ResolvedTransport::Http {
                url: "http://n8n.adi/mcp/".to_string(),
                headers: BTreeMap::from([(
                    "Authorization".to_string(),
                    ResolvedHeader::Prefixed {
                        prefix: BEARER_PREFIX.to_string(),
                        raw: raw.to_string(),
                    },
                )]),
            },
        }
    }

    /// Builds the http fixture from plain, already-rendered header strings — a literal, or an old
    /// definition whose secret's own value already carried the word `Bearer`.
    fn http_plain(id: &str, headers: &[(&str, &str)]) -> ResolvedMcpServer {
        ResolvedMcpServer {
            id: id.to_string(),
            transport: ResolvedTransport::Http {
                url: "http://n8n.adi/mcp/".to_string(),
                headers: headers
                    .iter()
                    .map(|(k, v)| (k.to_string(), ResolvedHeader::Plain(v.to_string())))
                    .collect(),
            },
        }
    }

    #[test]
    fn a_stdio_server_always_validates_and_renders_its_command_args_and_env() {
        let servers = [stdio("n8n", &[("N8N_API_KEY", "sekret")])];
        assert!(validate(&servers).is_ok());
        let flags = config_flags(&servers);
        assert_eq!(
            flags,
            vec![
                "mcp_servers.n8n.command=\"npx\"".to_string(),
                "mcp_servers.n8n.args=[\"-y\",\"n8n-mcp\"]".to_string(),
                "mcp_servers.n8n.env.N8N_API_KEY=\"sekret\"".to_string(),
            ]
        );
        assert!(header_env(&servers).is_empty());
    }

    #[test]
    fn a_bearer_secret_header_validates_and_hands_codex_the_raw_token() {
        let servers = [http_bearer("n8n", "tok-123")];
        assert!(validate(&servers).is_ok());
        let flags = config_flags(&servers);
        assert_eq!(
            flags,
            vec![
                "mcp_servers.n8n.url=\"http://n8n.adi/mcp/\"".to_string(),
                "mcp_servers.n8n.bearer_token_env_var=\"ADI_MCP_N8N_BEARER\"".to_string(),
            ]
        );
        assert_eq!(
            header_env(&servers),
            vec![("ADI_MCP_N8N_BEARER".to_string(), "tok-123".to_string())],
            "the env var carries the bare token, never 'Bearer ' glued onto it"
        );
    }

    #[test]
    fn an_old_plain_bearer_header_still_validates_the_back_compatible_way() {
        let servers = [http_plain("n8n", &[("Authorization", "Bearer tok-123")])];
        assert!(validate(&servers).is_ok());
        assert_eq!(
            header_env(&servers),
            vec![("ADI_MCP_N8N_BEARER".to_string(), "tok-123".to_string())]
        );
    }

    #[test]
    fn unauthenticated_and_arbitrary_http_headers_use_url_and_env_http_headers() {
        let no_auth = [http_plain("public", &[])];
        assert!(validate(&no_auth).is_ok());
        assert_eq!(
            config_flags(&no_auth),
            vec!["mcp_servers.public.url=\"http://n8n.adi/mcp/\"".to_string()]
        );
        assert!(header_env(&no_auth).is_empty());

        let multi = [http_plain(
            "custom",
            &[("Authorization", "Token tok"), ("X-Api-Key", "secret-key")],
        )];
        assert!(validate(&multi).is_ok());
        assert_eq!(
            config_flags(&multi),
            vec![
                "mcp_servers.custom.url=\"http://n8n.adi/mcp/\"".to_string(),
                "mcp_servers.custom.env_http_headers={\"Authorization\"=\"ADI_MCP_CUSTOM_HDR_0\",\"X-Api-Key\"=\"ADI_MCP_CUSTOM_HDR_1\"}".to_string(),
            ]
        );
        assert_eq!(
            header_env(&multi),
            vec![
                ("ADI_MCP_CUSTOM_HDR_0".to_string(), "Token tok".to_string()),
                ("ADI_MCP_CUSTOM_HDR_1".to_string(), "secret-key".to_string()),
            ]
        );

        let non_bearer_prefix = [ResolvedMcpServer {
            id: "x".to_string(),
            transport: ResolvedTransport::Http {
                url: "http://x".to_string(),
                headers: BTreeMap::from([(
                    "Authorization".to_string(),
                    ResolvedHeader::Prefixed {
                        prefix: "Token ".to_string(),
                        raw: "tok".to_string(),
                    },
                )]),
            },
        }];
        assert!(validate(&non_bearer_prefix).is_ok());
        assert_eq!(
            config_flags(&non_bearer_prefix),
            vec![
                "mcp_servers.x.url=\"http://x\"".to_string(),
                "mcp_servers.x.env_http_headers={\"Authorization\"=\"ADI_MCP_X_HDR_0\"}"
                    .to_string(),
            ]
        );
        assert_eq!(
            header_env(&non_bearer_prefix),
            vec![("ADI_MCP_X_HDR_0".to_string(), "Token tok".to_string())]
        );
    }

    #[test]
    fn adi_server_flags_register_adi_mcp_serve() {
        let flags = adi_server_flags("worker", "sess-1", "/tmp/work");
        assert_eq!(flags.len(), 3);
        assert!(flags[0].starts_with("mcp_servers.adi.command="));
        assert_eq!(
            flags[1],
            "mcp_servers.adi.args=[\"mcp-serve\",\"--agent\",\"worker\",\"--session\",\"sess-1\",\"--dir\",\"/tmp/work\"]"
        );
        assert_eq!(flags[2], "mcp_servers.adi.tool_timeout_sec=86400");
    }

    #[test]
    fn server_ids_with_hyphens_become_safe_env_var_names() {
        let servers = [http_bearer("my-n8n.server", "x")];
        assert_eq!(
            header_env(&servers),
            vec![("ADI_MCP_MY_N8N_SERVER_BEARER".to_string(), "x".to_string())]
        );
    }
}
