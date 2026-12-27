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

use std::fs::{File, TryLockError};
use std::io::Write;
use std::sync::Arc;

use adi_core::{Adi, Missing, Secret, Secrets, UserSecretsPolicy};
use adi_oauth::registry::{FLOW_TIMEOUT, FlowRegistry, FlowStatus, StartedFlow};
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

/// How long this machine's own `adi-app` may take over one request about a sign-in. To start one
/// it registers with the relay first, and gives the relay 15 seconds of its own.
const APP_SIGN_IN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// The file a `secrets oauth start` holds locked while it pulls redirects from the relay itself.
/// It sits beside the node's relay keys, which are what the relay knows the puller by.
const PULL_LOCK: &str = "callback-pull.lock";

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
    ///
    /// While this machine's adi-app is running, adi-app runs the sign-in, and it is lost if
    /// adi-app stops. Without adi-app this command runs it, and only one can wait at a time.
    Start(OauthStart),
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

#[derive(Debug, clap::Args)]
pub(crate) struct OauthStart {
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
    /// Print one JSON object per line: both URLs as soon as there are any (`"status":
    /// "pending"`), then how the sign-in ended (`done` or `error`). A failed one exits 1.
    #[arg(long)]
    json: bool,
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
            PolicyArgs {
                scope: if user {
                    PolicyScope::User
                } else {
                    PolicyScope::Local
                },
                node,
                enable,
                disable,
                overridable,
                missing,
                max_lease,
                json,
            },
        )?,
        SecretsCommand::Leases { node, json } => run_leases(node, json)?,
        SecretsCommand::Oauth(command) => run_oauth(&store, command)?,
    }
    Ok(())
}

/// `secrets oauth ...`: both subcommands act on this machine's own node — there is no `--node`
/// here, unlike every other scope-aware verb in this file, because the whole point of the
/// callback relay is that it is *this* node's own relay identity and *this* node's own
/// `adi-secrets` store that end up holding the token; a remote node would need to run its own
/// `start`, not have this one reach into it.
fn run_oauth(store: &Secrets, command: OauthCommand) -> Result<(), String> {
    let registry = FlowRegistry::open(store.clone()).map_err(|e| e.to_string())?;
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
        OauthCommand::Start(request) => oauth_start(
            &registry,
            store.config(),
            adi_core::app::port(),
            &request,
            OAUTH_WAIT,
            &mut std::io::stdout(),
        )?,
    }
    Ok(())
}

