//! The `auto_unlock` background renew worker (ADI-MONO-180 P2.4's
//! own gap, closed here by ADI-MONO-181): for every server connection in this device's own
//! `connections.toml` that has `auto_unlock` and a non-empty `share`, unlock on the first tick
//! and renew on an interval while the server is reachable — the device-side half of §9 steps 1-5,
//! run unattended.
//!
//! **A supervised loop inside `adi-app`, not a spawned process.** A run's background work dies
//! with it (every other worker in this crate — [`crate::prober`], [`crate::event_log`],
//! [`crate::live`] — is the same `tokio::spawn`/`std::thread::spawn` shape, for the same reason):
//! the device key this worker reads to unwrap a DEK, and the plaintext it briefly holds on the
//! way to resealing it for the server's session, must not outlive the process that read them in a
//! detached child nobody is watching.
//!
//! **The credential problem §9's own note names.** An unattended loop needs this device's
//! Basic-auth password for each server without a human retyping it every tick, which collides
//! with the fleet rule that "neither side stores it" — unless the operator has already handed
//! it to *this* `adi-app`, which is exactly what [`crate::viewer::HeldCredentials`] already holds,
//! at the user's own request, for dashboard transfer's outbound calls
//! (`adi-app/src/viewer.rs`'s `unlock`). Reusing that store here, rather than inventing a second
//! one, is the shape §9 suggested and this implements: a connection this device has never also
//! unlocked for dashboards (no password held) is skipped with a debug log, not an error — the
//! operator unlocks it once from the Fleet page and this worker picks it up on its next tick.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::time::Duration;

use adi_mesh::connections::{Connections, SecretsSettings};
use adi_secrets::Secrets;
use base64::Engine as _;
use tracing::debug;

use crate::node::{self, CONTROL_TIMEOUT};
use crate::viewer;

/// How often the worker wakes to unlock or renew every `auto_unlock` connection. Comfortably
/// inside `leases::CONNECTED_GRACE` (90s, `lease = 0`'s own grace) so a connection sharing under
/// `lease = 0` never lapses between two ticks even on the slowest one, and a human watching
/// `mesh share --auto-unlock` take effect does not wait long for it.
const TICK: Duration = Duration::from_secs(20);

/// Start the worker. Nothing returned: like every other background loop in this crate, it runs
/// until the process exits.
pub fn start(secrets: Secrets) {
    tokio::spawn(run(secrets));
}

async fn run(secrets: Secrets) {
    // This boot's own view of each server's current epoch, so an ordinary renew is one request
    // rather than the full unlock sequence — kept here, never on disk: a restart's whole point is
    // that it forgets this along with every lease it names (§9's "a server restart drops every
    // lease").
    let mut epochs: HashMap<String, String> = HashMap::new();
    loop {
        tick(&secrets, adi_mesh::gateway::configured_addr(), &mut epochs).await;
        tokio::time::sleep(TICK).await;
    }
}

async fn tick(secrets: &Secrets, gateway: SocketAddr, epochs: &mut HashMap<String, String>) {
    let Ok(connections) = Connections::load_from(secrets.config()) else {
        return;
    };
    for (petname, connection) in &connections.connections {
        if !connection.secrets.auto_unlock || connection.secrets.share.is_empty() {
            // Nothing (or nothing any more) to keep unlocked here — drop any epoch we were
            // tracking so a later `mesh share --auto-unlock` starts clean rather than renewing
            // against a stale one.
            epochs.remove(petname);
            continue;
        }
        if let Err(error) =
            ensure_unlocked(secrets, gateway, petname, &connection.secrets, epochs).await
        {
            debug!(node = %petname, %error, "lease worker: could not unlock or renew");
        }
    }
}

