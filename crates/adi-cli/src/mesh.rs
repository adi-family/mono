//! The `mesh` command group: enrol this machine into a fleet, or enrol machines into ours.
//!
//! Two commands do the work and they run on opposite machines. On the **viewer** — the one you
//! sit at — `mesh invite` mints a one-time token. On the **node** — a box reached over ssh, a
//! console, or a cloud-init script — `mesh join <token>` dials the viewer and completes the
//! pairing. The node listens for nothing at any point, which is the property §6 is built around
//! and the reason pairing cannot be the one moment a port has to be open.
//!
//! Everything else here edits the local [fleet registry](adi_mesh::fleet): what this machine
//! calls each node, what each may reach, and what this machine calls itself.
//!
//! ## Why the CLI carries iroh
//!
//! This group is the reason `adi-mono` now depends on `adi-mesh`, and through it on iroh — a
//! meaningful addition to a binary that was previously a thin argv adapter over `adi-core`. It is
//! deliberate: a node is brought up over ssh or cloud-init, where there is no control panel, no
//! browser, and frequently no second binary. Pairing has to be reachable from a shell on the box
//! itself, or the pull-only bootstrap is only pull-only in the diagram.

use std::time::Duration;

use adi_core::dns::{Dns, MeshNodeChange};
use adi_mesh::config::MeshConfig;
use adi_mesh::fleet::{FleetRegistry, Grant, NodeRecord};
use adi_mesh::join::{self, Joined};
use adi_mesh::node::{self, NodeConfig};
use clap::Subcommand;

use crate::format::print_json;
use crate::secrets;

/// Make the front door's TLS node list agree with the registry.
///
/// The viewer's half of a pairing happens inside the mesh daemon, which cannot reach `adi-core`
/// without inverting the crate layering — so a node paired *to* this machine never records itself
/// here, and its `https://` name stays uncovered. Rather than thread a callback out of the
/// daemon, the list converges the next time anyone asks to see the fleet: `add_mesh_node` is
/// idempotent, so this is a no-op on every run but the first after a pairing.
///
/// Deliberately silent. It is a repair, not an action the operator asked for, and a line of
/// output on every `mesh fleet` would train them to ignore the one that matters.
fn reconcile_front_door(registry: &FleetRegistry) {
    for petname in registry.petnames() {
        let _ = Dns.add_mesh_node(petname);
    }
}

/// Record (or drop) a petname in the front door's TLS node list.
///
/// Certificate bookkeeping, and deliberately **advisory**: the list feeds only the leaf's SAN
/// set, while routing `*.n.adi` is one gateway rule that never consults it. So a node that could
/// not be recorded is still reachable over `http://` immediately — only `https://` waits for the
/// next front-door start. That is why this returns nothing and only speaks up on a real failure:
/// turning a certificate detail into a failed pairing would be a far worse outcome than a
/// browser warning the operator can fix by re-running the command.
///
/// It must never run *ahead* of the registry save — this is bookkeeping about a pairing that has
/// already happened.
fn record_front_door(petname: &str, present: bool) {
    let change = if present {
        Dns.add_mesh_node(petname)
    } else {
        Dns.remove_mesh_node(petname)
    };
    if change == MeshNodeChange::Failed {
        let verb = if present { "record" } else { "drop" };
        eprintln!(
            "note: could not {verb} {petname} in the front door's certificate list. \
             http://<service>.{petname}.n.adi works now; https:// will warn until the front door \
             is refreshed."
        );
    }
}