/// `secrets oauth start`: start a sign-in, write its links to `out` as soon as there are any, and
/// wait for it to end.
///
/// The relay gives each redirect away once, to whichever process of this node asks first, and a
/// process that knows nothing of the sign-in it belongs to drops it. With two processes pulling,
/// any sign-in can lose its redirect to the other one and hang. A running `adi-app` pulls for the
/// panel's sign-ins, so it is given this one as well, and only without it does this command pull
/// for itself, under [`lock_pull`].
fn oauth_start(
    registry: &Arc<FlowRegistry>,
    store: &adi_config::Config,
    app_port: u16,
    request: &OauthStart,
    give_up_after: std::time::Duration,
    out: &mut impl Write,
) -> Result<(), String> {
    let mut print = |line: String| print_line(out, line);
    let mut print_links = |started: &StartedFlow| {
        if request.json {
            let line = serde_json::json!({
                "status": "pending",
                "authorize_url": started.authorize_url,
                "callback_url": started.callback_url,
            });
            return print(line.to_string());
        }
        print(format!(
            "Callback URL (register this with {} once): {}",
            request.provider, started.callback_url
        ))?;
        print(format!("Open to sign in: {}", started.authorize_url))?;
        eprintln!("Waiting for the sign-in to complete…");
        Ok(())
    };

    let (started, status) = if let Some(app) = LocalApp::pulling_for(registry, app_port, request)? {
        // Only a look, let go at once: a command that has pulled since before the app came up
        // would take this redirect. Shared, so that two commands looking do not refuse each other.
        drop(lock_pull(store, File::try_lock_shared)?);
        let started = app.start(request)?;
        print_links(&started)?;
        let status = wait_for_end(
            || app.status(&started.flow_id),
            std::time::Duration::from_secs(1),
            give_up_after,
        );
        (started, status)
    } else {
        let _pulling = lock_pull(store, File::try_lock)?;
        let runtime = new_runtime();
        let start = async {
            let started = registry
                .start(
                    &request.provider,
                    request.project.as_deref(),
                    &request.name,
                    request.scope.clone().unwrap_or_default(),
                    request.description.clone(),
                )
                .await?;
            print_links(&started)?;
            Ok(started)
        };
        let status = |started: &StartedFlow| registry.status(&started.flow_id);
        start_and_wait(&runtime, start, status, give_up_after)?
    };

    match status {
        FlowStatus::Done { name } if request.json => {
            let line = serde_json::json!({
                "status": "done",
                "name": name,
                "callback_url": started.callback_url,
            });
            print(line.to_string())
        }
        FlowStatus::Done { name } => print(format!(
            "Signed in. Stored as secret {name} in {}.",
            scope_label(request.project.as_deref())
        )),
        FlowStatus::Error { message } => {
            if request.json {
                print(serde_json::json!({ "status": "error", "message": message }).to_string())?;
            }
            Err(message)
        }
        FlowStatus::Pending | FlowStatus::Exchanging => {
            unreachable!("`wait_for_end` only returns a status a sign-in ended with")
        }
    }
}

/// Write `line` to `out` and flush it: whoever reads a pipe has to get a link while the command that
/// printed it still waits for somebody to use it.
pub(crate) fn print_line(out: &mut impl Write, line: impl std::fmt::Display) -> Result<(), String> {
    writeln!(out, "{line}")
        .and_then(|()| out.flush())
        .map_err(|e| format!("writing to stdout: {e}"))
}

/// Take [`PULL_LOCK`] in `store` with `lock`, or fail because another command is pulling. The lock
/// lasts as long as the file is kept.
///
/// `None` is a store that cannot lock files. The sign-in goes ahead there: it needs the lock only
/// when a second one is started beside it.
fn lock_pull(
    store: &adi_config::Config,
    lock: fn(&File) -> Result<(), TryLockError>,
) -> Result<Option<File>, String> {
    let open = |dir: &std::path::Path| {
        File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join(PULL_LOCK))
    };
    let module = store.module(adi_relay::keys::MODULE);
    let Some(file) = module.ensure_dir().ok().and_then(|dir| open(dir).ok()) else {
        return Ok(None);
    };
    match lock(&file) {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::Error(_)) => Ok(None),
        Err(TryLockError::WouldBlock) => Err(format!(
            "another `adi-mono secrets oauth start` is still waiting for its sign-in — finish that \
             one or stop it with Ctrl-C, then run this again (left alone, it gives up after {} \
             minutes)",
            OAUTH_WAIT.as_secs() / 60
        )),
    }
}

/// Start a sign-in on `runtime` and keep that up until it has ended: what finishes the flow is a
/// task `start` leaves running there, and that task lives no longer than the runtime does.
fn start_and_wait<S>(
    runtime: &tokio::runtime::Runtime,
    start: impl std::future::Future<Output = Result<S, String>>,
    status: impl Fn(&S) -> Option<FlowStatus>,
    give_up_after: std::time::Duration,
) -> Result<(S, FlowStatus), String> {
    let started = runtime.block_on(start)?;
    let status = wait_for_end(
        || status(&started),
        std::time::Duration::from_millis(500),
        give_up_after,
    );
    Ok((started, status))
}

