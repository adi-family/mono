use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::*;

// ---- mesh (peer-to-peer port forwarding over iroh) ---------------------------------

/// `GET /api/mesh` — this machine's mesh identity and config. Every mutation endpoint
/// returns a fresh one of these, so the client updates without a second request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshState {
    /// This machine's `EndpointId` (hex) — the minimal token a peer can dial (via discovery).
    pub id: String,
    /// A ready-to-share ticket (id + relay + direct addresses) the running daemon published,
    /// or `None` when the daemon isn't running.
    pub ticket: Option<String>,
    /// Whether the mesh daemon appears to be running (it publishes a ticket while up).
    pub running: bool,
    /// Whether the mesh is turned on at all — `mesh.toml`'s resolved `enabled` (explicit, or
    /// inferred from an install that already looks used). Off and not running is deliberate; on
    /// and not running means something else stopped it (e.g. it failed to autostart).
    pub enabled: bool,
    /// Local TCP ports this machine exposes to peers.
    pub allow: Vec<u16>,
    /// `EndpointId`s permitted to reach the exposed ports; default-deny, so empty means nobody may.
    pub authorized_peers: Vec<String>,
    /// Local ports this machine forwards to a peer's port.
    pub forwards: Vec<MeshForward>,
}

/// One forward in [`MeshState`]: local `127.0.0.1:listen` tunnels to `peer`'s `port`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshForward {
    pub name: String,
    pub listen: u16,
    pub peer: String,
    pub port: u16,
}

/// Request body naming a port — `POST /api/mesh/allow` and `/api/mesh/deny`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshPortRef {
    pub port: u16,
}

/// Request body naming a peer — `POST /api/mesh/peers/allow` and `/api/mesh/peers/deny`.
/// For `allow` this may be a ticket or an id; the server stores the canonical id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshPeerRef {
    pub peer: String,
}

/// Request body adding a forward — `POST /api/mesh/forwards/add`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshForwardRef {
    /// Local TCP port to bind on this machine.
    pub listen: u16,
    /// The peer's ticket or bare `EndpointId`.
    pub peer: String,
    /// The port to reach on the peer.
    pub port: u16,
    /// Optional label; the server derives one from the peer id + port when omitted.
    #[serde(default)]
    pub name: Option<String>,
}

/// Request body removing a forward by its local port — `POST /api/mesh/forwards/remove`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshListenRef {
    pub listen: u16,
}

// ---- fleet (the remote adi nodes paired with this machine) --------------------------

/// `GET /api/fleet` — every node paired with this machine, in petname order. Every mutation
/// endpoint answers with a fresh one of these, so the panel updates in one round-trip (the
/// contract `/api/mesh` already keeps).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetState {
    pub nodes: Vec<FleetNode>,
    /// Confirmed sibling groups (`"local"` and/or paired petnames).
    #[serde(default)]
    pub siblings: Vec<Vec<String>>,
    /// Pending sibling link requests awaiting target-machine confirmation.
    #[serde(default)]
    pub sibling_requests: Vec<SiblingRequestDto>,
}

/// Wire view of one pending sibling link request (`from` waiting for `to` to confirm).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingRequestDto {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub created_at: u64,
}

/// One candidate account on this server that can be linked as a sibling (`"local"` or a peer).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingCandidateDto {
    pub id: String,
    pub label: String,
    pub is_local: bool,
    pub active: bool,
}

/// Caller's sibling state (`GET /api/siblings` and the response of `/api/siblings/*` mutations).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingsMe {
    pub self_id: String,
    #[serde(default)]
    pub local_nickname: String,
    #[serde(default)]
    pub siblings: Vec<String>,
    #[serde(default)]
    pub outgoing: Vec<SiblingRequestDto>,
    #[serde(default)]
    pub incoming: Vec<SiblingRequestDto>,
    #[serde(default)]
    pub candidates: Vec<SiblingCandidateDto>,
    #[serde(default)]
    pub groups: Vec<Vec<String>>,
}

/// Request body for `POST /api/siblings/request`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingRequestInput {
    pub target: String,
}

/// Request body for `POST /api/siblings/confirm`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingConfirmInput {
    pub from: String,
}

