//! The `secrets` command group: set / get / list / remove encrypted secrets in the global or
//! a per-project scope. Values are stored encrypted; only `get --reveal` ever prints one.
//!
//! `policy`, `leases`, and `--user --node` on `rm`/`set`, are the BYO-credentials verbs
//! (ADI-MONO-178 P1.12 / ADI-MONO-180 P2.5): a user's own scope
//! on a paired server, reached through this machine's local mesh gateway the way the
//! dashboard transfer addresses one — `127.0.0.1:<gateway port>` with
//! `Host: app.<node>.n.adi`. `set --user` seals the value on this device before it ever leaves
//! (§8, P2.1/P2.2) — the server stores exactly what it is handed and never decrypts it. There is
//! no `--reveal` or `read` for `--user`: a user scope is write-only everywhere (§7).

use adi_core::{Adi, Missing, Secret, Secrets, UserSecretsPolicy};
use adi_oauth::registry::{FLOW_TIMEOUT, FlowStatus};
use clap::Subcommand;

use crate::format::{print_json, resolve_scope, scope_label};

/// `block_on` for the `adi-oauth` calls below — the same shape `adi-cli/src/triggers.rs`'s own
/// `block_on` is (a one-shot multi-threaded runtime for a CLI subcommand that never needs one
/// for anything else). The runtime takes every task spawned on it down with it, so nothing the
/// future `tokio::spawn`s outlives this call: a sign-in, which is finished by the poller its
/// start spawns, goes through [`start_and_wait`] instead.
fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
    new_runtime().block_on(future)
}

fn new_runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("building a tokio runtime for this one-shot CLI subcommand")
}

/// How long a `--node` request waits before giving up — generous for a loopback hop plus a QUIC
/// round trip to the peer, short enough that an unreachable or unpaired node fails as that rather
/// than hanging the shell.
pub(crate) const NODE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// How long `secrets oauth start` waits for a sign-in to end. The registry times a flow out
/// itself after [`FLOW_TIMEOUT`], but only between two pulls of the relay, so this allows a
/// minute more, longer than one pull can take, for the registry's own verdict to come first.
const OAUTH_WAIT: std::time::Duration =
    FLOW_TIMEOUT.saturating_add(std::time::Duration::from_secs(60));

