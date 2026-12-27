//! ACL introspection (`GET /api/acl/catalog`, `GET /api/acl/me`) and shared server-side
//! caller resolution and HTTP route gating.

use adi_acl::{AclPolicy, EffectiveAcl, http_route_requirement};
use adi_config::Config;
use adi_mesh::fleet::FleetRegistry;

use crate::types::AclMe;

use super::FleetSender;
use super::response::{Response, error, ok_json};

/// Resolve the calling client's [`EffectiveAcl`] from the fleet registry.
///
/// - `sender: None` (local loopback caller) → [`EffectiveAcl::local_superuser`].
/// - Known peer petname in `fleet.toml` → `record.effective_acl()`.
/// - Unknown peer or unreadable registry → [`EffectiveAcl::unknown_peer_fallback`] (fail-closed
///   member defaults, never open).
#[must_use]
pub fn resolve_caller_acl(store: &Config, sender: Option<FleetSender<'_>>) -> EffectiveAcl {
    let Some(sender) = sender else {
        return EffectiveAcl::local_superuser();
    };
    FleetRegistry::load_from(store)
        .ok()
        .and_then(|registry| {
            registry
                .get(sender.petname)
                .map(|record| record.effective_acl())
        })
        .unwrap_or_else(EffectiveAcl::unknown_peer_fallback)
}

/// Enforce the HTTP/WebSocket route ACL table against `sender`.
///
/// Returns `Some(403 Response)` if denied, or `None` if allowed.
#[must_use]
pub fn check_http_acl(
    store: &Config,
    sender: Option<FleetSender<'_>>,
    method: &str,
    route_path: &str,
    body: &[u8],
) -> Option<Response> {
    let sender = sender?;
    let acl = resolve_caller_acl(store, Some(sender));
    let requirement = http_route_requirement(method, route_path, body, Some(sender.petname));
    requirement.check(&acl).err().map(|msg| error(403, &msg))
}

/// `GET /api/acl/catalog` — canonical list of ACL domains, permissions, and built-in presets.
#[must_use]
pub fn acl_catalog() -> Response {
    ok_json(&adi_acl::catalog())
}

/// `GET /api/acl/me` — the calling user/peer's resolved identity, role, policy, and effective
/// permission maps so the UI can tailor controls accurately.
#[must_use]
pub fn acl_me(store: &Config, sender: Option<FleetSender<'_>>) -> Response {
    let self_id = super::siblings::caller_member_id(sender);
    let siblings = super::siblings::sibling_member_ids(store, sender);
    let pending_sibling_requests = super::siblings::pending_incoming_sibling_count(store, sender);
    let Some(sender) = sender else {
        let acl = EffectiveAcl::local_superuser();
        return ok_json(&AclMe {
            local: true,
            petname: None,
            user: None,
            role: acl.role().to_string(),
            preset: acl.preset().to_string(),
            is_full_admin: true,
            policy: AclPolicy::default(),
            permissions: acl.effective_map(),
            permissions_any: acl.effective_any_map(),
            self_id,
            siblings,
            pending_sibling_requests,
        });
    };
    let (policy, acl) = FleetRegistry::load_from(store)
        .ok()
        .and_then(|registry| {
            registry
                .get(sender.petname)
                .map(|record| (record.acl.clone(), record.effective_acl()))
        })
        .unwrap_or_else(|| (AclPolicy::default(), EffectiveAcl::unknown_peer_fallback()));
    ok_json(&AclMe {
        local: false,
        petname: Some(sender.petname.to_string()),
        user: (!sender.user.is_empty()).then(|| sender.user.to_string()),
        role: acl.role().to_string(),
        preset: acl.preset().to_string(),
        is_full_admin: acl.is_full_admin(),
        policy,
        permissions: acl.effective_map(),
        permissions_any: acl.effective_any_map(),
        self_id,
        siblings,
        pending_sibling_requests,
    })
}