/// Renew `petname`'s lease if this worker already knows its current epoch and the server still
/// recognizes it; unlock from scratch otherwise — the first tick for a connection, or any tick
/// after the server answered "unknown epoch" (a restart) or "no live lease" (the lease ran out its
/// own grace, or `adi-mono mesh lock` revoked it). Either answer is final for the cached epoch, so
/// it is forgotten even if the unlock then fails. Any other failure (the node unreachable, most
/// often) is left for the next tick, with the cached epoch kept: there is nothing wrong with it,
/// only with reaching the node right now.
///
/// So a lock stops the runs on the lease, but keeps the server locked only until the next tick.
/// That is intended: `auto_unlock` is the user's standing wish, and a lock does not change it. To
/// keep a server locked, turn `auto_unlock` off first and lock second: turning it off only stops
/// the renewing, and leaves a lease that is already open to last its full length.
async fn ensure_unlocked(
    secrets: &Secrets,
    gateway: SocketAddr,
    petname: &str,
    settings: &SecretsSettings,
    epochs: &mut HashMap<String, String>,
) -> anyhow::Result<()> {
    let Some(auth) = viewer::authorization(secrets, petname) else {
        anyhow::bail!(
            "no password held for {petname} yet — unlock it once from the Fleet page \
             (the same credential dashboard transfer uses) so this worker can reach it unattended"
        );
    };
    if let Some(epoch) = epochs.get(petname).cloned() {
        let body = serde_json::to_vec(&serde_json::json!({ "epoch": epoch }))?;
        let renewed = node::post_at(
            gateway,
            petname,
            "/api/leases/renew",
            &auth,
            body,
            CONTROL_TIMEOUT,
        )
        .await;
        match renewed {
            Ok(_) => return Ok(()),
            // "no live lease" (lapsed or locked) or "unknown epoch" (a restart) — re-unlock below.
            Err(error) if matches!(error.node_status, Some(404 | 409)) => {
                epochs.remove(petname);
            }
            Err(error) => anyhow::bail!("{}", error.message),
        }
    }
    let epoch = unlock(secrets, gateway, petname, &auth, settings).await?;
    epochs.insert(petname.to_string(), epoch);
    Ok(())
}

/// This device's own half of the unlock sequence, the unattended twin of
/// `adi-mono mesh unlock` (`adi-cli/src/mesh.rs`) — the same sequence, `auth` supplied by
/// [`ensure_unlocked`] instead of a password prompt. Returns the epoch unlocked against, for
/// [`ensure_unlocked`]'s own renew cache.
async fn unlock(
    secrets: &Secrets,
    gateway: SocketAddr,
    petname: &str,
    auth: &str,
    settings: &SecretsSettings,
) -> anyhow::Result<String> {
    let info: serde_json::Value = serde_json::from_str(
        &node::get_at(
            gateway,
            petname,
            "/api/leases/session",
            auth,
            CONTROL_TIMEOUT,
        )
        .await
        .map_err(|e| anyhow::anyhow!("{}", e.message))?,
    )?;
    let user = info["user"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("{petname}: no user scope to unlock"))?;
    let epoch = info["epoch"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("{petname}: malformed session answer"))?
        .to_string();
    let session_public = decode_b64_32(info["public_key"].as_str().unwrap_or_default())
        .ok_or_else(|| anyhow::anyhow!("{petname}: malformed session public key"))?;

    let mine: serde_json::Value = serde_json::from_str(
        &node::get_at(gateway, petname, "/api/secrets/mine", auth, CONTROL_TIMEOUT)
            .await
            .map_err(|e| anyhow::anyhow!("{}", e.message))?,
    )?;
    let wrap_key = adi_mesh::devicekey::load_or_create_in(secrets.config())?;
    let device = adi_mesh::identity::load_or_create_in(secrets.config())?
        .public()
        .to_string();

    let mut sealed = Vec::new();
    for entry in mine["names"].as_array().cloned().unwrap_or_default() {
        let Some(name) = entry["name"].as_str() else {
            continue;
        };
        if !settings.share.iter().any(|n| n == name) {
            continue;
        }
        let Some(wrap) = entry["wraps"].as_array().and_then(|w| w.first()) else {
            continue; // nothing wrapped under this name yet.
        };
        let Ok(dek) = adi_secrets::wrap::unwrap_dek(
            &wrap_key,
            petname,
            name,
            wrap["nonce"].as_str().unwrap_or_default(),
            wrap["wrapped"].as_str().unwrap_or_default(),
        ) else {
            continue; // wrapped by a different device, or corrupt — skip rather than abort.
        };
        let Ok(plaintext) = adi_secrets::wrap::open_value(
            &dek,
            petname,
            name,
            entry["nonce"].as_str().unwrap_or_default(),
            entry["ciphertext"].as_str().unwrap_or_default(),
        ) else {
            continue;
        };
        let aad = format!("user:{user}/{name}|{epoch}|{device}");
        let Ok(seal) = adi_mesh::lease_seal::seal(&session_public, &aad, &plaintext) else {
            continue;
        };
        sealed.push(serde_json::json!({
            "name": name,
            "device_public": encode_b64(&seal.device_public),
            "nonce": seal.nonce,
            "ciphertext": seal.ciphertext,
        }));
    }
    anyhow::ensure!(
        !sealed.is_empty(),
        "{petname}: none of the shared names have a value stored there yet"
    );

    let body = serde_json::to_vec(&serde_json::json!({
        "epoch": epoch,
        "lease": settings.lease.to_string(),
        "sealed": sealed,
    }))?;
    node::post_at(
        gateway,
        petname,
        "/api/leases/unlock",
        auth,
        body,
        CONTROL_TIMEOUT,
    )
    .await
    .map_err(|e| anyhow::anyhow!("{}", e.message))?;
    Ok(epoch)
}