/// Ask for a sign-in's `status` at every `interval` until it has ended.
///
/// A flow that has not ended `give_up_after` from now is reported as [`FlowStatus::Error`], the
/// way the registry reports one it timed out itself.
fn wait_for_end(
    status: impl Fn() -> Option<FlowStatus>,
    interval: std::time::Duration,
    give_up_after: std::time::Duration,
) -> FlowStatus {
    let deadline = std::time::Instant::now() + give_up_after;
    loop {
        match status() {
            Some(FlowStatus::Pending | FlowStatus::Exchanging) | None => {}
            Some(ended) => return ended,
        }
        if std::time::Instant::now() >= deadline {
            let message = "timed out waiting for the sign-in to complete".to_string();
            return FlowStatus::Error { message };
        }
        std::thread::sleep(interval);
    }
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
    LocalApp::at(port, NODE_TIMEOUT)?.request("/api/leases", None)
}

/// This machine's own `adi-app`, addressed on loopback the way [`local_leases`] explains.
struct LocalApp {
    client: adi_mesh::node_api::GatewayClient,
    port: u16,
}

impl LocalApp {
    fn at(port: u16, timeout: std::time::Duration) -> Result<Self, String> {
        let client = adi_mesh::node_api::gateway_client(timeout).map_err(|e| e.to_string())?;
        Ok(Self { client, port })
    }

    /// The `adi-app` on `port`, if it is one that pulls the redirects `registry` would.
    ///
    /// It shows that by naming the same callback URL for the secret, which the relay gives out to
    /// one node identity only. An app that names another URL is on another relay, or has a store
    /// of its own, where the token would end up. One that names none is not running, is from
    /// before these routes, or cannot reach the relay. Neither can take a redirect of `registry`.
    fn pulling_for(
        registry: &FlowRegistry,
        port: u16,
        request: &OauthStart,
    ) -> Result<Option<Self>, String> {
        let app = Self::at(port, APP_SIGN_IN_TIMEOUT)?;
        let body = serde_json::json!({
            "name": request.name,
            "provider": request.provider,
            "project": request.project,
        });
        let Ok(theirs) = app.request("/api/oauth/callback-url", Some(&body)) else {
            return Ok(None);
        };
        let ours =
            block_on(registry.register_callback_url(request.project.as_deref(), &request.name))?;
        Ok((theirs["callback_url"] == ours).then_some(app))
    }

    fn start(&self, request: &OauthStart) -> Result<StartedFlow, String> {
        let body = serde_json::json!({
            "name": request.name,
            "provider": request.provider,
            "project": request.project,
            "scope": request.scope,
            "description": request.description,
        });
        let answer = self.request("/api/oauth/start", Some(&body))?;
        let field = |name: &str| match answer[name].as_str() {
            Some(value) => Ok(value.to_string()),
            None => Err(format!("adi-app started the sign-in but gave no {name}")),
        };
        Ok(StartedFlow {
            flow_id: field("flow_id")?,
            authorize_url: field("authorize_url")?,
            callback_url: field("callback_url")?,
        })
    }

    /// Where the sign-in `flow_id` stands, or `None` when the app is too busy to say.
    ///
    /// The app keeps its sign-ins in memory. One that has stopped or been restarted since will
    /// never finish this one, so that is an end too.
    fn status(&self, flow_id: &str) -> Option<FlowStatus> {
        let lost = |how: &str| FlowStatus::Error {
            message: format!("adi-app {how} before the sign-in was complete — run this again"),
        };
        let path = format!("/api/oauth/status?flow={flow_id}");
        let Ok(answer) = self.request(&path, None) else {
            return self.is_down().then(|| lost("stopped"));
        };
        let text = |name: &str| answer[name].as_str().unwrap_or_default().to_string();
        Some(match answer["status"].as_str()? {
            "done" => FlowStatus::Done { name: text("name") },
            "error" => FlowStatus::Error {
                message: text("message"),
            },
            "unknown" => lost("was restarted"),
            _ => FlowStatus::Pending,
        })
    }