/// Request body for `POST /api/siblings/cancel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingCancelInput {
    pub other: String,
}

/// Request body for `POST /api/siblings/unlink`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingUnlinkInput {
    #[serde(default)]
    pub member: Option<String>,
}

/// The grant families an operator is offered, because they are the ones something enforces.
///
/// The set the fleet page and `adi-mono mesh grant` advertise, kept here rather than written into
/// each page's copy: the two surfaces used to offer `tcp:` and `ctl:` alongside `http:`, and
/// nothing consulted either. That fails *closed*, so it was never exploitable — but an operator
/// who adds `tcp:127.0.0.1:22` believes they opened something and they did not, and one who
/// removes it believes they closed something and they did not.
///
/// Pinned against `adi_mesh::fleet::Grant::is_enforced` by a test in this crate, so a family that
/// starts being enforced (or stops) cannot be advertised out of step with the code.
pub const ENFORCED_GRANT_FAMILIES: [&str; 1] = ["http"];

/// The example grants an operator is shown in the grant field — every one of them a family from
/// [`ENFORCED_GRANT_FAMILIES`].
pub const GRANT_PLACEHOLDER: &str = "http:* — or http:nosh, http:app.nosh";

/// One paired node: all three of its names and what it may reach here (§5).
///
/// **The verifier never leaves the machine.** The registry stores each node's Basic-auth
/// credential as a salted digest beside its salt; this carries only a `has_password` flag —
/// enough for the panel to say the gate is configured, and nothing an offline cracker could work
/// against. A DTO is the wire, and the wire is exactly where a verifier must not be.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetNode {
    /// What *this* machine calls the node: local, unique, and the label in
    /// `<service>.<petname>.n.adi`.
    pub petname: String,
    /// The node's `EndpointId` — the identity of record, and the only thing authorization is
    /// ever decided by. Full, because it is what an operator confirms out of band; see
    /// [`key_short`](Self::key_short) for the rendering a table cell wants.
    pub key: String,
    /// What the node calls *itself*, as acknowledged here. Only ever a suggestion.
    pub nickname: String,
    /// Unix seconds at which petname→key was pinned (trust on first use).
    pub paired_at: u64,
    /// What this node may reach here, in the string form an operator types: `http:*`,
    /// `http:nosh`, `http:app.nosh`. **Empty denies everything.**
    ///
    /// A record may also carry a `tcp:<ip>:<port>` or `ctl:<scope>` grant, which still parses and
    /// still round-trips but which **nothing enforces** — see [`ENFORCED_GRANT_FAMILIES`]. Neither
    /// is offered any more; both fail closed, so one already written grants exactly nothing.
    pub grants: Vec<String>,
    /// Whether a Basic-auth credential is configured for this node — the password its requests
    /// into *this* machine must carry, and the human-scoped half of §5's gate (the grant above is
    /// the machine-scoped half). Never the digest, never the salt.
    pub has_password: bool,
    /// A newer nickname the node has declared that this machine has *not* acknowledged. A
    /// notification, never a re-point: §2 rule 4 exists so no node can rename itself into
    /// another's links, and ignoring this line is exactly the case that rule guards.
    #[serde(default)]
    pub pending_nickname: Option<String>,
    /// Unix seconds at which a request from this node last cleared both of §5's gates
    /// (`adi_mesh::activity::record_seen`), or `None` when it has never been seen making one —
    /// paired, but silent since. Presence, not the pairing record: a node can be long paired and
    /// still have no entry here.
    #[serde(default)]
    pub last_seen: Option<u64>,
    /// Whether [`last_seen`](Self::last_seen) falls inside `adi_mesh::activity::ACTIVE_WINDOW_SECS`
    /// of the moment this was answered — "known" (paired, in the registry) and "active" (seen
    /// recently) are different questions, and this is the answer to the second one. Always `false`
    /// with no sighting at all.
    #[serde(default)]
    pub active: bool,
    /// Unix seconds at which a dial from *this* machine to the node last got an answer
    /// (`GET /api/fleet/reach`, `adi_mesh::activity::record_reached`) — the outbound counterpart
    /// of [`last_seen`](Self::last_seen). `None` until one has.
    #[serde(default)]
    pub last_reached: Option<u64>,
    /// Extra system-prompt instructions spliced into any agent conversation *this node* opens here
    /// over the mesh — `adi_mesh::fleet::NodeRecord::agent_instructions`, edited from
    /// `POST /api/fleet/instructions` (ADI-MONO-15). Frozen once, at the moment such a conversation
    /// is created (ADI-MONO-13): an edit here reaches only a conversation that node starts *after*
    /// it, never one already running. `None` is every node until an operator sets one.
    #[serde(default)]
    pub agent_instructions: Option<String>,
    /// Whether this machine still reads the node — a *source*, in the new UI's words. Every node
    /// is one from pairing until an operator drops it (`POST /api/fleet/sources/drop`), which is
    /// kept beside the registry rather than in it and forgotten by the next pairing. `true` when
    /// absent, so a panel older than the field reads every node as it always did.
    #[serde(default = "yes")]
    pub source: bool,
    /// `"admin"` or `"member"` (`adi_mesh::fleet::Role`, ADI-MONO-171 G3). Defaults to `"admin"`
    /// for a record paired before this existed, matching the registry's own default.
    #[serde(default = "admin_role")]
    pub role: String,
    /// Free-form labels filed at pairing (ADI-MONO-171 G1) — an invite's `labels`, applied once,
    /// on the fresh pairing that spends it. Empty for every node paired before this existed.
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
    /// Comprehensive per-peer ACL policy layered over `role` (`preset`, `allow`, `deny`).
    #[serde(default, skip_serializing_if = "adi_acl::AclPolicy::is_empty")]
    pub acl: adi_acl::AclPolicy,
    /// Confirmed sibling accounts grouped with this node (excluding this node itself).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub siblings: Vec<String>,
}