fn decode_b64_32(text: &str) -> Option<[u8; 32]> {
    base64::engine::general_purpose::STANDARD
        .decode(text)
        .ok()
        .and_then(|b| b.try_into().ok())
}

fn encode_b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use adi_events::Events;
    use adi_mesh::lease_seal::SessionKey;
    use adi_secrets::UserSecretsPolicy;
    use adi_webapp_api::handlers;

    use super::*;
    use crate::leases::{self, LeaseTable};
    use crate::node::fake;

    fn scratch(tag: &str) -> adi_config::Config {
        let root = std::env::temp_dir().join(format!(
            "adi-app-lease-worker-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        adi_config::Config::with_root(root)
    }

    /// A connection with nothing to share, or `auto_unlock` off, is skipped before this worker
    /// ever asks for a credential — and an epoch left over from a previous tick is forgotten, so
    /// turning `auto_unlock` back on starts clean.
    #[tokio::test]
    async fn tick_skips_connections_with_nothing_to_share_and_forgets_their_cached_epoch() {
        let config = scratch("skip");
        let secrets = Secrets::with_config(config.clone());
        let mut connections = Connections::load_from(&config).expect("load");
        connections.edit_secrets("off", |s| {
            s.auto_unlock = false;
            s.share = vec!["K".to_string()];
        });
        connections.edit_secrets("empty", |s| {
            s.auto_unlock = true;
        });
        connections.save_to(&config).expect("save");

        let mut epochs = HashMap::from([("off".to_string(), "stale".to_string())]);
        tick(&secrets, no_gateway(), &mut epochs).await;
        assert!(epochs.is_empty(), "nothing eligible leaves nothing cached");
    }

    /// No password held for a connection (this device has never unlocked a dashboard on it
    /// either) is a quiet skip, not a panic or a hang — proven directly against
    /// [`ensure_unlocked`], since a real tick would also need a reachable gateway.
    #[tokio::test]
    async fn ensure_unlocked_without_a_held_credential_fails_without_touching_the_network() {
        let config = scratch("no-credential");
        let secrets = Secrets::with_config(config);
        let settings = SecretsSettings {
            share: vec!["K".to_string()],
            ..SecretsSettings::default()
        };
        let mut epochs = HashMap::new();
        let err = ensure_unlocked(
            &secrets,
            no_gateway(),
            "adi-mono-181-lease-worker-test-unpaired",
            &settings,
            &mut epochs,
        )
        .await
        .expect_err("no credential, no network call");
        assert!(err.to_string().contains("no password held"), "{err}");
    }

    /// For the tests that must not dial anything.
    fn no_gateway() -> SocketAddr {
        SocketAddr::from(([127, 0, 0, 1], 0))
    }

    /// This device's name for the server, and the server's id for the device's user.
    const SERVER: &str = "studio";
    const USER: &str = "u-ivy";

    /// A device that shares `K` with the server it calls `studio`, and unlocks it unattended.
    fn device(store: &fake::Store) -> Secrets {
        let secrets = Secrets::with_config(store.0.clone());
        viewer::pair_unlocked(&secrets, SERVER);
        let mut connections = Connections::default();
        connections.edit_secrets(SERVER, |s| {
            s.auto_unlock = true;
            s.share = vec!["K".to_string()];
        });
        connections.save_to(secrets.config()).expect("save");
        secrets
    }

    /// What a server forgets when it restarts.
    struct Boot {
        session: SessionKey,
        leases: LeaseTable,
    }

    impl Boot {
        fn new() -> Self {
            Self {
                session: SessionKey::generate(),
                leases: LeaseTable::default(),
            }
        }
    }

    /// The server behind its own lease and secret routes, answering for the one user.
    struct Server {
        secrets: Secrets,
        boot: Arc<Mutex<Boot>>,
        node: fake::Node,
    }

    impl Server {
        async fn start(store: &fake::Store, device: &Secrets) -> Self {
            let secrets = Secrets::with_config(store.0.clone());
            take_user_secrets(&secrets, true);
            store_k(&secrets, device);

            let boot = Arc::new(Mutex::new(Boot::new()));
            let (this_boot, stored) = (Arc::clone(&boot), secrets.clone());
            let events = Events::with_config(store.0.clone());
            let device_key = adi_mesh::identity::load_or_create_in(device.config())
                .expect("identity")
                .public()
                .to_string();
            let node = fake::Node::start(move |req| {
                let Boot { session, leases } = &*this_boot.lock().expect("boot");
                match (req.method.as_str(), req.path.as_str()) {
                    ("GET", "/api/leases/session") => leases::session(session, Some(USER)),
                    ("GET", "/api/secrets/mine") => handlers::secrets_mine(&stored, Some(USER)),
                    ("POST", "/api/leases/unlock") => leases::unlock(
                        leases,
                        session,
                        stored.config(),
                        &events,
                        Some(USER),
                        Some("laptop"),
                        Some(&device_key),
                        &req.body,
                    ),
                    ("POST", "/api/leases/renew") => {
                        leases::renew(leases, session, Some(USER), &req.body)
                    }
                    _ => handlers::error(404, "no such API endpoint"),
                }
            })
            .await;
            Self {
                secrets,
                boot,
                node,
            }
        }

        /// What a run on the server is given for `K` right now.
        fn leased_k(&self) -> Option<String> {
            let boot = self.boot.lock().expect("boot");
            adi_agents::LeaseValues::value(&boot.leases, USER, "K")
        }

        /// What the server does when the user runs `mesh lock`.
        fn lock(&self) {
            let config = self.secrets.config();
            let revoked = leases::revoke(
                &self.boot.lock().expect("boot").leases,
                &adi_agents::Agents::with_config(config.clone()),
                &Events::with_config(config.clone()),
                Some(USER),
            );
            assert_eq!(revoked.status, 200, "{}", revoked.body);
        }
    }

    fn take_user_secrets(server: &Secrets, enabled: bool) {
        UserSecretsPolicy {
            enabled,
            overridable: vec!["K".to_string()],
            ..UserSecretsPolicy::default()
        }
        .save(server.config())
        .expect("policy");
    }

    /// Store the user's `K` on the server as the device does: sealed under the device's own key.
    fn store_k(server: &Secrets, device: &Secrets) {
        let wrap_key = adi_mesh::devicekey::load_or_create_in(device.config()).expect("device key");
        let dek = adi_secrets::wrap::generate_dek();
        let (nonce, ciphertext) =
            adi_secrets::wrap::seal_value(&dek, SERVER, "K", b"sk-ivy").expect("seal");
        let (wrap_nonce, wrapped) =
            adi_secrets::wrap::wrap_dek(&wrap_key, SERVER, "K", &dek).expect("wrap");
        let body = serde_json::json!({
            "name": "K",
            "nonce": nonce,
            "ciphertext": ciphertext,
            "wraps": [{
                "kind": adi_mesh::devicekey::KIND,
                "nonce": wrap_nonce,
                "wrapped": wrapped,
            }],
        });
        let stored = handlers::set_my_secret(server, body.to_string().as_bytes(), Some(USER));
        assert_eq!(stored.status, 200, "{}", stored.body);
    }

    #[tokio::test]
    async fn a_server_that_restarted_is_unlocked_again_on_the_next_tick() {
        let stores = [
            fake::Store::new("lease-restart-device"),
            fake::Store::new("lease-restart-server"),
        ];
        let device = device(&stores[0]);
        let server = Server::start(&stores[1], &device).await;
        let mut epochs = HashMap::new();
        tick(&device, server.node.gateway, &mut epochs).await;
        assert_eq!(
            server.node.served(),
            [
                "GET /api/leases/session 200",
                "GET /api/secrets/mine 200",
                "POST /api/leases/unlock 200",
            ]
        );
        assert_eq!(server.leased_k().as_deref(), Some("sk-ivy"));

        *server.boot.lock().expect("boot") = Boot::new();
        assert_eq!(server.leased_k(), None, "a restart drops every lease");
        tick(&device, server.node.gateway, &mut epochs).await;
        assert_eq!(
            server.node.served(),
            [
                "POST /api/leases/renew 409",
                "GET /api/leases/session 200",
                "GET /api/secrets/mine 200",
                "POST /api/leases/unlock 200",
            ]
        );
        assert_eq!(server.leased_k().as_deref(), Some("sk-ivy"));

        tick(&device, server.node.gateway, &mut epochs).await;
        assert_eq!(
            server.node.served(),
            ["POST /api/leases/renew 200"],
            "the epoch of the new boot is the one renewed from here on"
        );
    }

    #[tokio::test]
    async fn a_lease_that_lapsed_is_opened_again_on_the_next_tick() {
        let stores = [
            fake::Store::new("lease-lapse-device"),
            fake::Store::new("lease-lapse-server"),
        ];
        let device = device(&stores[0]);
        let server = Server::start(&stores[1], &device).await;
        let mut epochs = HashMap::new();
        tick(&device, server.node.gateway, &mut epochs).await;
        server.node.served();

        server.boot.lock().expect("boot").leases = LeaseTable::default();
        tick(&device, server.node.gateway, &mut epochs).await;
        assert_eq!(
            server.node.served(),
            [
                "POST /api/leases/renew 404",
                "GET /api/leases/session 200",
                "GET /api/secrets/mine 200",
                "POST /api/leases/unlock 200",
            ]
        );
        assert_eq!(server.leased_k().as_deref(), Some("sk-ivy"));

        tick(&device, server.node.gateway, &mut epochs).await;
        assert_eq!(server.node.served(), ["POST /api/leases/renew 200"]);
    }

    #[tokio::test]
    async fn a_lock_lasts_only_with_auto_unlock_off() {
        let stores = [
            fake::Store::new("lease-lock-device"),
            fake::Store::new("lease-lock-server"),
        ];
        let device = device(&stores[0]);
        let server = Server::start(&stores[1], &device).await;
        let mut epochs = HashMap::new();
        tick(&device, server.node.gateway, &mut epochs).await;

        server.lock();
        assert_eq!(server.leased_k(), None);
        tick(&device, server.node.gateway, &mut epochs).await;
        assert_eq!(
            server.leased_k().as_deref(),
            Some("sk-ivy"),
            "a lock leaves auto_unlock on, so the next tick opens the server again"
        );

        let mut connections = Connections::load_from(device.config()).expect("load");
        connections.edit_secrets(SERVER, |s| s.auto_unlock = false);
        connections.save_to(device.config()).expect("save");
        tick(&device, server.node.gateway, &mut epochs).await;
        assert_eq!(
            server.leased_k().as_deref(),
            Some("sk-ivy"),
            "turning auto_unlock off does not close the lease it opened"
        );

        server.lock();
        tick(&device, server.node.gateway, &mut epochs).await;
        assert_eq!(server.leased_k(), None);
    }

    #[tokio::test]
    async fn an_epoch_the_server_refused_is_not_renewed_again() {
        let stores = [
            fake::Store::new("lease-refused-device"),
            fake::Store::new("lease-refused-server"),
        ];
        let device = device(&stores[0]);
        let server = Server::start(&stores[1], &device).await;
        let mut epochs = HashMap::new();
        tick(&device, server.node.gateway, &mut epochs).await;
        server.node.served();

        *server.boot.lock().expect("boot") = Boot::new();
        take_user_secrets(&server.secrets, false);
        tick(&device, server.node.gateway, &mut epochs).await;
        assert_eq!(
            server.node.served(),
            [
                "POST /api/leases/renew 409",
                "GET /api/leases/session 200",
                "GET /api/secrets/mine 200",
                "POST /api/leases/unlock 400",
            ]
        );
        tick(&device, server.node.gateway, &mut epochs).await;
        assert_eq!(
            server.node.served(),
            [
                "GET /api/leases/session 200",
                "GET /api/secrets/mine 200",
                "POST /api/leases/unlock 400",
            ],
            "the refused epoch is gone, whether or not the unlock after it worked"
        );

        take_user_secrets(&server.secrets, true);
        tick(&device, server.node.gateway, &mut epochs).await;
        assert_eq!(server.leased_k().as_deref(), Some("sk-ivy"));
    }

    /// The router's 404 has the status of a lapsed lease and says nothing about one.
    #[tokio::test]
    async fn a_server_with_no_lease_routes_is_not_asked_to_unlock() {
        let store = fake::Store::new("lease-no-route-device");
        let device = device(&store);
        let node = fake::Node::start(|_| handlers::error(404, "no such API endpoint")).await;
        let mut epochs = HashMap::from([(SERVER.to_string(), "e-1".to_string())]);

        tick(&device, node.gateway, &mut epochs).await;
        tick(&device, node.gateway, &mut epochs).await;
        assert_eq!(
            node.served(),
            ["POST /api/leases/renew 404", "POST /api/leases/renew 404"]
        );
        assert_eq!(epochs[SERVER], "e-1");
    }
}