    fn is_down(&self) -> bool {
        std::net::TcpStream::connect(("127.0.0.1", self.port))
            .is_err_and(|e| e.kind() == std::io::ErrorKind::ConnectionRefused)
    }

    /// The app's JSON answer to a POST of `body`, or to a GET without one. A refusal is an error,
    /// with the app's own reason for it.
    fn request(
        &self,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<serde_json::Value, String> {
        let port = self.port;
        let url = format!("http://127.0.0.1:{port}{path}");
        let request = match body {
            Some(body) => self.client.post(url).json(body),
            None => self.client.get(url),
        };
        let response = request.send().map_err(|e| {
            format!("reaching this machine's own adi-app on 127.0.0.1:{port}: {e} — is it running?")
        })?;
        let status = response.status();
        let text = response
            .text()
            .map_err(|e| format!("reading adi-app's answer: {e}"))?;
        let answer: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| format!("adi-app answered something that is not JSON: {e}"))?;
        if !status.is_success() {
            let reason = answer["error"].as_str().unwrap_or(&text);
            return Err(format!("adi-app: {reason}"));
        }
        Ok(answer)
    }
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

/// Whether `secrets policy` targets the local store or a remote user's settings.
#[derive(Default)]
enum PolicyScope {
    #[default]
    Local,
    User,
}

/// Options for `secrets policy`, local and `--user --node` both.
#[derive(Default)]
struct PolicyArgs {
    scope: PolicyScope,
    node: Option<String>,
    enable: bool,
    disable: bool,
    overridable: Option<Vec<String>>,
    missing: Option<String>,
    max_lease: Option<String>,
    json: bool,
}

/// `secrets policy`, local and `--user --node` both.
fn run_policy(store: &Secrets, args: PolicyArgs) -> Result<(), String> {
    let PolicyArgs {
        scope,
        node,
        enable,
        disable,
        overridable,
        missing,
        max_lease,
        json,
    } = args;
    if matches!(scope, PolicyScope::User) {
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
    let edited =
        enable || disable || overridable.is_some() || missing.is_some() || max_lease.is_some();
    let policy = if edited {
        let missing = missing.as_deref().map(parse_missing).transpose()?;
        // Refuses a file it cannot read, where `load` answers the defaults: saving those would
        // erase every rule but the one that changes.
        UserSecretsPolicy::edit(store.config(), |policy| {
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
            if let Some(missing) = missing {
                policy.missing = missing;
            }
            if let Some(max_lease) = max_lease {
                policy.max_lease = Some(max_lease);
            }
        })
        .map_err(|e| e.to_string())?
    } else {
        UserSecretsPolicy::load(store.config())
    };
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
pub(crate) mod tests {
    use super::*;
    use std::io::{BufRead as _, BufReader, Read as _};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;

    use clap::{CommandFactory as _, Parser};
    use serde_json::{Value, json};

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

    const CALLBACK_URL: &str = "https://relay.example/cb_1";
    const AUTHORIZE_URL: &str = "https://provider.example/authorize?state=s1";

    /// An HTTP server on loopback that stands in for `adi-app` or for the relay.
    pub(crate) struct Server {
        pub(crate) port: u16,
        seen: Arc<Mutex<Vec<(String, Value)>>>,
    }

    impl Server {
        /// Answer each request, known by its method and path, with the status and JSON `answer`
        /// has for it. `None` stops the server: that request gets no answer, and the port is shut.
        pub(crate) fn start(
            answer: impl Fn(&str) -> Option<(u16, Value)> + Send + 'static,
        ) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind an ephemeral port");
            let port = listener.local_addr().expect("read it back").port();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let log = Arc::clone(&seen);
            std::thread::spawn(move || {
                while let Ok((mut stream, _)) = listener.accept() {
                    let (route, body) = read_request(&stream);
                    if route.is_empty() {
                        // `LocalApp::is_down` connects and asks for nothing.
                        continue;
                    }
                    log.lock().unwrap().push((route.clone(), body));
                    let Some((status, answer)) = answer(&route) else {
                        // Before `stream`, so that whoever sees it close finds the port shut.
                        drop(listener);
                        return;
                    };
                    let answer = answer.to_string();
                    let _ = write!(
                        stream,
                        "HTTP/1.1 {status} Status\r\nContent-Type: application/json\r\n\
                         Content-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                        answer.len()
                    );
                }
            });
            Self { port, seen }
        }

        /// The routes asked for so far, with the same one asked for in a row given once.
        fn routes(&self) -> Vec<String> {
            let seen = self.seen.lock().unwrap();
            let mut routes: Vec<String> = seen.iter().map(|(route, _)| route.clone()).collect();
            routes.dedup();
            routes
        }

        pub(crate) fn body_of(&self, route: &str) -> Value {
            let seen = self.seen.lock().unwrap();
            let (_, body) = seen.iter().find(|(r, _)| r == route).expect(route);
            body.clone()
        }
    }

    fn read_request(stream: &TcpStream) -> (String, Value) {
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        reader.read_line(&mut line).expect("a request line");
        let route = line.trim_end().trim_end_matches(" HTTP/1.1").to_string();
        let mut body = Vec::new();
        loop {
            line.clear();
            reader.read_line(&mut line).expect("a header");
            let header = line.trim_end().to_ascii_lowercase();
            if let Some(length) = header.strip_prefix("content-length:") {
                body = vec![0; length.trim().parse().expect("a length")];
            }
            if header.is_empty() {
                break;
            }
        }
        reader.read_exact(&mut body).expect("a body");
        (route, serde_json::from_slice(&body).unwrap_or_default())
    }

    /// What a command has written so far, to be read while it is still running. What it has not
    /// flushed cannot be read yet, as with a pipe.
    #[derive(Clone, Default)]
    pub(crate) struct Output {
        unflushed: Vec<u8>,
        flushed: Arc<Mutex<Vec<u8>>>,
    }

    impl Write for Output {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.unflushed.write(bytes)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            self.flushed.lock().unwrap().append(&mut self.unflushed);
            Ok(())
        }
    }

    impl Output {
        pub(crate) fn json_lines(&self) -> Vec<Value> {
            String::from_utf8(self.flushed.lock().unwrap().clone())
                .expect("text")
                .lines()
                .map(|line| serde_json::from_str(line).expect("a JSON object on each line"))
                .collect()
        }

        /// The `state` in the link the command has written, once it has written one.
        pub(crate) fn state(&self) -> Option<String> {
            let first = self.json_lines().into_iter().next()?;
            let link = first["authorize_url"].as_str().expect("a link").to_string();
            let (_, state) = link.split_once("state=").expect("a state");
            Some(state.split('&').next().unwrap_or_default().to_string())
        }
    }

    /// A node with a scratch store of its own and X's client credentials, and the relay it pulls.
    /// The relay says the user turned the sign-in down as soon as `out` holds the link to it, so
    /// a sign-in this node pulls for itself ends with that and never asks the real provider. To a
    /// pull without the lock it says that instead.
    struct Node {
        store: Secrets,
        registry: Arc<FlowRegistry>,
        relay: Server,
        out: Output,
    }

    impl Node {
        fn new(tag: &str) -> Self {
            let store = scratch(tag);
            for key in ["X_CLIENT_ID", "X_CLIENT_SECRET"] {
                store.set(None, key, "scratch", None).expect("set");
            }
            let identity = adi_relay::keys::load_or_create_in(store.config()).expect("relay keys");
            let sealing_key = identity.sealing_public();
            let lock = store
                .config()
                .module(adi_relay::keys::MODULE)
                .raw_path(PULL_LOCK);
            let out = Output::default();
            let relay = Server::start({
                let out = out.clone();
                move |route| match route {
                    "POST /v1/callbacks" => Some((200, json!({"id": "cb_1", "url": CALLBACK_URL}))),
                    "GET /v1/callback-pull" => {
                        let Some(state) = out.state() else {
                            std::thread::sleep(Duration::from_millis(10));
                            return Some((200, json!({"records": []})));
                        };
                        let locked = File::open(&lock).is_ok_and(|file| {
                            matches!(file.try_lock(), Err(TryLockError::WouldBlock))
                        });
                        let error = if locked {
                            "access_denied"
                        } else {
                            "pulled_unlocked"
                        };
                        let query = format!("error={error}&state={state}");
                        let sealed =
                            adi_relay::seal::seal(&sealing_key, "cb_1", 1, query.as_bytes());
                        let record = json!({
                            "id": 1,
                            "callback_id": "cb_1",
                            "sealed": {
                                "ephemeral_pubkey": sealed.ephemeral_pubkey_b64(),
                                "nonce": sealed.nonce_b64(),
                                "ciphertext": sealed.ciphertext_b64(),
                            },
                        });
                        Some((200, json!({ "records": [record] })))
                    }
                    _ => Some((404, Value::Null)),
                }
            });
            let relay_url = format!("http://127.0.0.1:{}", relay.port);
            let registry = FlowRegistry::with_identity(store.clone(), identity, relay_url);
            Self {
                store,
                registry,
                relay,
                out,
            }
        }

        /// `secrets oauth start X_TOKEN --json`, with `app_port` for the port of `adi-app`.
        fn start(&self, app_port: u16) -> Result<(), String> {
            let words = "oauth start X_TOKEN --provider x --scope a,b --description why --json";
            let words: Vec<&str> = words.split(' ').collect();
            let SecretsCommand::Oauth(OauthCommand::Start(request)) = parse(&words) else {
                panic!("not an `oauth start`");
            };
            let mut out = self.out.clone();
            oauth_start(
                &self.registry,
                self.store.config(),
                app_port,
                &request,
                Duration::from_secs(20),
                &mut out,
            )
        }
    }

    impl Drop for Node {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.store.config().root());
        }
    }

    /// An `adi-app` that pulls the same relay as every [`Node`], and answers with `status` when
    /// it is asked how its sign-in is doing.
    fn app(status: impl Fn() -> Option<(u16, Value)> + Send + 'static) -> Server {
        Server::start(move |route| match route {
            "POST /api/oauth/callback-url" => Some((200, json!({ "callback_url": CALLBACK_URL }))),
            "POST /api/oauth/start" => {
                let started = json!({
                    "flow_id": "flow-1",
                    "authorize_url": AUTHORIZE_URL,
                    "callback_url": CALLBACK_URL,
                });
                Some((200, started))
            }
            _ => status(),
        })
    }

    /// The relay gives a redirect to whichever process of the node asks first, so with an app
    /// that pulls it too, this command must not. And with `--json` the link has to be out while
    /// the command waits: this app calls the sign-in done only once it is.
    #[test]
    fn an_oauth_start_beside_a_running_app_is_run_by_the_app() {
        let node = Node::new("oauth-app");
        let out = node.out.clone();
        let app = app(move || {
            Some(match out.state() {
                Some(_) => (200, json!({"status": "done", "name": "X_TOKEN"})),
                None => (200, json!({"status": "pending"})),
            })
        });

        node.start(app.port).expect("signs in");

        assert_eq!(
            node.out.json_lines(),
            [
                json!({
                    "status": "pending",
                    "authorize_url": AUTHORIZE_URL,
                    "callback_url": CALLBACK_URL,
                }),
                json!({"status": "done", "name": "X_TOKEN", "callback_url": CALLBACK_URL}),
            ]
        );
        assert_eq!(
            app.body_of("POST /api/oauth/start"),
            json!({
                "name": "X_TOKEN",
                "provider": "x",
                "project": null,
                "scope": ["a", "b"],
                "description": "why",
            })
        );
        assert_eq!(node.relay.routes(), ["POST /v1/callbacks"], "never pulled");
    }

    /// Only an app that pulls this node's redirects can take one. Any other gets no sign-in, as
    /// it would keep the token in a store of its own.
    #[test]
    fn an_oauth_start_with_no_app_on_its_relay_pulls_for_itself() {
        let nobody = app(|| None);
        LocalApp::at(nobody.port, NODE_TIMEOUT)
            .and_then(|app| app.request("/", None))
            .expect_err("this stops it");
        let older = Server::start(|_| Some((404, json!({"error": "not found"}))));
        let elsewhere =
            Server::start(|_| Some((200, json!({"callback_url": "https://relay.example/cb_2"}))));

        for (tag, app) in [
            ("nobody", nobody),
            ("older", older),
            ("elsewhere", elsewhere),
        ] {
            let node = Node::new(&format!("oauth-{tag}"));

            let err = node.start(app.port).expect_err("the user turned it down");

            assert_eq!(err, "access_denied", "{tag}");
            let lines = node.out.json_lines();
            assert_eq!(lines.len(), 2, "{tag}: {lines:?}");
            assert_eq!(lines[0]["status"], "pending", "{tag}");
            assert_eq!(lines[0]["callback_url"], CALLBACK_URL, "{tag}");
            assert_eq!(
                lines[1],
                json!({"status": "error", "message": "access_denied"}),
                "{tag}"
            );
            let routes = node.relay.routes();
            assert!(
                routes.contains(&"GET /v1/callback-pull".to_string()),
                "{tag}: {routes:?}"
            );
            assert!(
                !app.routes().contains(&"POST /api/oauth/start".to_string()),
                "{tag}"
            );
        }
    }

    /// Two commands that both pull would lose redirects to each other, and so would one that
    /// pulls and an app started since. The one that comes second says so instead of hanging.
    #[test]
    fn an_oauth_start_is_refused_while_another_one_pulls() {
        let node = Node::new("oauth-busy");
        let app = app(|| Some((200, json!({"status": "done", "name": "X_TOKEN"}))));
        let older = Server::start(|_| Some((404, json!({"error": "not found"}))));

        let pulling = lock_pull(node.store.config(), File::try_lock)
            .expect("nobody holds it")
            .expect("this store can lock files");
        for port in [older.port, app.port] {
            let err = node.start(port).expect_err("refused");
            assert!(
                err.contains("another `adi-mono secrets oauth start`"),
                "{err}"
            );
        }
        assert_eq!(app.routes(), ["POST /api/oauth/callback-url"]);
        assert_eq!(node.relay.routes(), ["POST /v1/callbacks"]);
        assert!(node.out.json_lines().is_empty());

        pulling.unlock().expect("the other one ends");
        node.start(app.port).expect("signs in");
    }

    /// The lock matters only once there is a second sign-in, so a store that cannot have the file
    /// is no reason to refuse the first.
    #[test]
    fn an_oauth_start_goes_ahead_in_a_store_that_cannot_lock() {
        let node = Node::new("oauth-no-lock");
        let relay_dir = node.store.config().module(adi_relay::keys::MODULE);
        std::fs::create_dir(relay_dir.raw_path(PULL_LOCK)).expect("take the place of the file");
        let older = Server::start(|_| Some((404, json!({"error": "not found"}))));

        let err = node.start(older.port).expect_err("ends as the relay says");

        assert_eq!(err, "pulled_unlocked");
    }

    /// An app that fails to answer once is still there and still has the sign-in.
    #[test]
    fn an_oauth_start_waits_on_when_the_app_fails_to_answer() {
        let node = Node::new("oauth-app-fails");
        let failed = AtomicBool::new(false);
        let app = app(move || {
            Some(if failed.swap(true, Ordering::SeqCst) {
                (200, json!({"status": "done", "name": "X_TOKEN"}))
            } else {
                (503, json!({"error": "too many requests at once"}))
            })
        });

        node.start(app.port).expect("signs in");
    }

    /// The app keeps a sign-in in memory, so once it has stopped or been restarted nothing will
    /// finish it. Waiting on until the deadline would only hide that.
    #[test]
    fn an_oauth_start_ends_when_the_app_loses_the_sign_in() {
        for (tag, status, expected) in [
            (
                "restarted",
                Some((200, json!({"status": "unknown"}))),
                "adi-app was restarted",
            ),
            ("stopped", None, "adi-app stopped"),
        ] {
            let node = Node::new(&format!("oauth-{tag}"));
            let app = app(move || status.clone());

            let err = node.start(app.port).expect_err("lost");

            assert!(err.starts_with(expected), "{err}");
            let lines = node.out.json_lines();
            assert_eq!(lines[1], json!({"status": "error", "message": err}));
        }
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
        run_policy(
            &store,
            PolicyArgs {
                json: true,
                ..PolicyArgs::default()
            },
        )
        .expect("read");
        assert!(!UserSecretsPolicy::load(store.config()).enabled);
    }

    /// The local admin path round-trips every field in one call, and a blank entry in
    /// `--overridable` is dropped the same way the HTTP route drops one.
    #[test]
    fn policy_local_edit_round_trips_every_field() {
        let store = scratch("edit-round-trip");
        run_policy(
            &store,
            PolicyArgs {
                enable: true,
                overridable: Some(vec![
                    "CLAUDE_CODE_OAUTH_TOKEN".to_string(),
                    "  ".to_string(),
                ]),
                missing: Some("fail".to_string()),
                max_lease: Some("72h".to_string()),
                json: true,
                ..PolicyArgs::default()
            },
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
        run_policy(
            &store,
            PolicyArgs {
                disable: true,
                json: true,
                ..PolicyArgs::default()
            },
        )
        .expect("disable");
        let policy = UserSecretsPolicy::load(store.config());
        assert!(!policy.enabled);
        assert_eq!(
            policy.missing,
            Missing::Fail,
            "untouched by a disable-only call"
        );
    }

    #[test]
    fn policy_edit_leaves_a_file_it_cannot_read_alone() {
        let store = scratch("edit-unreadable");
        run_policy(
            &store,
            PolicyArgs {
                enable: true,
                overridable: Some(vec!["ANTHROPIC_API_KEY".to_string()]),
                json: true,
                ..PolicyArgs::default()
            },
        )
        .expect("edit");
        let path = store.config().root().join("secrets/settings.toml");
        let mut typo = std::fs::read_to_string(&path).expect("the policy file");
        typo.push_str("max_lease = 72h\n");
        std::fs::write(&path, &typo).expect("write the typo");

        let err = run_policy(
            &store,
            PolicyArgs {
                disable: true,
                json: true,
                ..PolicyArgs::default()
            },
        )
        .expect_err("a file that does not parse");

        assert!(err.contains("settings.toml"), "{err}");
        assert_eq!(std::fs::read_to_string(&path).expect("still there"), typo);
    }

    #[test]
    fn policy_refuses_enable_and_disable_together() {
        let store = scratch("enable-disable-conflict");
        assert!(
            run_policy(
                &store,
                PolicyArgs {
                    enable: true,
                    disable: true,
                    ..PolicyArgs::default()
                },
            )
            .is_err()
        );
    }

    #[test]
    fn policy_user_without_node_is_refused_before_any_network_call() {
        let store = scratch("user-no-node");
        let err = run_policy(
            &store,
            PolicyArgs {
                scope: PolicyScope::User,
                ..PolicyArgs::default()
            },
        )
        .expect_err("refused");
        assert!(err.contains("--node"), "{err}");
    }
}