#[derive(Debug, Subcommand)]
pub(crate) enum MeshCommand {
    /// Mint a one-time invite for a node to join this fleet (run this on the viewer).
    Invite {
        /// Minutes the invite stays valid. One machine may spend it, once, within this window.
        #[arg(long, default_value_t = join::DEFAULT_TTL.as_secs() / 60)]
        ttl: u64,
        /// Draw the token as a QR code even when the output is not a terminal.
        #[arg(long)]
        qr: bool,
        /// Never draw the QR code, however the output is going.
        #[arg(long, conflicts_with = "qr")]
        no_qr: bool,
        #[arg(long)]
        json: bool,
        /// Pin the node to this petname instead of the one it offers at the handshake
        /// (ADI-MONO-171 G1). A name already taken by a *different* key refuses the join rather
        /// than falling back to a suggestion.
        #[arg(long)]
        petname: Option<String>,
        /// The username the minted credential authenticates as, instead of the default `adi`.
        #[arg(long)]
        user: Option<String>,
        /// What the node may reach here, instead of the default `http:app`. Repeatable.
        #[arg(long = "grant")]
        grants: Vec<String>,
        /// A `key=value` label filed on the node's record once it pairs. Repeatable.
        #[arg(long = "label")]
        labels: Vec<String>,
        /// `admin` or `member` (the peer role), instead of the default `admin`.
        /// Only takes effect on a fresh pairing — never on a re-pair.
        #[arg(long)]
        role: Option<String>,
        /// Optional ACL preset (`admin`, `operator`, `developer`, `member`, `viewer`, `minimal`).
        #[arg(long)]
        preset: Option<String>,
        /// Explicit ACL allow rule (repeatable).
        #[arg(long = "allow")]
        allow: Vec<String>,
        /// Explicit ACL deny rule (repeatable).
        #[arg(long = "deny")]
        deny: Vec<String>,
    },
    /// Join a fleet with an invite token (run this on the node). Dials out; opens nothing.
    Join {
        /// The `adi-invite:…` token printed by `mesh invite` on the viewer.
        token: String,
        #[arg(long)]
        json: bool,
        /// Don't grant the viewer anything back on this machine (ADI-MONO-171 G4): pairing is
        /// otherwise mutual, so by default this machine hands the viewer exactly what it
        /// granted us — `http:app`, ordinarily. A one-way join files the viewer, but with no
        /// grants at all, so it may reach nothing here even though this machine can now reach
        /// it.
        #[arg(long)]
        no_grant_back: bool,
    },
    /// Turn the mesh on for this machine — the opt-in a fresh install needs before it dials
    /// anywhere or answers anything (`mesh.toml`'s `enabled`).
    Enable {
        #[arg(long)]
        json: bool,
    },
    /// Turn the mesh off for this machine.
    Disable {
        #[arg(long)]
        json: bool,
    },
    /// Whether the mesh is enabled here, and whether a daemon is currently running.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// List the paired nodes: petname, key, grants, whether a password is set.
    Fleet {
        #[arg(long)]
        json: bool,
    },
    /// List the paired nodes (alias for `fleet`).
    List {
        #[arg(long)]
        json: bool,
    },
    /// Rename a node locally — the far side is not involved.
    Rename {
        /// Its current petname.
        from: String,
        /// The petname to give it here.
        to: String,
    },
    /// Forget a node: it can no longer be reached, and it can no longer reach this machine.
    Unpair {
        /// The node's petname.
        petname: String,
    },
    /// Let a node reach one more thing here (`http:nosh`, `http:app.nosh`, `http:*`).
    ///
    /// `http:` is the only family anything enforces. A `tcp:<ip>:<port>` or `ctl:<scope>` grant
    /// still parses, so an existing `fleet.toml` loads, but it opens nothing — see
    /// `adi_mesh::fleet::Grant`.
    Grant {
        /// The node's petname.
        petname: String,
        /// The grant to add.
        grant: String,
    },
    /// Take a grant back.
    Revoke {
        /// The node's petname.
        petname: String,
        /// The grant to remove.
        grant: String,
    },
    /// Adopt the nickname a node has started calling itself, moving its petname to match.
    AcceptName {
        /// The node's current petname.
        petname: String,
    },
    /// Set the password a paired peer must present to reach this machine's services, and print it
    /// once.
    ///
    /// Pairing prints the password once and stores only a verifier, which is the right default and
    /// a dead end when the password is lost: the only way back used to be re-pairing. This sets a
    /// new one without disturbing the pairing, the grants, or the petname.
    Passwd {
        /// The peer whose password to replace.
        petname: String,
        /// Use this password instead of a generated one. Omit for a strong random one.
        #[arg(long)]
        password: Option<String>,
        /// The username to require. Defaults to the one already stored, else `adi`.
        #[arg(long)]
        username: Option<String>,
    },
    /// Show — or set — the name this machine offers when it is the one being paired.
    Name {
        /// The new nickname (one lowercase DNS label). Omit to just show the current one.
        nickname: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Edit this device's own BYO-credentials settings for one server connection
    /// (ADI-MONO-180 P2.5) — writes `connections.toml` only;
    /// nothing is sent until the next `mesh unlock`.
    Share {
        /// The paired server this applies to.
        server: String,
        /// Which of this device's own values this server may lease, replacing the list. Omit to
        /// leave it as it was.
        #[arg(value_delimiter = ',')]
        names: Vec<String>,
        /// `0` (only while connected), `"<n>h"`, or `"forever"`. Omit to leave it as it was.
        #[arg(long)]
        lease: Option<String>,
        #[arg(long)]
        auto_unlock: bool,
        #[arg(long, conflicts_with = "auto_unlock")]
        no_auto_unlock: bool,
        #[arg(long)]
        json: bool,
    },
    /// Unlock this device's shared values on `server` now:
    /// unwraps each shared value with this device's own key, reseals it to the server's session,
    /// and uploads it.
    Unlock {
        server: String,
        #[arg(long)]
        json: bool,
    },
    /// Revoke this device's lease on `server` now: drops the
    /// lease there and voids its capability. Leaves `connections.toml` alone, so the next connect
    /// re-unlocks under `auto_unlock`.
    Lock {
        server: String,
        #[arg(long)]
        json: bool,
    },
    /// Manage confirmed sibling accounts on this machine (2-machine confirmation).
    Siblings {
        #[command(subcommand)]
        command: Option<SiblingsCommand>,
        #[arg(long)]
        json: bool,
    },
    /// Help written for a language model rather than for a person. Bare `llm` prints it too.
    Llm(crate::llm_help::LlmHelp),
}

#[derive(Debug, Subcommand)]
pub(crate) enum SiblingsCommand {
    /// List confirmed sibling groups and pending confirmation requests.
    List {
        #[arg(long)]
        json: bool,
    },
    /// Request a sibling link from `local` to `<target>` (confirms immediately if `<target>` already requested `local`).
    Request {
        target: String,
        #[arg(long)]
        json: bool,
    },
    /// Confirm an incoming sibling link request sent by `<from>` to `local`.
    Confirm {
        from: String,
        #[arg(long)]
        json: bool,
    },
    /// Cancel an outgoing request or decline an incoming request with `<other>`.
    Cancel {
        other: String,
        #[arg(long)]
        json: bool,
    },
    /// Remove `local` (or `<member>`) from its confirmed sibling group.
    Unlink {
        member: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
pub(crate) enum AclCommand {
    /// Print the canonical catalog of ACL domains, permissions, and built-in presets.
    Catalog {
        #[arg(long)]
        json: bool,
    },
    /// Show a paired peer's role, preset, explicit allow/deny rules, and effective permissions.
    Show {
        petname: String,
        #[arg(long)]
        json: bool,
    },
    /// Change a paired peer's base role (`admin` or `member`).
    SetRole {
        petname: String,
        role: String,
        #[arg(long)]
        json: bool,
    },
    /// Set or clear a paired peer's ACL preset (`admin`, `operator`, `developer`, `member`, `viewer`, `minimal`, or `default`).
    SetPreset {
        petname: String,
        preset: String,
        #[arg(long)]
        json: bool,
    },
    /// Add one or more explicit allow rules to a paired peer (e.g. `update:run`, `apps:launch@nosh`).
    Allow {
        petname: String,
        #[arg(required = true)]
        rules: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Add one or more explicit deny rules to a paired peer (deny overrides allow and admin).
    Deny {
        petname: String,
        #[arg(required = true)]
        rules: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Remove one or more rules from a paired peer's allow and deny lists.
    Remove {
        petname: String,
        #[arg(required = true)]
        rules: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Clear a paired peer's custom preset and allow/deny overrides back to its role defaults.
    Clear {
        petname: String,
        #[arg(long)]
        json: bool,
    },
    /// Evaluate whether a paired peer is allowed a permission (optionally for a specific resource).
    Check {
        petname: String,
        permission: String,
        resource: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Help written for a language model rather than for a person. Bare `llm` prints it too.
    Llm(crate::llm_help::LlmHelp),
}

/// Dispatch a `mesh` subcommand over the mesh store.
///
/// The only command group that does not go through the `adi-core` facade: its state is the mesh
/// module's own (`fleet.toml`, `node.toml`, `invites.toml`), and routing it through `Adi` would
/// mean re-exporting the registry through a crate that has no other reason to know about peers.
///
/// # Errors
/// Any store, token, or handshake failure, as a message the caller prints.
pub(crate) fn run_mesh(command: MeshCommand) -> Result<(), String> {
    match command {
        MeshCommand::Llm(_) => unreachable!("`llm` is answered in main"),
        MeshCommand::Invite {
            ttl,
            qr,
            no_qr,
            json,
            petname,
            user,
            grants,
            labels,
            role,
            preset,
            allow,
            deny,
        } => invite(
            ttl, qr, no_qr, json, petname, user, grants, labels, role, preset, allow, deny,
        ),
        MeshCommand::Join {
            token,
            json,
            no_grant_back,
        } => join_fleet(&token, json, !no_grant_back),
        MeshCommand::Enable { json } => enable_or_disable(true, json),
        MeshCommand::Disable { json } => enable_or_disable(false, json),
        MeshCommand::Status { json } => status(json),
        MeshCommand::Fleet { json } | MeshCommand::List { json } => list(json),
        MeshCommand::Rename { from, to } => rename(&from, &to),
        MeshCommand::Unpair { petname } => unpair(&petname),
        MeshCommand::Grant { petname, grant } => add_grant(&petname, &grant),
        MeshCommand::Revoke { petname, grant } => remove_grant(&petname, &grant),
        MeshCommand::AcceptName { petname } => accept_name(&petname),
        MeshCommand::Passwd {
            petname,
            password,
            username,
        } => set_passwd(&petname, password.as_deref(), username.as_deref()),
        MeshCommand::Name { nickname, json } => name(nickname.as_deref(), json),
        MeshCommand::Share {
            server,
            names,
            lease,
            auto_unlock,
            no_auto_unlock,
            json,
        } => share(&server, names, lease, auto_unlock, no_auto_unlock, json),
        MeshCommand::Unlock { server, json } => unlock(&server, json),
        MeshCommand::Lock { server, json } => lock(&server, json),
        MeshCommand::Siblings { command, json } => siblings_cmd(command, json),
    }
}

fn siblings_cmd(command: Option<SiblingsCommand>, top_json: bool) -> Result<(), String> {
    use adi_mesh::fleet::{LOCAL_SIBLING_ID, SiblingLinkOutcome};
    let mut registry = FleetRegistry::load().map_err(|e| e.to_string())?;
    match command {
        None | Some(SiblingsCommand::List { .. }) => {
            let as_json = top_json || matches!(command, Some(SiblingsCommand::List { json: true }));
            print_siblings_state(&registry, as_json);
            Ok(())
        }
        Some(SiblingsCommand::Request { target, json }) => {
            let outcome = registry
                .request_sibling(LOCAL_SIBLING_ID, &target)
                .map_err(|e| e.to_string())?;
            registry.save().map_err(|e| e.to_string())?;
            if json || top_json {
                print_siblings_state(&registry, true);
            } else {
                match outcome {
                    SiblingLinkOutcome::Confirmed => {
                        println!("Confirmed sibling link between local and {target}.");
                    }
                    SiblingLinkOutcome::Pending => {
                        println!(
                            "Requested sibling link with {target}. Confirm from {target} to activate."
                        );
                    }
                }
            }
            Ok(())
        }
        Some(SiblingsCommand::Confirm { from, json }) => {
            registry
                .confirm_sibling(LOCAL_SIBLING_ID, &from)
                .map_err(|e| e.to_string())?;
            registry.save().map_err(|e| e.to_string())?;
            if json || top_json {
                print_siblings_state(&registry, true);
            } else {
                println!("Confirmed sibling link between local and {from}.");
            }
            Ok(())
        }
        Some(SiblingsCommand::Cancel { other, json }) => {
            let removed = registry.cancel_sibling_request(LOCAL_SIBLING_ID, &other);
            if removed {
                registry.save().map_err(|e| e.to_string())?;
            }
            if json || top_json {
                print_siblings_state(&registry, true);
            } else if removed {
                println!("Cancelled pending sibling request with {other}.");
            } else {
                println!("No pending sibling request with {other}.");
            }
            Ok(())
        }
        Some(SiblingsCommand::Unlink { member, json }) => {
            let target = member.as_deref().unwrap_or(LOCAL_SIBLING_ID);
            let removed = registry.unlink_sibling(target);
            if removed {
                registry.save().map_err(|e| e.to_string())?;
            }
            if json || top_json {
                print_siblings_state(&registry, true);
            } else if removed {
                println!("Unlinked {target} from its sibling group.");
            } else {
                println!("{target} is not in a sibling group.");
            }
            Ok(())
        }
    }
}

fn print_siblings_state(registry: &FleetRegistry, as_json: bool) {
    let groups = registry.normalized_siblings();
    if as_json {
        print_json(&serde_json::json!({
            "siblings": groups,
            "sibling_requests": registry.sibling_requests,
        }));
        return;
    }
    if groups.is_empty() {
        println!("No confirmed sibling groups.");
    } else {
        println!("Confirmed sibling groups:");
        for group in &groups {
            println!("  - {}", group.join(" <-> "));
        }
    }
    if !registry.sibling_requests.is_empty() {
        println!("Pending confirmation requests:");
        for req in &registry.sibling_requests {
            println!(
                "  - {} -> {} (awaiting confirmation from {})",
                req.from, req.to, req.to
            );
        }
    }
}

// -- pairing ---------------------------------------------------------------------------------

/// Mint an invite and print it with the one instruction the operator needs next.
///
/// The QR code is on by default at a terminal and off everywhere else, because the flow it exists
/// for is *point your phone at your laptop* and a flag to be remembered would put back the friction
/// it removes. Off when the output is redirected is what keeps every script that greps this command
/// working byte for byte — `harness/e2e.sh` in the mesh client is one of them — and `--json` never
/// carries a QR at all. `--qr` forces one anyway, which is how you get one into a file; `--no-qr`
/// suppresses it at a terminal, for a window too short to hold it.
///
/// The token is always printed as text as well. A code the camera cannot read is a dead end unless
/// there is something to copy, and some terminals render half-blocks with seams.
#[allow(clippy::too_many_arguments)]
fn invite(
    ttl_minutes: u64,
    qr: bool,
    no_qr: bool,
    json: bool,
    petname: Option<String>,
    user: Option<String>,
    grants: Vec<String>,
    labels: Vec<String>,
    role: Option<String>,
    preset: Option<String>,
    allow: Vec<String>,
    deny: Vec<String>,
) -> Result<(), String> {
    use std::io::IsTerminal as _;

    let spec = invite_spec(petname, user, grants, labels, role, preset, allow, deny)?;
    let token = join::mint_invite_with(Duration::from_secs(ttl_minutes.saturating_mul(60)), spec)
        .map_err(|e| e.to_string())?;
    // Read the expiry back out of the token we just minted rather than recomputing it, so what is
    // reported is what the node will actually be checked against.
    let expires = join::decode_invite(&token, now_unix())
        .map(|invite| invite.expires)
        .map_err(|e| e.to_string())?;

    if json {
        print_json(&serde_json::json!({
            "token": token,
            "expires": expires,
            "ttl_minutes": ttl_minutes,
        }));
        return Ok(());
    }
    println!("{token}");
    println!();
    if qr || (!no_qr && std::io::stdout().is_terminal()) {
        // A failure here is a QR that could not be drawn, not an invite that was not minted — the
        // token above is already good. Say so on stderr and carry on to the instructions.
        match crate::qr::terminal(&token) {
            Ok(code) => {
                println!(
                    "Point the client's Scan button at this — a phone's own camera app will only \
                     offer to copy it:"
                );
                print!("{}", code.text);
                // The size, because an invite draws at 85 columns and a terminal window still
                // opens at 80: the code then wraps into something no camera will read, and the
                // only clue in the picture is that it looks wrong. Naming the number is what turns
                // that into "widen the window".
                println!(
                    "({} columns by {} rows — resize this window if the code came out broken up)",
                    code.columns, code.rows
                );
                println!();
            }
            Err(e) => eprintln!("note: {e}"),
        }
    }
    println!("Run this on the node — it dials out, so nothing has to be open there:");
    println!("  adi-mono mesh join {token}");
    println!(
        "Good for one machine, once, for the next {ttl_minutes} minute(s) (expires at {expires} unix)."
    );
    Ok(())
}

/// Build the [`join::InviteSpec`] `mesh invite`'s flags name — every field empty or `None` when
/// none of `--petname`/`--user`/`--grant`/`--label`/`--role` was given, which is the no-flags
/// call's whole contract: mint exactly what `mesh invite` always has.
///
/// # Errors
/// If a `--grant` does not parse as a [`Grant`], a `--label` is not `key=value`, or `--role` is
/// neither `admin` nor `member`.
#[allow(clippy::too_many_arguments)]
fn invite_spec(
    petname: Option<String>,
    user: Option<String>,
    grants: Vec<String>,
    labels: Vec<String>,
    role: Option<String>,
    preset: Option<String>,
    allow: Vec<String>,
    deny: Vec<String>,
) -> Result<join::InviteSpec, String> {
    let grants = grants
        .iter()
        .map(|g| g.parse::<Grant>().map_err(|e| e.to_string()))
        .collect::<Result<Vec<_>, _>>()?;
    let mut label_map = std::collections::BTreeMap::new();
    for raw in &labels {
        let (key, value) = raw
            .split_once('=')
            .ok_or_else(|| format!("label {raw:?} is not key=value"))?;
        label_map.insert(key.trim().to_string(), value.trim().to_string());
    }
    let role = role
        .map(|r| {
            r.parse::<adi_mesh::fleet::Role>()
                .map_err(|e| e.to_string())
        })
        .transpose()?;
    let acl = adi_acl::AclPolicy {
        preset,
        allow,
        deny,
    }
    .validated()
    .map_err(|e| e.to_string())?;
    Ok(join::InviteSpec {
        petname,
        username: user,
        role,
        grants,
        labels: label_map,
        acl,
    })
}

pub(crate) fn run_acl(command: AclCommand) -> Result<(), String> {
    match command {
        AclCommand::Llm(_) => unreachable!("`llm` is answered in main"),
        AclCommand::Catalog { json } => acl_catalog(json),
        AclCommand::Show { petname, json } => acl_show(&petname, json),
        AclCommand::SetRole {
            petname,
            role,
            json,
        } => acl_set_role(&petname, &role, json),
        AclCommand::SetPreset {
            petname,
            preset,
            json,
        } => acl_set_preset(&petname, &preset, json),
        AclCommand::Allow {
            petname,
            rules,
            json,
        } => acl_mutate_rules(&petname, &rules, true, false, json),
        AclCommand::Deny {
            petname,
            rules,
            json,
        } => acl_mutate_rules(&petname, &rules, false, false, json),
        AclCommand::Remove {
            petname,
            rules,
            json,
        } => acl_mutate_rules(&petname, &rules, false, true, json),
        AclCommand::Clear { petname, json } => acl_clear(&petname, json),
        AclCommand::Check {
            petname,
            permission,
            resource,
            json,
        } => acl_check(&petname, &permission, resource.as_deref(), json),
    }
}

fn acl_catalog(json: bool) -> Result<(), String> {
    let cat = adi_acl::catalog();
    if json {
        print_json(&cat);
        return Ok(());
    }
    println!("Presets:");
    for preset in &cat.presets {
        println!("  {:<12} {}", preset.id, preset.description);
    }
    println!();
    for domain in &cat.domains {
        println!("{} ({}) — {}", domain.label, domain.id, domain.description);
        for p in cat.permissions.iter().filter(|p| p.domain == domain.id) {
            let scope = p
                .resource_hint
                .as_deref()
                .map_or(String::new(), |h| format!(" [@<{h}>]"));
            println!("  {:<30} [{:?}]{} {}", p.id, p.risk, scope, p.description);
        }
        println!();
    }
    Ok(())
}

fn acl_show(petname: &str, json: bool) -> Result<(), String> {
    let registry = FleetRegistry::load().map_err(|e| e.to_string())?;
    let record = registry
        .get(petname)
        .ok_or_else(|| format!("no paired node named {petname:?}"))?;
    let eff = record.effective_acl();
    if json {
        print_json(&serde_json::json!({
            "petname": petname,
            "role": record.role.to_string(),
            "preset": eff.preset(),
            "is_full_admin": eff.is_full_admin(),
            "acl": record.acl,
            "grants": record.grants.iter().map(ToString::to_string).collect::<Vec<_>>(),
            "permissions": eff.effective_map(),
        }));
        return Ok(());
    }
    println!("Peer:   {petname}");
    println!("Role:   {}", record.role);
    println!("Preset: {}", eff.preset());
    if !record.acl.allow.is_empty() {
        println!("Allow:  {}", record.acl.allow.join(", "));
    }
    if !record.acl.deny.is_empty() {
        println!("Deny:   {}", record.acl.deny.join(", "));
    }
    if !record.grants.is_empty() {
        println!(
            "HTTP:   {}",
            record
                .grants
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(", ")
        );
    }
    let allowed: Vec<String> = eff
        .effective_map()
        .into_iter()
        .filter_map(|(k, v)| v.then_some(k))
        .collect();
    println!(
        "Effective ({} permissions): {}",
        allowed.len(),
        allowed.join(", ")
    );
    Ok(())
}

fn acl_set_role(petname: &str, role: &str, json: bool) -> Result<(), String> {
    let parsed: adi_mesh::fleet::Role = role.parse().map_err(|e| format!("{e}"))?;
    let mut registry = FleetRegistry::load().map_err(|e| e.to_string())?;
    let record = registry
        .get_mut(petname)
        .ok_or_else(|| format!("no paired node named {petname:?}"))?;
    record.role = parsed;
    registry.save().map_err(|e| e.to_string())?;
    acl_show(petname, json)
}

fn acl_set_preset(petname: &str, preset: &str, json: bool) -> Result<(), String> {
    let preset_opt = match preset.trim() {
        "" | "default" | "none" => None,
        other => {
            if adi_acl::find_preset(other).is_none() {
                return Err(format!(
                    "unknown ACL preset {other:?} (expected: admin, operator, developer, member, viewer, minimal, or default)"
                ));
            }
            Some(other.to_string())
        }
    };
    let mut registry = FleetRegistry::load().map_err(|e| e.to_string())?;
    let record = registry
        .get_mut(petname)
        .ok_or_else(|| format!("no paired node named {petname:?}"))?;
    record.acl.preset = preset_opt;
    registry.save().map_err(|e| e.to_string())?;
    acl_show(petname, json)
}

fn acl_mutate_rules(
    petname: &str,
    rules: &[String],
    allow: bool,
    remove: bool,
    json: bool,
) -> Result<(), String> {
    let mut registry = FleetRegistry::load().map_err(|e| e.to_string())?;
    let record = registry
        .get_mut(petname)
        .ok_or_else(|| format!("no paired node named {petname:?}"))?;
    for rule in rules {
        if remove {
            record.acl.remove_rule(rule);
        } else if allow {
            record.acl.add_allow(rule).map_err(|e| e.to_string())?;
        } else {
            record.acl.add_deny(rule).map_err(|e| e.to_string())?;
        }
    }
    registry.save().map_err(|e| e.to_string())?;
    acl_show(petname, json)
}

fn acl_clear(petname: &str, json: bool) -> Result<(), String> {
    let mut registry = FleetRegistry::load().map_err(|e| e.to_string())?;
    let record = registry
        .get_mut(petname)
        .ok_or_else(|| format!("no paired node named {petname:?}"))?;
    record.acl = adi_acl::AclPolicy::default();
    registry.save().map_err(|e| e.to_string())?;
    acl_show(petname, json)
}

fn acl_check(
    petname: &str,
    permission: &str,
    resource: Option<&str>,
    json: bool,
) -> Result<(), String> {
    let registry = FleetRegistry::load().map_err(|e| e.to_string())?;
    let record = registry
        .get(petname)
        .ok_or_else(|| format!("no paired node named {petname:?}"))?;
    let decision = record.effective_acl().check(permission, resource);
    if json {
        print_json(&decision);
        return Ok(());
    }
    let verdict = if decision.allowed { "ALLOW" } else { "DENY" };
    let res = decision
        .resource
        .as_deref()
        .map_or(String::new(), |r| format!("@{r}"));
    let via = decision
        .matched_rule
        .as_deref()
        .map_or(String::new(), |r| format!(" (matched `{r}`)"));
    println!(
        "{verdict} {petname} → {}{res} [{:?}]{via}",
        decision.permission, decision.reason
    );
    Ok(())
}

/// Dial the viewer, complete the handshake, and print the credentials **once**.
///
/// `grant_back` is ADI-MONO-171 G4's one-way-join choice — see `adi_mesh::join::record_viewer`.
fn join_fleet(token: &str, json: bool, grant_back: bool) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("starting a runtime for the mesh handshake: {e}"))?;
    let joined = runtime
        .block_on(join::join_with(token, grant_back))
        .map_err(|e| format!("{e:#}"))?;
    // The registry has saved by now, so this machine's next front-door certificate can cover
    // `*.<viewer>.n.adi` and the node can browse back.
    record_front_door(&joined.viewer, true);

    if json {
        print_json(&serde_json::json!({
            "petname": joined.petname,
            "viewer": joined.viewer,
            "viewer_key": joined.viewer_key.to_string(),
            "username": joined.username,
            "password": joined.password,
            "grants": joined.grants,
            "grant_back": grant_back,
        }));
        return Ok(());
    }
    print_joined(&joined, grant_back);
    Ok(())
}

/// The one place the plaintext password is ever shown. It is not stored on either machine — both
/// keep only a salted verifier — so the line saying so is part of the output, not a nicety.
///
/// The host at the end is `viewer`, never `petname` (§2: three names, never conflated). `petname`
/// is what the *far* side calls this machine and resolves only in that machine's registry; the one
/// this machine can open is the name it filed the far side under. Printing the other one sent the
/// operator to a host their own gateway has never heard of.
fn print_joined(joined: &Joined, grant_back: bool) {
    println!("Joined the fleet as `{}`.", joined.petname);
    println!("  the viewer is filed here as: {}", joined.viewer);
    println!("  viewer key: {}", joined.viewer_key);
    println!("  it may reach: {}", grants_line(&joined.grants));
    if grant_back {
        println!(
            "  and the viewer may reach this machine's `http:app` back (the default, mutual pairing)."
        );
    } else {
        println!(
            "  one-way join: the viewer is filed here, but may reach nothing on this machine."
        );
    }
    println!();
    println!("  username: {}", joined.username);
    println!("  password: {}", joined.password);
    println!();
    println!(
        "Copy the password now: it is not stored anywhere, on either machine — only a salted \
         verifier is. The browser will ask for it the first time you open"
    );
    println!("  http://app.{}.n.adi/", joined.viewer);
}

// -- opt-in: turning the mesh on or off -------------------------------------------------------

/// Persist an explicit on/off choice, and say what it does (or doesn't) about a mesh that is
/// already running here.
///
/// This machine's *own* running `adi-app`/`adi-mesh run` does not re-read `mesh.toml` on its own
/// — it decides once, at its own boot, whether to autostart — so this never starts or stops
/// anything itself. That is exactly why it is worth saying plainly: an operator who runs `mesh
/// enable` on a headless node expecting it to dial out immediately needs to be told to restart
/// it (or use the panel's Start button) instead of waiting on a change that isn't coming.
fn enable_or_disable(enabled: bool, json: bool) -> Result<(), String> {
    let mut cfg = MeshConfig::load().map_err(|e| e.to_string())?;
    cfg.set_enabled(enabled);
    cfg.save().map_err(|e| e.to_string())?;

    let running = daemon_running();
    if json {
        print_json(&serde_json::json!({
            "enabled": enabled,
            "daemon_running": running,
        }));
        return Ok(());
    }
    println!(
        "Mesh {} on this machine.",
        if enabled { "enabled" } else { "disabled" }
    );
    if running {
        println!(
            "A mesh daemon is already running here and won't pick this up on its own — {} it \
             from the Mesh page, or restart adi-app/adi-mesh, to apply it now.",
            if enabled { "start" } else { "stop" }
        );
    } else {
        println!("Takes effect the next time adi-app or `adi-mesh run` starts here.");
    }
    Ok(())
}

/// Print whether the mesh is enabled and whether a daemon is currently up.
fn status(json: bool) -> Result<(), String> {
    let cfg = MeshConfig::load().map_err(|e| e.to_string())?;
    let enabled = cfg.enabled();
    let running = daemon_running();

    if json {
        print_json(&serde_json::json!({
            "enabled": enabled,
            "daemon_running": running,
        }));
        return Ok(());
    }
    println!("mesh: {}", if enabled { "enabled" } else { "disabled" });
    println!(
        "daemon: {}",
        if running {
            "running (publishing a ticket)"
        } else {
            "not running"
        }
    );
    Ok(())
}

/// Best-effort: the same signal [`join::mint_invite`] refuses on — a daemon publishes a ticket
/// only while it is up, in this process or another one on this machine.
fn daemon_running() -> bool {
    adi_mesh::ticket::published().is_some()
}

// -- the registry ----------------------------------------------------------------------------

/// Print every paired node, or the JSON the panel would read.
fn list(json: bool) -> Result<(), String> {
    let registry = FleetRegistry::load().map_err(|e| e.to_string())?;
    reconcile_front_door(&registry);
    if json {
        let nodes: Vec<serde_json::Value> = registry
            .nodes
            .iter()
            .map(|(petname, record)| node_json(petname, record))
            .collect();
        print_json(&nodes);
        return Ok(());
    }
    if registry.is_empty() {
        println!("No nodes are paired with this machine.");
        println!("Mint an invite with `adi-mono mesh invite`, then run `mesh join` on the node.");
        return Ok(());
    }
    for (petname, record) in &registry.nodes {
        print_node(petname, record);
    }
    Ok(())
}

fn node_json(petname: &str, record: &NodeRecord) -> serde_json::Value {
    serde_json::json!({
        "petname": petname,
        "key": record.key,
        "short_key": short_key(record),
        "nickname": record.nickname,
        "pending_nickname": record.pending_nickname,
        "paired_at": record.paired_at,
        "grants": record.grants,
        "password_set": record.auth.is_set(),
    })
}

fn print_node(petname: &str, record: &NodeRecord) {
    let password = if record.auth.is_set() {
        "password set"
    } else {
        "no password"
    };
    println!("{petname} — {} [{password}]", short_key(record));
    println!("  key: {}", record.key);
    println!("  grants: {}", grants_line(&record.grants));
    if record.nickname != petname {
        println!("  calls itself: {}", record.nickname);
    }
    // A declared rename is a notification and nothing else (§2 rule 4) — so it is printed with
    // the command that acts on it, never applied here.
    if let Some(declared) = &record.pending_nickname {
        println!(
            "  now calls itself: {declared}  (adi-mono mesh accept-name {petname}, or \
             mesh rename {petname} {declared})"
        );
    }
}

fn rename(from: &str, to: &str) -> Result<(), String> {
    let renamed = edit(|registry| {
        registry.rename(from, to).map_err(|e| e.to_string())?;
        Ok(format!("Renamed node {from} to {to} on this machine only."))
    });
    // The certificate list follows the petname — but only once the rename actually took. On the
    // error path the old name is still the live one, so touching the list would describe a state
    // that does not exist.
    if renamed.is_ok() {
        record_front_door(from, false);
        record_front_door(to, true);
        // `connections.toml` is keyed by the same petname but
        // lives in its own file, so the registry's own rename never moves it — the one coupling
        // between the two files, run here rather than inside `FleetRegistry::rename` itself.
        move_connection(from, to);
    }
    renamed
}

fn unpair(petname: &str) -> Result<(), String> {
    let unpaired = edit(|registry| match registry.unpair(petname) {
        Some(record) => Ok(format!(
            "Unpaired {petname} ({}). It can no longer reach this machine.",
            short_key(&record)
        )),
        None => Err(format!("no node is named {petname:?} here")),
    });
    // Only after the registry saved: this is bookkeeping about a pairing that already changed.
    if unpaired.is_ok() {
        record_front_door(petname, false);
        drop_connection(petname);
    }
    unpaired
}

/// Move this device's own `connections.toml` entry (if it has one) when a petname is renamed
/// locally — best-effort: a failure here is a second problem worth logging, never a reason to
/// undo the rename that already succeeded.
fn move_connection(from: &str, to: &str) {
    let Ok(mut connections) = adi_mesh::connections::Connections::load() else {
        return;
    };
    connections.rename(from, to);
    let _ = connections.save();
}

/// Delete this device's own `connections.toml` entry (if it has one) when a petname is unpaired.
fn drop_connection(petname: &str) {
    let Ok(mut connections) = adi_mesh::connections::Connections::load() else {
        return;
    };
    if connections.remove(petname) {
        let _ = connections.save();
    }
}

fn add_grant(petname: &str, raw: &str) -> Result<(), String> {
    let grant: Grant = raw.parse().map_err(|e| format!("{e}"))?;
    edit(|registry| {
        let record = record_mut(registry, petname)?;
        let added = record.grant(grant.clone());
        Ok(if added {
            format!("{petname} may now reach {grant}.")
        } else {
            format!("{petname} could already reach {grant}.")
        })
    })
}

fn remove_grant(petname: &str, raw: &str) -> Result<(), String> {
    let grant: Grant = raw.parse().map_err(|e| format!("{e}"))?;
    edit(|registry| {
        let record = record_mut(registry, petname)?;
        let removed = record.revoke(&grant);
        Ok(if removed {
            format!("{petname} may no longer reach {grant}.")
        } else {
            format!("{petname} did not hold {grant}.")
        })
    })
}

fn accept_name(petname: &str) -> Result<(), String> {
    edit(|registry| {
        let adopted = registry
            .accept_nickname(petname)
            .map_err(|e| e.to_string())?;
        Ok(format!("{petname} is now called {adopted} here."))
    })
}

/// Replace a peer's password and print it once, the same way pairing does.
///
/// Printed, never stored: this machine keeps a salted verifier, so a password that is not written
/// down now is gone. That is the same bargain pairing makes, and this command exists so losing it
/// costs one line instead of a re-pairing that would rotate the petname's whole relationship.
fn set_passwd(petname: &str, password: Option<&str>, username: Option<&str>) -> Result<(), String> {
    let password = password.map_or_else(join::random_password, str::to_string);
    if password.is_empty() {
        return Err("an empty password would lock nothing".to_string());
    }
    let shown = password.clone();

    let mut user = String::new();
    let user_out = &mut user;
    edit(|registry| {
        let record = record_mut(registry, petname)?;
        // Keep whatever username the pairing agreed unless the caller says otherwise; changing it
        // silently would break the peer's stored credentials for no reason it could see.
        let chosen = username
            .map(str::to_string)
            .or_else(|| (!record.auth.user.is_empty()).then(|| record.auth.user.clone()))
            .unwrap_or_else(|| "adi".to_string());
        record.set_password(&chosen, &password);
        user_out.clone_from(&chosen);
        Ok(format!("Set a new password for {petname}."))
    })?;

    println!();
    println!("  username: {user}");
    println!("  password: {shown}");
    println!();
    println!("Copy it now — only a salted verifier is stored here, so this is the only time it is");
    println!("shown. The browser will ask for it the next time you open a service on {petname}.");
    Ok(())
}

// -- this machine's own name -----------------------------------------------------------------

/// Show, or set, the nickname this machine offers at pairing — and challenges with.
fn name(nickname: Option<&str>, json: bool) -> Result<(), String> {
    let mut config = NodeConfig::load().map_err(|e| e.to_string())?;
    let renamed = if let Some(nickname) = nickname {
        config.set_nickname(nickname).map_err(|e| e.to_string())?;
        config.save().map_err(|e| e.to_string())?;
        true
    } else {
        false
    };

    let effective = node::nickname();
    if json {
        print_json(&serde_json::json!({
            "nickname": effective,
            "stored": config.nickname,
            "overridden": effective != config.nickname,
        }));
        return Ok(());
    }
    println!("{effective}");
    if effective != config.nickname {
        println!(
            "  (${} overrides node.toml, which says {:?})",
            node::NAME_ENV,
            config.nickname
        );
    }
    if renamed {
        // §2 rule 4: a node's own declaration never re-points anybody's links.
        println!(
            "Nodes that already paired keep the petname they pinned; they will see this as a \
             suggested rename to accept or ignore."
        );
    }
    Ok(())
}

// -- BYO-credentials: share / unlock / lock (ADI-MONO-180 P2.5) --

/// `mesh share` — edits this device's own `connections.toml` only (§4.3). Omitted flags leave
/// the stored setting as it was, the same convention `secrets policy`'s local edit uses.
#[allow(clippy::too_many_arguments)]
fn share(
    server: &str,
    names: Vec<String>,
    lease: Option<String>,
    auto_unlock: bool,
    no_auto_unlock: bool,
    json: bool,
) -> Result<(), String> {
    let lease_length = match &lease {
        Some(raw) => Some(
            raw.parse::<adi_mesh::connections::LeaseLength>()
                .map_err(|e| e.to_string())?,
        ),
        None => None,
    };
    let mut connections = adi_mesh::connections::Connections::load().map_err(|e| e.to_string())?;
    connections.edit_secrets(server, |s| {
        if !names.is_empty() {
            s.share.clone_from(&names);
        }
        if let Some(length) = lease_length {
            s.lease = length;
        }
        if auto_unlock {
            s.auto_unlock = true;
        }
        if no_auto_unlock {
            s.auto_unlock = false;
        }
    });
    connections.save().map_err(|e| e.to_string())?;

    let settings = connections
        .get(server)
        .expect("just edited")
        .secrets
        .clone();
    if json {
        print_json(&serde_json::json!({
            "server": server,
            "share": settings.share,
            "lease": settings.lease.to_string(),
            "auto_unlock": settings.auto_unlock,
        }));
    } else {
        println!(
            "{server}: share=[{}] lease={} auto_unlock={}",
            settings.share.join(","),
            settings.lease,
            settings.auto_unlock
        );
        println!("Nothing is sent until the next `adi-mono mesh unlock {server}`.");
    }
    Ok(())
}

/// One password prompt, reused for every call `unlock`/`lock` makes to `server` — the session
/// concept ADI-MONO-178's memory asked P2.5 for, short of a real server-issued token: a user
/// still authenticates with their credential, but only once per CLI invocation rather than once
/// per HTTP call.
fn open_session(
    server: &str,
) -> Result<(adi_mesh::node_api::GatewayClient, String, String), String> {
    let username = secrets::node_username(server)?;
    let password = secrets::read_password(server)?;
    let client =
        adi_mesh::node_api::gateway_client(secrets::NODE_TIMEOUT).map_err(|e| e.to_string())?;
    Ok((client, username, password))
}

fn in_session(
    session: &(adi_mesh::node_api::GatewayClient, String, String),
    server: &str,
    method: &str,
    path: &str,
    body: Option<&serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let (client, username, password) = session;
    adi_mesh::node_api::node_request(client, server, username, password, method, path, body)
        .map_err(|e| e.to_string())
}

/// `mesh unlock` (§9): unwrap every shared value this device has stored on `server`, reseal each
/// to `server`'s current session key, and upload the result.
fn unlock(server: &str, json: bool) -> Result<(), String> {
    let connections = adi_mesh::connections::Connections::load().map_err(|e| e.to_string())?;
    let shared = connections
        .get(server)
        .map(|c| c.secrets.share.clone())
        .unwrap_or_default();
    if shared.is_empty() {
        return Err(format!(
            "{server}: nothing is shared yet — see `adi-mono mesh share {server} <NAME>`"
        ));
    }

    let session = open_session(server)?;
    let info = in_session(&session, server, "GET", "/api/leases/session", None)?;
    let user = info["user"]
        .as_str()
        .ok_or_else(|| format!("{server}: no user scope to unlock"))?;
    let epoch = info["epoch"]
        .as_str()
        .ok_or_else(|| format!("{server}: malformed session answer"))?;
    let session_public = decode_b64_32(info["public_key"].as_str().unwrap_or_default())
        .map_err(|()| format!("{server}: malformed session public key"))?;

    let mine = in_session(&session, server, "GET", "/api/secrets/mine", None)?;
    let wrap_key = adi_mesh::devicekey::load_or_create().map_err(|e| e.to_string())?;
    let device = adi_mesh::identity::endpoint_id()
        .map_err(|e| e.to_string())?
        .to_string();

    let mut sealed = Vec::new();
    for entry in mine["names"].as_array().cloned().unwrap_or_default() {
        let Some(name) = entry["name"].as_str() else {
            continue;
        };
        if !shared.iter().any(|n| n == name) {
            continue;
        }
        let Some(wrap) = entry["wraps"].as_array().and_then(|w| w.first()) else {
            continue; // nothing wrapped under this name yet (e.g. `secrets rm --user` ran since).
        };
        let Ok(dek) = adi_secrets::wrap::unwrap_dek(
            &wrap_key,
            server,
            name,
            wrap["nonce"].as_str().unwrap_or_default(),
            wrap["wrapped"].as_str().unwrap_or_default(),
        ) else {
            continue; // wrapped by a different device, or corrupt — skip rather than abort.
        };
        let Ok(plaintext) = adi_secrets::wrap::open_value(
            &dek,
            server,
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
    if sealed.is_empty() {
        return Err(format!(
            "{server}: none of the shared names have a value stored there yet — \
             see `adi-mono secrets set <NAME> --user --node {server}`"
        ));
    }

    let lease = connections.get(server).map_or_else(
        || adi_mesh::connections::LeaseLength::Connected.to_string(),
        |c| c.secrets.lease.to_string(),
    );
    let body = serde_json::json!({ "epoch": epoch, "lease": lease, "sealed": sealed });
    let answer = in_session(&session, server, "POST", "/api/leases/unlock", Some(&body))?;
    if json {
        print_json(&answer);
    } else {
        let names = answer["names"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default();
        println!(
            "{server}: unlocked [{names}], lease {}",
            answer["lease"].as_str().unwrap_or("?")
        );
    }
    Ok(())
}

/// `mesh lock` (§10.1 step 1 only — stopping the sessions it provisioned is ADI-MONO-181's).
fn lock(server: &str, json: bool) -> Result<(), String> {
    let answer = secrets::node_request(server, "POST", "/api/leases/revoke", None)?;
    if json {
        print_json(&answer);
    } else if answer["revoked"].as_bool().unwrap_or(false) {
        println!("{server}: lease revoked.");
    } else {
        println!("{server}: no live lease to revoke.");
    }
    Ok(())
}

fn decode_b64_32(text: &str) -> Result<[u8; 32], ()> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(text)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or(())
}

fn encode_b64(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

// -- helpers ---------------------------------------------------------------------------------

/// Load the registry, apply `edit`, save it, and print what changed. The save happens only when
/// `edit` succeeded, so a rejected grant or an unknown petname leaves the file untouched.
fn edit(edit: impl FnOnce(&mut FleetRegistry) -> Result<String, String>) -> Result<(), String> {
    let mut registry = FleetRegistry::load().map_err(|e| e.to_string())?;
    let message = edit(&mut registry)?;
    registry.save().map_err(|e| e.to_string())?;
    println!("{message}");
    Ok(())
}

fn record_mut<'a>(
    registry: &'a mut FleetRegistry,
    petname: &str,
) -> Result<&'a mut NodeRecord, String> {
    registry
        .get_mut(petname)
        .ok_or_else(|| format!("no node is named {petname:?} here"))
}

/// The key's short form, falling back to the stored string when it does not parse — a
/// hand-mangled key should still be visible, not blank.
fn short_key(record: &NodeRecord) -> String {
    record
        .endpoint_id()
        .map_or_else(|| record.key.clone(), |id| id.fmt_short().to_string())
}

/// Grants on one line, or an explicit `(none)` — because an empty list is default-**deny**
/// and printing nothing would read as "unrestricted".
fn grants_line(grants: &[Grant]) -> String {
    if grants.is_empty() {
        return "(none — this peer may reach nothing)".to_string();
    }
    grants
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(" · ")
}

/// Wall-clock seconds since the epoch, saturating at 0 for a clock set before it — the same rule
/// the store uses for its timestamps.
fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::{CommandFactory as _, Parser};

    /// A parser wrapper, so the group's argv surface can be exercised without the whole `adi-mono`
    /// command tree.
    #[derive(Debug, Parser)]
    #[command(name = "mesh")]
    struct Harness {
        #[command(subcommand)]
        command: MeshCommand,
    }

    /// `["mesh", ..words]` — the binary name clap expects in front of the words under test.
    fn command_line(words: &[&str]) -> Vec<String> {
        std::iter::once("mesh")
            .chain(words.iter().copied())
            .map(ToString::to_string)
            .collect()
    }

    fn parse(words: &[&str]) -> MeshCommand {
        Harness::try_parse_from(command_line(words))
            .unwrap_or_else(|e| panic!("{words:?} should parse: {e}"))
            .command
    }

    fn rejects(words: &[&str]) {
        assert!(
            Harness::try_parse_from(command_line(words)).is_err(),
            "{words:?} should be rejected"
        );
    }

    #[test]
    fn the_group_is_a_well_formed_clap_tree() {
        Harness::command().debug_assert();
    }

    #[test]
    fn invite_defaults_its_ttl_to_the_libraries_default() {
        let expected = join::DEFAULT_TTL.as_secs() / 60;
        match parse(&["invite"]) {
            MeshCommand::Invite {
                ttl,
                qr,
                no_qr,
                json,
                petname,
                user,
                grants,
                labels,
                role,
                preset,
                allow,
                deny,
            } => {
                assert_eq!(ttl, expected);
                // Neither flag set is the interesting default: whether a QR is drawn is then
                // decided by whether stdout is a terminal, which is not clap's business.
                assert!(!qr && !no_qr && !json);
                // And the invite spec is entirely unset — the no-flags call's whole contract.
                assert!(petname.is_none() && user.is_none() && role.is_none() && preset.is_none());
                assert!(
                    grants.is_empty() && labels.is_empty() && allow.is_empty() && deny.is_empty()
                );
            }
            other => panic!("expected invite, got {other:?}"),
        }
        match parse(&["invite", "--ttl", "60", "--json"]) {
            MeshCommand::Invite { ttl, json, .. } => {
                assert_eq!(ttl, 60);
                assert!(json);
            }
            other => panic!("expected invite, got {other:?}"),
        }
        rejects(&["invite", "--ttl"]);
        rejects(&["invite", "--ttl", "soon"]);
        // Asking for a QR and refusing one in the same breath has no answer, so it is not accepted.
        rejects(&["invite", "--qr", "--no-qr"]);
    }

    /// ADI-MONO-171 G1: `--petname`, `--user`, `--role`, and repeated `--grant`/`--label`.
    #[test]
    fn invite_takes_the_spec_flags_including_repeated_grants_and_labels() {
        match parse(&[
            "invite",
            "--petname",
            "p42-device",
            "--user",
            "p42",
            "--role",
            "member",
            "--grant",
            "http:app",
            "--grant",
            "http:hub",
            "--label",
            "principal=p42",
            "--label",
            "cabinet=c7",
        ]) {
            MeshCommand::Invite {
                petname,
                user,
                role,
                grants,
                labels,
                ..
            } => {
                assert_eq!(petname.as_deref(), Some("p42-device"));
                assert_eq!(user.as_deref(), Some("p42"));
                assert_eq!(role.as_deref(), Some("member"));
                assert_eq!(grants, vec!["http:app", "http:hub"]);
                assert_eq!(labels, vec!["principal=p42", "cabinet=c7"]);
            }
            other => panic!("expected invite, got {other:?}"),
        }
    }

    #[test]
    fn invite_spec_parses_grants_labels_and_role_or_says_which_one_is_bad() {
        let spec = invite_spec(
            Some("p42-device".to_string()),
            Some("p42".to_string()),
            vec!["http:app".to_string(), "http:hub".to_string()],
            vec!["principal=p42".to_string()],
            Some("member".to_string()),
            Some("operator".to_string()),
            vec!["update:run".to_string()],
            vec!["secrets:reveal".to_string()],
        )
        .expect("a valid spec");
        assert_eq!(spec.petname.as_deref(), Some("p42-device"));
        assert_eq!(spec.username.as_deref(), Some("p42"));
        assert_eq!(spec.role, Some(adi_mesh::fleet::Role::Member));
        assert_eq!(spec.acl.preset.as_deref(), Some("operator"));
        assert_eq!(spec.acl.allow, vec!["update:run"]);
        assert_eq!(spec.acl.deny, vec!["secrets:reveal"]);
        assert_eq!(
            spec.grants,
            vec!["http:app".parse().unwrap(), "http:hub".parse().unwrap()]
        );
        assert_eq!(
            spec.labels.get("principal").map(String::as_str),
            Some("p42")
        );

        assert!(
            invite_spec(
                None,
                None,
                vec!["ftp:*".to_string()],
                vec![],
                None,
                None,
                vec![],
                vec![]
            )
            .is_err()
        );
        assert!(
            invite_spec(
                None,
                None,
                vec![],
                vec!["no-equals-sign".to_string()],
                None,
                None,
                vec![],
                vec![]
            )
            .is_err()
        );
        assert!(
            invite_spec(
                None,
                None,
                vec![],
                vec![],
                Some("owner".to_string()),
                None,
                vec![],
                vec![]
            )
            .is_err()
        );
        assert!(
            invite_spec(
                None,
                None,
                vec![],
                vec![],
                None,
                None,
                vec!["bogus:perm".to_string()],
                vec![]
            )
            .is_err()
        );

        // No flags at all is the empty spec — the no-flags call's whole contract.
        assert_eq!(
            invite_spec(None, None, vec![], vec![], None, None, vec![], vec![]).expect("default"),
            join::InviteSpec::default()
        );
    }

    /// ADI-MONO-171 G4: `--no-grant-back` on `mesh join`.
    #[test]
    fn join_takes_a_no_grant_back_flag() {
        match parse(&["join", "adi-invite:beef", "--no-grant-back"]) {
            MeshCommand::Join { no_grant_back, .. } => assert!(no_grant_back),
            other => panic!("expected join, got {other:?}"),
        }
    }

    #[test]
    fn join_takes_the_token_positionally() {
        match parse(&["join", "adi-invite:beef"]) {
            MeshCommand::Join {
                token,
                json,
                no_grant_back,
            } => {
                assert_eq!(token, "adi-invite:beef");
                assert!(!json);
                assert!(!no_grant_back, "mutual pairing is the default");
            }
            other => panic!("expected join, got {other:?}"),
        }
        rejects(&["join"]);
        rejects(&["join", "a", "b"]);
    }

    #[test]
    fn enable_disable_and_status_take_only_the_json_flag() {
        assert!(matches!(
            parse(&["enable"]),
            MeshCommand::Enable { json: false }
        ));
        assert!(matches!(
            parse(&["enable", "--json"]),
            MeshCommand::Enable { json: true }
        ));
        assert!(matches!(
            parse(&["disable"]),
            MeshCommand::Disable { json: false }
        ));
        assert!(matches!(
            parse(&["status", "--json"]),
            MeshCommand::Status { json: true }
        ));
        rejects(&["enable", "extra"]);
        rejects(&["disable", "extra"]);
        rejects(&["status", "extra"]);
    }

    #[test]
    fn fleet_and_list_are_the_same_command_spelled_twice() {
        for spelling in ["fleet", "list"] {
            assert!(
                matches!(
                    parse(&[spelling, "--json"]),
                    MeshCommand::Fleet { json: true } | MeshCommand::List { json: true }
                ),
                "{spelling} --json"
            );
        }
    }

    #[test]
    fn the_registry_mutators_take_their_arguments_positionally() {
        match parse(&["rename", "laptop-b", "desk"]) {
            MeshCommand::Rename { from, to } => {
                assert_eq!((from.as_str(), to.as_str()), ("laptop-b", "desk"));
            }
            other => panic!("expected rename, got {other:?}"),
        }
        match parse(&["grant", "laptop-b", "http:nosh"]) {
            MeshCommand::Grant { petname, grant } => {
                assert_eq!(
                    (petname.as_str(), grant.as_str()),
                    ("laptop-b", "http:nosh")
                );
            }
            other => panic!("expected grant, got {other:?}"),
        }
        match parse(&["revoke", "laptop-b", "tcp:127.0.0.1:22"]) {
            MeshCommand::Revoke { petname, grant } => {
                assert_eq!(grant, "tcp:127.0.0.1:22");
                assert_eq!(petname, "laptop-b");
            }
            other => panic!("expected revoke, got {other:?}"),
        }
        assert!(matches!(
            parse(&["unpair", "desk"]),
            MeshCommand::Unpair { .. }
        ));
        rejects(&["rename", "only-one"]);
        rejects(&["grant", "laptop-b"]);
        rejects(&["unpair"]);
    }

    #[test]
    fn accept_name_is_spelled_in_kebab_case() {
        match parse(&["accept-name", "laptop-b"]) {
            MeshCommand::AcceptName { petname } => assert_eq!(petname, "laptop-b"),
            other => panic!("expected accept-name, got {other:?}"),
        }
        rejects(&["acceptname", "laptop-b"]);
        rejects(&["accept_name", "laptop-b"]);
    }

    // -- BYO-credentials (ADI-MONO-180 P2.5) ----------------------------------------------

    #[test]
    fn share_takes_the_server_names_and_lease_flags() {
        match parse(&[
            "share",
            "box-b",
            "CLAUDE_CODE_OAUTH_TOKEN,ANTHROPIC_API_KEY",
            "--lease",
            "24h",
            "--auto-unlock",
        ]) {
            MeshCommand::Share {
                server,
                names,
                lease,
                auto_unlock,
                no_auto_unlock,
                json,
            } => {
                assert_eq!(server, "box-b");
                assert_eq!(
                    names,
                    vec![
                        "CLAUDE_CODE_OAUTH_TOKEN".to_string(),
                        "ANTHROPIC_API_KEY".to_string()
                    ]
                );
                assert_eq!(lease, Some("24h".to_string()));
                assert!(auto_unlock && !no_auto_unlock && !json);
            }
            other => panic!("expected share, got {other:?}"),
        }

        // No names, no lease: every flag is optional, leaving the stored setting alone.
        match parse(&["share", "box-b"]) {
            MeshCommand::Share { names, lease, .. } => {
                assert!(names.is_empty());
                assert!(lease.is_none());
            }
            other => panic!("expected share, got {other:?}"),
        }

        rejects(&["share", "box-b", "K", "--auto-unlock", "--no-auto-unlock"]);
    }

    #[test]
    fn unlock_and_lock_take_the_server_positionally() {
        match parse(&["unlock", "box-b"]) {
            MeshCommand::Unlock { server, json } => {
                assert_eq!(server, "box-b");
                assert!(!json);
            }
            other => panic!("expected unlock, got {other:?}"),
        }
        match parse(&["lock", "box-b", "--json"]) {
            MeshCommand::Lock { server, json } => {
                assert_eq!(server, "box-b");
                assert!(json);
            }
            other => panic!("expected lock, got {other:?}"),
        }
        rejects(&["unlock"]);
        rejects(&["lock"]);
    }

    /// The password must be a flag, never positional: `mesh passwd laptop-b hunter2` has to be a
    /// parse error rather than quietly setting the password of a node called `hunter2`, and a
    /// bare `mesh passwd laptop-b` has to mean "generate one".
    #[test]
    fn passwd_takes_the_peer_positionally_and_the_secret_as_a_flag() {
        match parse(&["passwd", "laptop-b"]) {
            MeshCommand::Passwd {
                petname,
                password,
                username,
            } => {
                assert_eq!(petname, "laptop-b");
                assert!(password.is_none(), "no password means generate one");
                assert!(username.is_none(), "no username means keep the stored one");
            }
            other => panic!("expected passwd, got {other:?}"),
        }

        match parse(&[
            "passwd",
            "laptop-b",
            "--password",
            "s3cret",
            "--username",
            "igor",
        ]) {
            MeshCommand::Passwd {
                password, username, ..
            } => {
                assert_eq!(password.as_deref(), Some("s3cret"));
                assert_eq!(username.as_deref(), Some("igor"));
            }
            other => panic!("expected passwd, got {other:?}"),
        }

        rejects(&["passwd"]);
        rejects(&["passwd", "laptop-b", "hunter2"]);
    }

    #[test]
    fn name_takes_an_optional_nickname() {
        match parse(&["name"]) {
            MeshCommand::Name { nickname, json } => {
                assert!(nickname.is_none(), "no argument is a read");
                assert!(!json);
            }
            other => panic!("expected name, got {other:?}"),
        }
        match parse(&["name", "laptop-b", "--json"]) {
            MeshCommand::Name { nickname, json } => {
                assert_eq!(nickname.as_deref(), Some("laptop-b"));
                assert!(json);
            }
            other => panic!("expected name, got {other:?}"),
        }
        rejects(&["name", "a", "b"]);
    }

    #[test]
    fn an_unknown_subcommand_is_rejected_rather_than_guessed() {
        rejects(&["pair"]);
        rejects(&[]);
    }

    #[test]
    fn grants_render_with_an_explicit_empty_case() {
        assert!(grants_line(&[]).contains("none"));
        let grants: Vec<Grant> = ["http:app", "tcp:127.0.0.1:22"]
            .iter()
            .map(|g| g.parse().expect("a valid grant"))
            .collect();
        assert_eq!(grants_line(&grants), "http:app · tcp:127.0.0.1:22");
    }

    #[test]
    fn a_node_line_shows_the_short_key_and_whether_a_password_is_set() {
        let key = "unparseable-by-design";
        let mut record = NodeRecord {
            key: key.to_string(),
            nickname: "laptop-b".to_string(),
            ..NodeRecord::default()
        };
        // An unreadable key still shows something actionable rather than a blank column.
        assert_eq!(short_key(&record), key);
        assert!(!record.auth.is_set());
        record.set_password("adi", "hunter2");
        assert!(record.auth.is_set());

        let json = node_json("laptop-b", &record);
        assert_eq!(json["petname"], "laptop-b");
        assert_eq!(json["password_set"], true);
        assert_eq!(json["grants"].as_array().expect("array").len(), 0);
    }
}