/// `"admin"`, for a `#[serde(default)]` that must agree with `adi_mesh::fleet::Role::default()`.
fn admin_role() -> String {
    "admin".to_string()
}

/// `true`, for a `#[serde(default)]` that must not read as `false`.
const fn yes() -> bool {
    true
}

impl FleetNode {
    /// The key shortened for a table cell — head and tail around an ellipsis, so two keys that
    /// differ are still visibly different. One implementation, here rather than in the page, so
    /// the panel and anything else rendering a fleet abbreviate a key the same way.
    #[must_use]
    pub fn key_short(&self) -> String {
        // By characters, not bytes: a hand-edited `fleet.toml` can hold anything, and a panel
        // that panics on a stray non-ASCII key is worse than one that renders it in full.
        let chars: Vec<char> = self.key.chars().collect();
        if chars.len() <= 16 {
            return self.key.clone();
        }
        let head: String = chars[..8].iter().collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("{head}\u{2026}{tail}")
    }

    /// This node's control panel: `app.<petname>.n.adi` (§1).
    #[must_use]
    pub fn app_host(&self) -> String {
        node_app_host(&self.petname)
    }

    /// Whether the node declares a nickname this machine has not acknowledged.
    #[must_use]
    pub fn has_pending_nickname(&self) -> bool {
        self.pending_nickname.is_some()
    }
}

/// Request body naming one node — `POST /api/fleet/unpair` and the two nickname endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetRef {
    pub petname: String,
}

/// Request body for the local rename — `POST /api/fleet/rename`. Local because the far side is
/// not involved: this is §2 rule 5's escape hatch for two fleets that both use `main`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetRename {
    /// The node's current petname.
    pub petname: String,
    /// The petname it should answer to here from now on.
    pub to: String,
}

/// Request body naming one grant on one node — `POST /api/fleet/grants/add` and
/// `/api/fleet/grants/remove`. The grant is its string form; the server parses it, and an
/// unparseable one is a 400 rather than a silently dropped rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetGrantRef {
    pub petname: String,
    pub grant: String,
}

/// Request body setting or clearing one node's standing agent instructions —
/// `POST /api/fleet/instructions`. An empty `instructions` clears it: fewer states than an
/// `Option`, and every other fleet edit already treats blank the same way (`grant_ref`'s trim,
/// `node_ref`'s empty-petname check).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetInstructions {
    pub petname: String,
    pub instructions: String,
}