#[derive(Debug, Subcommand)]
pub(crate) enum SecretsCommand {
    /// List secret names in a scope — metadata only, never values. Omit `--project` for global.
    List {
        /// Operate on global secrets (the default when `--project` is omitted).
        #[arg(long)]
        global: bool,
        /// Operate on this project's secrets.
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Set (create or overwrite) a secret. The value comes from `--value`, or from stdin when
    /// that's omitted (e.g. `printf %s "$V" | adi-mono secrets set FOO`), so it needn't sit in
    /// shell history.
    Set {
        /// The secret key name — also the env-var name it injects into runs as.
        name: String,
        /// The value. If omitted, it's read from stdin.
        value: Option<String>,
        /// An optional one-line description of what the secret is for.
        #[arg(long)]
        description: Option<String>,
        #[arg(long)]
        global: bool,
        #[arg(long)]
        project: Option<String>,
        /// Set this value in *your own* scope on `--node`, not this machine's — sealed on this
        /// device before it leaves.
        #[arg(long)]
        user: bool,
        /// The paired server to reach, over this machine's local mesh gateway. Required with
        /// `--user` — there is no user scope on your own machine.
        #[arg(long)]
        node: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Show one secret's metadata — or its decrypted value with `--reveal`.
    Get {
        name: String,
        /// Print the decrypted value instead of metadata.
        #[arg(long)]
        reveal: bool,
        #[arg(long)]
        global: bool,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Print one secret's decrypted value — the raw bytes, nothing else — so it can be consumed
    /// directly (`GMAIL=$(adi-mono secrets read GMAIL_TOKEN)`), the way `op read` works. This is
    /// the value-returning primitive an agent uses; unlike `get`, no `--reveal` flag is needed.
    Read {
        name: String,
        #[arg(long)]
        global: bool,
        #[arg(long)]
        project: Option<String>,
    },
    /// Delete a secret from a scope.
    Rm {
        name: String,
        #[arg(long)]
        global: bool,
        #[arg(long)]
        project: Option<String>,
        /// Delete this value from *your own* scope on `--node`, not this machine's.
        #[arg(long)]
        user: bool,
        /// The paired server to reach, over this machine's local mesh gateway. Required with
        /// `--user` — there is no user scope on your own machine.
        #[arg(long)]
        node: Option<String>,
    },
    /// Show or edit the server's own `[user_secrets]` policy
    /// — or, with `--user --node`, one paired server's own
    /// `.settings.toml` for *you* (§4.2).
    Policy {
        /// Edit your own policy on `--node` instead of this server's.
        #[arg(long)]
        user: bool,
        /// The paired server to reach, over this machine's local mesh gateway. Required with
        /// `--user`.
        #[arg(long)]
        node: Option<String>,
        /// Turn the user-secrets feature on. Local only (`--user` has no `enabled` of its own).
        #[arg(long)]
        enable: bool,
        #[arg(long)]
        disable: bool,
        /// The env-var names a user may supply, replacing the list. Local only.
        #[arg(long, value_delimiter = ',')]
        overridable: Option<Vec<String>>,
        /// `server` | `wait` | `fail`. On `--user`, may only tighten the server's own (§4.2).
        #[arg(long)]
        missing: Option<String>,
        /// The longest lease a device may ask for (`"72h"`). Local only.
        #[arg(long = "max-lease")]
        max_lease: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Live leases (ADI-MONO-180 P2.5): on a paired server
    /// (`--node`), the caller's own; this device's own admin listing of every live lease on its
    /// own server isn't wired up yet (`--node` is required here for now).
    Leases {
        #[arg(long)]
        node: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Help written for a language model rather than for a person. Bare `llm` prints it too.
    Llm(crate::llm_help::LlmHelp),
    /// OAuth via the callback relay (ADI-MONO-248): sign in to a provider without this node
    /// ever accepting an inbound connection — the node registers a stable callback URL on
    /// `callback.withadi.dev`, the browser is sent to the provider, and this node pulls the
    /// code back the same way a webhook trigger pulls a delivery.
    #[command(subcommand)]
    Oauth(OauthCommand),
}

#[derive(Debug, Subcommand)]
pub(crate) enum OauthCommand {
    /// Start a sign-in: prints the authorize URL to open in a browser and the callback URL
    /// registered for it (paste that into the provider's portal once, it never changes for
    /// this (node, project, name)), then waits and reports the result.
    Start {
        /// The secret name the access token will be stored under.
        name: String,
        /// A built-in provider id (`google`, `github`, `slack`, `x`) or any other registered
        /// one — see `adi-oauth`'s own provider registry.
        #[arg(long)]
        provider: String,
        #[arg(long)]
        project: Option<String>,
        /// Override the provider's own default scopes. Required for a provider with no
        /// default (Slack).
        #[arg(long, value_delimiter = ',')]
        scope: Option<Vec<String>>,
        #[arg(long)]
        description: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Print this node's stable callback URL for `(provider, name)` without starting a
    /// sign-in — for pasting into a provider's developer portal *before* you have a client id
    /// yet, which a provider like X needs registered exactly once.
    CallbackUrl {
        name: String,
        #[arg(long)]
        provider: String,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

/// Dispatch a `secrets` subcommand over the adi-core facade, surfacing any store error as a
/// `String` (like the other command groups) so error families print uniformly.
/// `get --reveal` and `read`'s shared value-returning read: a callback-relay OAuth secret
/// (ADI-MONO-248) refreshes here if it's due, the same [`adi_oauth::token::reveal_or_refresh`]
/// `/api/secrets/reveal` goes through — so the HTTP path and this one never disagree about
/// whether a given read counts as "due".
fn reveal_value(store: &Secrets, project: Option<&str>, name: &str) -> Result<String, String> {
    block_on(adi_oauth::token::reveal_or_refresh(store, project, name))?
        .ok_or_else(|| format!("no such secret: {name}"))
}

pub(crate) fn run_secrets(adi: Adi, command: SecretsCommand) -> Result<(), String> {
    let store = adi.secrets();
    match command {
        SecretsCommand::Llm(_) => unreachable!("`llm` is answered in main"),
        SecretsCommand::List {
            global,
            project,
            json,
        } => {
            let scope = resolve_scope(global, project)?;
            let secrets = store.list(scope.as_deref()).map_err(|e| e.to_string())?;
            if json {
                print_json(&secrets);
            } else if secrets.is_empty() {
                println!("No secrets in {}.", scope_label(scope.as_deref()));
            } else {
                for secret in &secrets {
                    print_secret(secret);
                }
            }
        }
        SecretsCommand::Set {
            name,
            value,
            description,
            global,
            project,
            user,
            node,
            json,
        } => {
            if user {
                let node = require_node(node.as_deref())?;
                let value = match value {
                    Some(v) => v,
                    None => read_stdin_value()?,
                };
                let answer = set_user_secret(&node, &name, &value, description.as_deref())?;
                if json {
                    print_json(&answer);
                } else {
                    println!("{node}: set {name} in your own scope there.");
                }
                return Ok(());
            }
            let scope = resolve_scope(global, project)?;
            let value = match value {
                Some(v) => v,
                None => read_stdin_value()?,
            };
            let secret = store
                .set(scope.as_deref(), &name, &value, description.as_deref())
                .map_err(|e| e.to_string())?;
            if json {
                print_json(&secret);
            } else {
                println!(
                    "Set secret {} in {}.",
                    secret.name,
                    scope_label(scope.as_deref())
                );
            }
        }
        SecretsCommand::Get {
            name,
            reveal,
            global,
            project,
            json,
        } => {
            let scope = resolve_scope(global, project)?;
            if reveal {
                let value = reveal_value(&store, scope.as_deref(), &name)?;
                if json {
                    print_json(&serde_json::json!({ "name": name, "value": value }));
                } else {
                    // The value alone, no trailing decoration — safe to pipe.
                    println!("{value}");
                }
            } else {
                let secret = store
                    .get(scope.as_deref(), &name)
                    .map_err(|e| e.to_string())?
                    .ok_or_else(|| format!("no such secret: {name}"))?;
                if json {
                    print_json(&secret);
                } else {
                    print_secret(&secret);
                }
            }
        }
        SecretsCommand::Read {
            name,
            global,
            project,
        } => {
            use std::io::Write as _;
            let scope = resolve_scope(global, project)?;
            let value = reveal_value(&store, scope.as_deref(), &name)?;
            // The exact bytes, no added newline — faithful for a shell capture or an agent read.
            print!("{value}");
            let _ = std::io::stdout().flush();
        }
        SecretsCommand::Rm {
            name,
            global,
            project,
            user,
            node,
        } => {
            if user {
                let node = require_node(node.as_deref())?;
                let answer = node_request(
                    &node,
                    "POST",
                    "/api/secrets/mine/remove",
                    Some(&serde_json::json!({ "name": name })),
                )?;
                println!("{node}: removed {name} from your own scope there.");
                let _ = answer;
                return Ok(());
            }
            let scope = resolve_scope(global, project)?;
            if store
                .remove(scope.as_deref(), &name)
                .map_err(|e| e.to_string())?
            {
                println!(
                    "Deleted secret {name} from {}.",
                    scope_label(scope.as_deref())
                );
            } else {
                println!("No such secret: {name}.");
            }
        }
        SecretsCommand::Policy {
            user,
            node,
            enable,
            disable,
            overridable,
            missing,
            max_lease,
            json,
        } => run_policy(
            &adi.secrets(),
            user,
            node,
            enable,
            disable,
            overridable,
            missing,
            max_lease,
            json,
        )?,
        SecretsCommand::Leases { node, json } => run_leases(node, json)?,
        SecretsCommand::Oauth(command) => run_oauth(command)?,
    }
    Ok(())
}

/// `secrets oauth ...`: both subcommands act on this machine's own node — there is no `--node`
/// here, unlike every other scope-aware verb in this file, because the whole point of the
/// callback relay is that it is *this* node's own relay identity and *this* node's own
/// `adi-secrets` store that end up holding the token; a remote node would need to run its own
/// `start`, not have this one reach into it.
fn run_oauth(command: OauthCommand) -> Result<(), String> {
    let registry = adi_oauth::registry::FlowRegistry::open(adi_core::Adi::new().secrets())
        .map_err(|e| e.to_string())?;
    match command {
        OauthCommand::CallbackUrl {
            name,
            provider,
            project,
            json,
        } => {
            if adi_oauth::provider::resolve(&provider).is_none() {
                return Err(format!("unknown provider {provider:?}"));
            }
            let url = block_on(registry.register_callback_url(project.as_deref(), &name))?;
            if json {
                print_json(&serde_json::json!({ "callback_url": url }));
            } else {
                println!("{url}");
            }
        }
        OauthCommand::Start {
            name,
            provider,
            project,
            scope,
            description,
            json,
        } => {
            let scopes = scope.unwrap_or_default();
            let start = async {
                let started = registry
                    .start(&provider, project.as_deref(), &name, scopes, description)
                    .await?;
                if !json {
                    println!(
                        "Callback URL (register this with {provider} once): {}",
                        started.callback_url
                    );
                    println!("Open to sign in: {}", started.authorize_url);
                    eprintln!("Waiting for the sign-in to complete…");
                }
                Ok(started)
            };
            let runtime = new_runtime();
            let (started, status) = start_and_wait(
                &runtime,
                start,
                |started| registry.status(&started.flow_id),
                OAUTH_WAIT,
            )?;
            match status {
                adi_oauth::registry::FlowStatus::Done { name } => {
                    if json {
                        print_json(
                            &serde_json::json!({ "status": "done", "name": name, "callback_url": started.callback_url }),
                        );
                    } else {
                        println!(
                            "Signed in. Stored as secret {name} in {}.",
                            scope_label(project.as_deref())
                        );
                    }
                }
                adi_oauth::registry::FlowStatus::Error { message } => {
                    if json {
                        print_json(&serde_json::json!({ "status": "error", "message": message }));
                        return Ok(());
                    }
                    return Err(message);
                }
                adi_oauth::registry::FlowStatus::Pending
                | adi_oauth::registry::FlowStatus::Exchanging => {
                    unreachable!("`start_and_wait` only returns a terminal status")
                }
            }
        }
    }
    Ok(())
}

/// Start a sign-in and wait for it to end, both on `runtime`: what finishes the flow is a task
/// `start` leaves running there, and that task lives no longer than the runtime does.
///
/// A flow that has not ended `give_up_after` its start is reported as [`FlowStatus::Error`], the
/// way the registry reports one it timed out itself.
fn start_and_wait<S>(
    runtime: &tokio::runtime::Runtime,
    start: impl std::future::Future<Output = Result<S, String>>,
    status: impl Fn(&S) -> Option<FlowStatus>,
    give_up_after: std::time::Duration,
) -> Result<(S, FlowStatus), String> {
    runtime.block_on(async {
        let started = start.await?;
        let deadline = tokio::time::Instant::now() + give_up_after;
        loop {
            match status(&started) {
                Some(FlowStatus::Pending | FlowStatus::Exchanging) | None => {}
                Some(terminal) => return Ok((started, terminal)),
            }
            if tokio::time::Instant::now() >= deadline {
                let message = "timed out waiting for the sign-in to complete".to_string();
                return Ok((started, FlowStatus::Error { message }));
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
    })
}

/// `secrets leases`: with `--node <server>`, the caller's own live leases there (§7); with
/// neither, every live lease on this machine's own, currently running `adi-app` (ADI-MONO-181
/// closes the gap ADI-MONO-180 P2.5 left: there is now an established way for this CLI to reach a
/// running instance's HTTP API locally — see [`local_leases`]).
fn run_leases(node: Option<String>, json: bool) -> Result<(), String> {
    let (label, answer) = match node {
        Some(node) => {
            let answer = node_request(&node, "GET", "/api/leases", None)?;
            (node, answer)
        }
        None => ("this machine".to_string(), local_leases()?),
    };
    if json {
        print_json(&answer);
        return Ok(());
    }
    let leases = answer["leases"].as_array().cloned().unwrap_or_default();
    if leases.is_empty() {
        println!("{label}: no live leases.");
    }
    for lease in leases {
        println!(
            "{label}: {} ({}) — {} — lease {} — last seen {}s ago",
            lease["user"].as_str().unwrap_or("?"),
            lease["petname"].as_str().unwrap_or("?"),
            lease["names"]
                .as_array()
                .map(|a| a
                    .iter()
                    .filter_map(|v| v.as_str())
                    .collect::<Vec<_>>()
                    .join(", "))
                .unwrap_or_default(),
            lease["lease"].as_str().unwrap_or("?"),
            lease["last_seen_secs_ago"].as_u64().unwrap_or(0),
        );
    }
    Ok(())
}

/// `secrets leases` with no `--node`: every live lease on this machine's own `adi-app` (§7 —
/// leases live only in its memory, never on disk). Addressed directly on loopback, not through
/// the mesh gateway `--node` uses: [`adi_core::app::port`] is the one source of truth for which
/// port it actually bound — the same the ports manager handed its `LaunchAgent`/service unit and
/// the front door's own proxy rule — so this never hard-codes a default that an installed service
/// could already disagree with (the gap P2.5 flagged rather than guessed at). A request with no
/// mesh identity headers reads, on the other end, as the machine's own operator
/// — an admin, so this sees every lease, not just one user's.
fn local_leases() -> Result<serde_json::Value, String> {
    local_leases_at(adi_core::app::port())
}

/// [`local_leases`] against an explicit port — split out so a test can point it at one nothing is
/// listening on, rather than this machine's own real, reserved `adi-app` port.
fn local_leases_at(port: u16) -> Result<serde_json::Value, String> {
    let client = adi_mesh::node_api::gateway_client(NODE_TIMEOUT).map_err(|e| e.to_string())?;
    let response = client
        .get(format!("http://127.0.0.1:{port}/api/leases"))
        .send()
        .map_err(|e| {
            format!("reaching this machine's own adi-app on 127.0.0.1:{port}: {e} — is it running?")
        })?;
    let status = response.status();
    let text = response
        .text()
        .map_err(|e| format!("reading adi-app's answer: {e}"))?;
    if !status.is_success() {
        return Err(format!("this machine's own adi-app: {status} {text}"));
    }
    serde_json::from_str(&text)
        .map_err(|e| format!("adi-app answered something that is not JSON: {e}"))
}

/// `--node` needs `--user` to make sense of, and the reverse too: there is no user scope on
/// your own machine to reach with it. Reused by `mesh
/// share`/`unlock`/`lock` (ADI-MONO-180 P2.5), which need exactly the same node for exactly the
/// same reason, even though none of them takes a `--user` flag of their own.
pub(crate) fn require_node(node: Option<&str>) -> Result<String, String> {
    node.map(str::to_string).ok_or_else(|| {
        "--user needs --node: there is no user scope on your own machine".to_string()
    })
}

/// `secrets policy`, local and `--user --node` both.
#[allow(clippy::too_many_arguments, clippy::fn_params_excessive_bools)]
fn run_policy(
    store: &Secrets,
    user: bool,
    node: Option<String>,
    enable: bool,
    disable: bool,
    overridable: Option<Vec<String>>,
    missing: Option<String>,
    max_lease: Option<String>,
    json: bool,
) -> Result<(), String> {
    if user {
        let node = require_node(node.as_deref())?;
        if let Some(missing) = missing {
            let answer = node_request(
                &node,
                "POST",
                "/api/secrets/mine/settings",
                Some(&serde_json::json!({ "missing": missing })),
            )?;
            print_policy_answer(&node, &answer, json);
        } else {
            let answer = node_request(&node, "GET", "/api/secrets/mine", None)?;
            print_policy_answer(&node, &answer, json);
        }
        return Ok(());
    }
    if enable && disable {
        return Err("--enable and --disable are mutually exclusive".to_string());
    }
    let mut policy = UserSecretsPolicy::load(store.config());
    let edited =
        enable || disable || overridable.is_some() || missing.is_some() || max_lease.is_some();
    if edited {
        if enable {
            policy.enabled = true;
        }
        if disable {
            policy.enabled = false;
        }
        if let Some(overridable) = overridable {
            policy.overridable = overridable
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
        }
        if let Some(missing) = &missing {
            policy.missing = parse_missing(missing)?;
        }
        if let Some(max_lease) = max_lease {
            policy.max_lease = Some(max_lease);
        }
        policy.save(store.config()).map_err(|e| e.to_string())?;
    }
    if json {
        print_json(&serde_json::json!({
            "enabled": policy.enabled,
            "overridable": policy.overridable,
            "missing": missing_label(policy.missing),
            "max_lease": policy.max_lease,
        }));
    } else {
        println!(
            "user_secrets: {} — overridable: {} — missing: {}{}",
            if policy.enabled {
                "enabled"
            } else {
                "disabled"
            },
            if policy.overridable.is_empty() {
                "(none)".to_string()
            } else {
                policy.overridable.join(", ")
            },
            missing_label(policy.missing),
            policy
                .max_lease
                .as_deref()
                .map(|l| format!(" — max_lease: {l}"))
                .unwrap_or_default(),
        );
    }
    Ok(())
}

fn missing_label(missing: Missing) -> &'static str {
    match missing {
        Missing::Server => "server",
        Missing::Wait => "wait",
        Missing::Fail => "fail",
    }
}

fn parse_missing(text: &str) -> Result<Missing, String> {
    match text {
        "server" => Ok(Missing::Server),
        "wait" => Ok(Missing::Wait),
        "fail" => Ok(Missing::Fail),
        other => Err(format!(
            "unrecognised --missing value: {other} (want server, wait or fail)"
        )),
    }
}

fn print_policy_answer(node: &str, answer: &serde_json::Value, json: bool) {
    if json {
        print_json(answer);
    } else {
        println!("{node}: {answer}");
    }
}

/// This device's own username for `node` — the credential's non-secret half
/// (`adi_mesh::auth::Credential::user`, "stored in the clear"). The password is never kept
/// anywhere after pairing (neither side stores it; both store its
/// verifier), so [`read_password`] asks for it fresh every time.
pub(crate) fn node_username(node: &str) -> Result<String, String> {
    adi_mesh::node_api::node_username(node)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("not paired with {node} — see `adi-mono mesh list`"))
}

/// Prompt for `node`'s password on stderr, so a piped stdout stays clean of it. Plain text, not
/// hidden — the same trade `secrets set`'s stdin convenience already makes, and there is no
/// terminal-echo crate in this binary's dependency tree to hide it with.
pub(crate) fn read_password(node: &str) -> Result<String, String> {
    use std::io::Write as _;
    eprint!("Password for {node}: ");
    std::io::stderr().flush().ok();
    let mut line = String::new();
    std::io::stdin()
        .read_line(&mut line)
        .map_err(|e| e.to_string())?;
    let trimmed = line.trim_end_matches(['\n', '\r']);
    if trimmed.is_empty() {
        return Err("a password is required".to_string());
    }
    Ok(trimmed.to_string())
}

/// One request to `node`'s own `app` service, through this machine's local mesh gateway —
/// the dashboard-transfer addressing (`adi_mesh::node_api`, lifted out of this module when the
/// BYO-credentials `mesh` verbs needed the same capability, ADI-MONO-180 P2.5).
pub(crate) fn node_request(
    node: &str,
    method: &str,
    path: &str,
    body: Option<&serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let username = node_username(node)?;
    let password = read_password(node)?;
    let client = adi_mesh::node_api::gateway_client(NODE_TIMEOUT).map_err(|e| e.to_string())?;
    adi_mesh::node_api::node_request(&client, node, &username, &password, method, path, body)
        .map_err(|e| e.to_string())
}

/// Seal `value` on this device and upload it to `node`'s own scope
/// (ADI-MONO-180 P2.1/P2.2): a fresh DEK seals the value, this device's own key-wrapping key
/// (`adi_mesh::devicekey`) wraps the DEK, and only the sealed result crosses the wire. `name` is
/// the AAD label — stable for as long as this device calls `node` by this petname, and never
/// checked by the server, which never opens either seal (§8's whole point).
fn set_user_secret(
    node: &str,
    name: &str,
    value: &str,
    description: Option<&str>,
) -> Result<serde_json::Value, String> {
    let wrap_key = adi_mesh::devicekey::load_or_create().map_err(|e| e.to_string())?;
    let dek = adi_secrets::wrap::generate_dek();
    let (nonce, ciphertext) = adi_secrets::wrap::seal_value(&dek, node, name, value.as_bytes())
        .map_err(|e| e.to_string())?;
    let (wrap_nonce, wrapped) =
        adi_secrets::wrap::wrap_dek(&wrap_key, node, name, &dek).map_err(|e| e.to_string())?;
    let body = serde_json::json!({
        "name": name,
        "description": description,
        "nonce": nonce,
        "ciphertext": ciphertext,
        "wraps": [{
            "kind": adi_mesh::devicekey::KIND,
            "nonce": wrap_nonce,
            "wrapped": wrapped,
        }],
    });
    node_request(node, "POST", "/api/secrets/mine/set", Some(&body))
}

/// Read a secret value from stdin, dropping a single trailing newline so a piped
/// `echo`/`printf` doesn't smuggle one into the stored value.
fn read_stdin_value() -> Result<String, String> {
    use std::io::Read as _;
    let mut buf = String::new();
    std::io::stdin()
        .read_to_string(&mut buf)
        .map_err(|e| e.to_string())?;
    let trimmed = buf.strip_suffix('\n').unwrap_or(&buf);
    Ok(trimmed.strip_suffix('\r').unwrap_or(trimmed).to_string())
}

/// Print a secret's metadata as a human line plus its description — never the value.
fn print_secret(secret: &Secret) {
    println!(
        "{} [{}]",
        secret.name,
        scope_label(secret.project.as_deref())
    );
    if let Some(description) = &secret.description {
        println!("  {description}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, OnceLock};
    use std::time::Duration;

    use clap::{CommandFactory as _, Parser};

    /// A parser wrapper, so the group's argv surface can be exercised without the whole
    /// `adi-mono` command tree — the same harness `mesh`'s own tests use.
    #[derive(Debug, Parser)]
    #[command(name = "secrets")]
    struct Harness {
        #[command(subcommand)]
        command: SecretsCommand,
    }

    fn command_line(words: &[&str]) -> Vec<String> {
        std::iter::once("secrets")
            .chain(words.iter().copied())
            .map(ToString::to_string)
            .collect()
    }

    fn parse(words: &[&str]) -> SecretsCommand {
        Harness::try_parse_from(command_line(words))
            .unwrap_or_else(|e| panic!("{words:?} should parse: {e}"))
            .command
    }

    #[test]
    fn the_command_tree_is_well_formed() {
        Harness::command().debug_assert();
    }

    #[test]
    fn rm_takes_user_and_node() {
        match parse(&["rm", "CLAUDE_CODE_OAUTH_TOKEN", "--user", "--node", "box-b"]) {
            SecretsCommand::Rm {
                name, user, node, ..
            } => {
                assert_eq!(name, "CLAUDE_CODE_OAUTH_TOKEN");
                assert!(user);
                assert_eq!(node, Some("box-b".to_string()));
            }
            other => panic!("not an Rm: {other:?}"),
        }
    }

    #[test]
    fn set_takes_user_and_node() {
        match parse(&["set", "K", "v", "--user", "--node", "box-b"]) {
            SecretsCommand::Set {
                name,
                value,
                user,
                node,
                ..
            } => {
                assert_eq!(name, "K");
                assert_eq!(value, Some("v".to_string()));
                assert!(user);
                assert_eq!(node, Some("box-b".to_string()));
            }
            other => panic!("not a Set: {other:?}"),
        }
    }

    #[test]
    fn policy_takes_every_server_side_flag_and_user_node() {
        match parse(&[
            "policy",
            "--enable",
            "--overridable",
            "CLAUDE_CODE_OAUTH_TOKEN,ANTHROPIC_API_KEY",
            "--missing",
            "fail",
            "--max-lease",
            "72h",
        ]) {
            SecretsCommand::Policy {
                user,
                node,
                enable,
                disable,
                overridable,
                missing,
                max_lease,
                ..
            } => {
                assert!(!user);
                assert_eq!(node, None);
                assert!(enable);
                assert!(!disable);
                assert_eq!(
                    overridable,
                    Some(vec![
                        "CLAUDE_CODE_OAUTH_TOKEN".to_string(),
                        "ANTHROPIC_API_KEY".to_string()
                    ])
                );
                assert_eq!(missing, Some("fail".to_string()));
                assert_eq!(max_lease, Some("72h".to_string()));
            }
            other => panic!("not a Policy: {other:?}"),
        }

        match parse(&["policy", "--user", "--node", "box-b", "--missing", "wait"]) {
            SecretsCommand::Policy {
                user,
                node,
                missing,
                ..
            } => {
                assert!(user);
                assert_eq!(node, Some("box-b".to_string()));
                assert_eq!(missing, Some("wait".to_string()));
            }
            other => panic!("not a Policy: {other:?}"),
        }
    }

    #[test]
    fn leases_takes_an_optional_node() {
        match parse(&["leases"]) {
            SecretsCommand::Leases { node, json } => {
                assert!(node.is_none() && !json);
            }
            other => panic!("not a Leases: {other:?}"),
        }
        match parse(&["leases", "--node", "box-b", "--json"]) {
            SecretsCommand::Leases { node, json } => {
                assert_eq!(node, Some("box-b".to_string()));
                assert!(json);
            }
            other => panic!("not a Leases: {other:?}"),
        }
    }

    /// `local_leases_at` is what `run_leases(None, ..)` calls once pointed at this machine's real,
    /// reserved `adi-app` port (`local_leases`) — tested here against a port deliberately bound
    /// to nothing instead, so the test depends on no ambient service (this machine, in fact, has
    /// a real `adi-app` listening on its own reserved port, which a test must never touch). The
    /// gap this closes is the refusal `run_leases(None, ..)` used to answer unconditionally.
    #[test]
    fn local_leases_at_an_unreachable_port_names_it_in_the_error() {
        // Bind to port 0 to let the OS hand back a free one, then drop the listener immediately
        // — nothing is listening on it a moment later, and it is vanishingly unlikely anything
        // else on the machine grabs the exact same number before the next line runs.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .expect("bind an ephemeral port")
            .local_addr()
            .expect("read it back")
            .port();
        let err = local_leases_at(port).expect_err("nothing listens there any more");
        assert!(err.contains(&port.to_string()), "{err}");
    }

    #[test]
    fn require_node_refuses_user_with_no_node() {
        assert!(require_node(None).is_err());
        assert_eq!(require_node(Some("box-b")).unwrap(), "box-b");
    }

    /// `get --reveal`/`read`'s shared `reveal_value` — the CLI half of ADI-MONO-248's
    /// refresh-on-read (the HTTP half, `/api/secrets/reveal`, goes through the exact same
    /// `adi_oauth::token::reveal_or_refresh` this calls). A plain secret and a non-due OAuth
    /// secret (relay or oauth-router) all come back as stored, with no network attempt
    /// possible — proof is that this test has no fake provider server to answer one. The
    /// "refreshes an expired relay secret and persists the rotation" guarantee itself is
    /// proven once, against a real fake token endpoint, in `adi_oauth::token`'s own test suite
    /// — this crate shares that exact function rather than re-implementing it.
    #[test]
    fn reveal_value_is_refresh_aware_and_leaves_what_is_not_due_untouched() {
        let store = scratch("reveal-value");
        store
            .set(None, "PLAIN", "p-value", None)
            .expect("set plain");
        assert_eq!(reveal_value(&store, None, "PLAIN").unwrap(), "p-value");

        store
            .set_oauth(
                None,
                "FRESH_RELAY",
                &adi_secrets::OAuthToken {
                    provider: "x".into(),
                    access_token: "at-fresh".into(),
                    refresh_token: Some("rt-fresh".into()),
                    expires_at: Some(adi_config::now_unix() + 3600),
                    scope: None,
                    via_relay: true,
                },
                None,
            )
            .expect("set fresh relay secret");
        assert_eq!(
            reveal_value(&store, None, "FRESH_RELAY").unwrap(),
            "at-fresh"
        );

        store
            .set_oauth(
                None,
                "EXPIRED_ROUTER",
                &adi_secrets::OAuthToken {
                    provider: "google".into(),
                    access_token: "at-stale-router".into(),
                    refresh_token: Some("rt-router".into()),
                    expires_at: Some(adi_config::now_unix().saturating_sub(10)),
                    scope: None,
                    via_relay: false,
                },
                None,
            )
            .expect("set expired router secret");
        assert_eq!(
            reveal_value(&store, None, "EXPIRED_ROUTER").unwrap(),
            "at-stale-router"
        );

        assert!(reveal_value(&store, None, "NOPE").is_err());
    }

    /// What ends a sign-in is a task `start` leaves running — the registry's poller — so the wait
    /// has to share that task's runtime. The stand-in poller here answers only once the wait has
    /// asked for a status, which is after `start` returned: one that was cancelled in between
    /// never answers, and the wait runs into its deadline.
    #[test]
    fn an_oauth_wait_ends_with_the_verdict_of_the_task_start_spawned() {
        let asked = Arc::new(AtomicBool::new(false));
        let verdict = Arc::new(OnceLock::new());
        let poller = {
            let (asked, verdict) = (Arc::clone(&asked), Arc::clone(&verdict));
            async move {
                while !asked.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
                let _ = verdict.set(FlowStatus::Done {
                    name: "X_TOKEN".to_string(),
                });
            }
        };

        let (flow, status) = start_and_wait(
            &new_runtime(),
            async {
                tokio::spawn(poller);
                Ok("flow-1")
            },
            |_| {
                asked.store(true, Ordering::SeqCst);
                Some(verdict.get().cloned().unwrap_or(FlowStatus::Pending))
            },
            Duration::from_secs(10),
        )
        .expect("starts");

        assert_eq!(flow, "flow-1");
        assert_eq!(
            status,
            FlowStatus::Done {
                name: "X_TOKEN".to_string()
            }
        );
    }

    /// A flow nothing ever answers for ends as an error, so neither output mode waits forever.
    #[test]
    fn an_oauth_wait_gives_up_at_its_deadline() {
        let wait_on = |status: Option<FlowStatus>| {
            let ((), status) = start_and_wait(
                &new_runtime(),
                async { Ok(()) },
                |()| status.clone(),
                Duration::ZERO,
            )
            .expect("starts");
            status
        };
        for unfinished in [
            None,
            Some(FlowStatus::Pending),
            Some(FlowStatus::Exchanging),
        ] {
            let status = wait_on(unfinished.clone());
            assert!(
                matches!(status, FlowStatus::Error { .. }),
                "{unfinished:?} ended as {status:?}"
            );
        }

        let done = FlowStatus::Done {
            name: "X_TOKEN".to_string(),
        };
        assert_eq!(
            wait_on(Some(done.clone())),
            done,
            "a verdict already in wins over the deadline"
        );
    }

    #[test]
    fn missing_round_trips_through_its_wire_spelling() {
        for (text, missing) in [
            ("server", Missing::Server),
            ("wait", Missing::Wait),
            ("fail", Missing::Fail),
        ] {
            assert_eq!(parse_missing(text).unwrap(), missing);
            assert_eq!(missing_label(missing), text);
        }
        assert!(parse_missing("nonsense").is_err());
    }

    fn scratch(tag: &str) -> Secrets {
        let root = std::env::temp_dir().join(format!(
            "adi-cli-secrets-policy-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Secrets::with_config(adi_config::Config::with_root(root))
    }

    /// `secrets policy` with no edit flags only reads — the fresh store's defaults, since it is
    /// never written just by being asked about.
    #[test]
    fn policy_with_no_edit_flags_only_reads() {
        let store = scratch("read-only");
        run_policy(&store, false, None, false, false, None, None, None, true).expect("read");
        assert!(!UserSecretsPolicy::load(store.config()).enabled);
    }

    /// The local admin path round-trips every field in one call, and a blank entry in
    /// `--overridable` is dropped the same way the HTTP route drops one.
    #[test]
    fn policy_local_edit_round_trips_every_field() {
        let store = scratch("edit-round-trip");
        run_policy(
            &store,
            false,
            None,
            true,
            false,
            Some(vec![
                "CLAUDE_CODE_OAUTH_TOKEN".to_string(),
                "  ".to_string(),
            ]),
            Some("fail".to_string()),
            Some("72h".to_string()),
            true,
        )
        .expect("edit");

        let policy = UserSecretsPolicy::load(store.config());
        assert!(policy.enabled);
        assert_eq!(
            policy.overridable,
            vec!["CLAUDE_CODE_OAUTH_TOKEN".to_string()]
        );
        assert_eq!(policy.missing, Missing::Fail);
        assert_eq!(policy.max_lease, Some("72h".to_string()));

        // `--disable` turns it back off without touching the rest.
        run_policy(&store, false, None, false, true, None, None, None, true).expect("disable");
        let policy = UserSecretsPolicy::load(store.config());
        assert!(!policy.enabled);
        assert_eq!(
            policy.missing,
            Missing::Fail,
            "untouched by a disable-only call"
        );
    }

    #[test]
    fn policy_refuses_enable_and_disable_together() {
        let store = scratch("enable-disable-conflict");
        assert!(run_policy(&store, false, None, true, true, None, None, None, false).is_err());
    }

    #[test]
    fn policy_user_without_node_is_refused_before_any_network_call() {
        let store = scratch("user-no-node");
        let err = run_policy(&store, true, None, false, false, None, None, None, false)
            .expect_err("refused");
        assert!(err.contains("--node"), "{err}");
    }
}