/// Request body setting a paired peer's base role (`POST /api/fleet/role`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetRoleUpdate {
    pub petname: String,
    pub role: String,
}

/// Request body setting a paired peer's ACL policy and optional base role (`POST /api/fleet/acl`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetAclUpdate {
    pub petname: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub acl: adi_acl::AclPolicy,
}

/// Resolved identity and effective ACL permissions for the calling client (`GET /api/acl/me`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AclMe {
    pub local: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub petname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    pub role: String,
    pub preset: String,
    pub is_full_admin: bool,
    pub policy: adi_acl::AclPolicy,
    /// Every catalog permission id → whether it is globally permitted (`can(id, None)`).
    pub permissions: BTreeMap<String, bool>,
    /// Every catalog permission id → whether it is permitted globally or for at least one
    /// resource (`can_any(id)`).
    pub permissions_any: BTreeMap<String, bool>,
    /// Caller's own sibling member id on this server (`"local"` or peer petname).
    #[serde(default)]
    pub self_id: String,
    /// Confirmed sibling member ids grouped with the caller (always includes `self_id`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub siblings: Vec<String>,
    /// Incoming sibling link requests awaiting this caller's confirmation.
    #[serde(default)]
    pub pending_sibling_requests: usize,
}

/// Where a pairing QR is meant to be pointed: the browser mesh client.
///
/// The code carries the token and nothing else — not a URL, so it never reaches an address bar or
/// a history entry — which means a phone's own camera app will only offer to copy it. Somebody has
/// to be told to open the scanner first, or the QR is a puzzle rather than an instruction.
pub const MESH_CLIENT_URL: &str = "https://mono-mesh-client.withadi.dev";

/// A freshly minted pairing invite — the answer to `POST /api/fleet/invite`.
///
/// **Every field of this is the same secret.** The token is a bearer credential until it is spent,
/// and [`svg`](Self::svg) is that token drawn: a decoder turns one back into the other. So it is
/// shown and then dropped — never routed to, never logged, never stored, and cleared from the page
/// when the operator navigates away.
///
/// Both clocks are here on purpose. [`expires`](Self::expires) is what the *minter* will check the
/// nonce against, and [`ttl_secs`](Self::ttl_secs) is how long that is from the moment this was
/// answered — so a page counting down can do it against its own clock and never show a token as
/// dead because the machine reading the panel is a few seconds ahead of the one that minted it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetInvite {
    /// The `adi-invite:` token itself, for the camera that will not cooperate and for the headless
    /// node that is pairing by `adi-mono mesh join <token>`.
    pub token: String,
    /// Unix seconds after which the minting side refuses the nonce.
    pub expires: u64,
    /// Seconds from the answer to that expiry. A duration and not a timestamp, so `u32` holds it
    /// with room to spare — and a page can turn it into a deadline on its own clock without a
    /// lossy widening on the way.
    pub ttl_secs: u32,
    /// The token as an `<svg>` element, ready to inline. Self-contained: no prolog, no script, no
    /// external reference, and an opaque background so a dark page cannot invert it.
    pub svg: String,
}

/// Request body for `POST /api/fleet/join` — the invite this machine is about to spend.
///
/// The other direction of §8's handshake, and the only fleet endpoint that enrols *this* machine
/// somewhere rather than filing somebody here: minting is for the side that can be dialled, and
/// this is for the side that dials. A machine whose operator has no terminal — the case the panel
/// exists for — could otherwise only ever be the minter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetJoinRef {
    /// The `adi-invite:` token, exactly as the far side minted it.
    pub token: String,
    /// Whether to hand the viewer back what it granted us, as pairing has always done
    /// (ADI-MONO-171 G4). `true` when absent — a no-body-field call joins exactly as it always
    /// has. `false` is the one-way join: the viewer is filed, but with no grants at all, so it
    /// may reach nothing on this machine even though this machine can now reach it.
    #[serde(default = "yes")]
    pub grant_back: bool,
}

/// Request body for `POST /api/fleet/invite` — optional (ADI-MONO-171 G1). Every field absent or
/// blank is the pre-G1 call: the node's own offered nickname, the default username, and
/// `http:app`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct FleetInviteRequest {
    /// Pin the node to this petname instead of the one it offers at the handshake. A name already
    /// taken by a *different* key refuses the join rather than falling back to a suggestion.
    pub petname: Option<String>,
    /// The username the minted credential authenticates as, instead of the default `adi`.
    pub username: Option<String>,
    /// `"admin"` or `"member"` (`adi_mesh::fleet::Role`), instead of the default `admin`. Only
    /// takes effect on a *fresh* pairing — never on a re-pair, so a re-invite with no role cannot
    /// quietly reset a member back to admin.
    pub role: Option<String>,
    /// What the node may reach here, in the string form an operator types, instead of the default
    /// `http:app`.
    #[serde(default)]
    pub grants: Vec<String>,
    /// Labels filed on the node's record once it pairs, applied on a fresh pairing only — see
    /// `role` above.
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
    /// Initial ACL policy (`preset`, `allow`, `deny`) filed on a fresh pairing alongside `role`.
    #[serde(default, skip_serializing_if = "adi_acl::AclPolicy::is_empty")]
    pub acl: adi_acl::AclPolicy,
}

/// `GET /api/fleet/invites` — every invite minted here that is still open (unspent and
/// unexpired); a spent or expired one is pruned rather than listed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetInvites {
    pub invites: Vec<FleetPendingInvite>,
}

/// One entry in [`FleetInvites`] — enough to show what it was minted for, and to cancel it by.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetPendingInvite {
    /// Identifies this invite for `POST /api/fleet/invites/cancel` — the nonce inside its token.
    /// Already a bearer secret kept to this machine's own panel, and not a new exposure: anything
    /// that can reach the panel can mint a fresh invite outright (`fleet_invite`'s own rule).
    pub nonce: String,
    /// Unix seconds after which it is refused.
    pub expires: u64,
    pub petname: Option<String>,
    pub username: Option<String>,
    pub role: Option<String>,
    #[serde(default)]
    pub grants: Vec<String>,
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "adi_acl::AclPolicy::is_empty")]
    pub acl: adi_acl::AclPolicy,
}

/// Request body for `POST /api/fleet/invites/cancel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetInviteCancel {
    pub nonce: String,
}

/// What a spent invite bought — the answer to `POST /api/fleet/join`.
///
/// Pairing is symmetric, so this describes a relationship both machines now
/// hold: the far side filed this one under [`petname`](Self::petname) with `http:app`, and this
/// one filed the far side under [`viewer`](Self::viewer) with the same. Two names for two
/// registries, never conflated — §2's rule, at the one moment both are minted.
///
/// **[`password`](Self::password) is the only copy that will ever exist.** Both machines keep a
/// salted verifier and neither keeps the plaintext, so a page that answers with this has to show
/// it and then let it go, the way the CLI prints it once to a terminal. It is answered over the
/// same channel the panel is read on: loopback locally, and over the mesh behind the node's own
/// password plus an `http:app` grant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetJoined {
    /// What the fleet that accepted this machine now calls it — the label *its* registry pinned,
    /// derived from the nickname this machine offered, or a suggestion when that name was taken.
    pub petname: String,
    /// What this machine now calls the far side, and therefore the label in
    /// `<service>.<viewer>.n.adi` here. This is the name to open, never
    /// [`petname`](Self::petname), which resolves only in the other machine's registry.
    pub viewer: String,
    /// The far side's `EndpointId` — the identity of record for the relationship (§2), and what an
    /// operator confirms out of band.
    pub viewer_key: String,
    /// The username the browser prompt wants.
    pub username: String,
    /// The password it wants, in plaintext, once. Stored nowhere on either machine.
    pub password: String,
    /// What the far side may reach here, in the string form an operator reads: a fresh pairing
    /// carries `http:app` and nothing else.
    pub grants: Vec<String>,
    /// The registry as it stands now, so the page updates from this one round-trip — the contract
    /// every other fleet mutation keeps.
    pub fleet: FleetState,
}

impl FleetJoined {
    /// The far side's control panel: `app.<viewer>.n.adi` (§1) — the one link this credential was
    /// minted to open.
    #[must_use]
    pub fn app_host(&self) -> String {
        node_app_host(&self.viewer)
    }
}
