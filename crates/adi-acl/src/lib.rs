//! Comprehensive role- and rule-based access control (ACL) for ADI.
//!
//! This crate is the single source of truth for:
//! - The canonical permission catalog ([`catalog`]) — every capability across updates, apps,
//!   Hive, Marketplace, agents, projects, filesystem, knowledge, tasks, tools, databases, MCP,
//!   channels, triggers, workflows, LLMs, software, secrets, voice, ports, fleet, mesh, system,
//!   and settings.
//! - Built-in presets (`admin`, `operator`, `developer`, `member`, `viewer`, `minimal`).
//! - Per-peer and per-invite [`AclPolicy`] rules with deny-overrides-allow evaluation and
//!   optional `@<resource>` glob scoping ([`policy`]).
//! - Exhaustive HTTP REST, binary, WebSocket, and GraphQL route requirements ([`routes`]).

pub mod catalog;
pub mod policy;
pub mod routes;

pub use catalog::{
    AclCatalog, AclDomainInfo, AclPermissionInfo, AclPresetInfo, DOMAINS, DomainDef, PERMISSIONS,
    PRESETS, PermissionDef, PresetDef, RiskLevel, catalog, find_domain, find_permission,
    find_preset, perm,
};
pub use policy::{
    AclDecision, AclPolicy, AclRule, BaseRole, DecisionReason, EffectiveAcl, glob_matches,
    permission_pattern_matches, validate_permission_pattern,
};
pub use routes::{RouteRequirement, graphql_requirement, http_route_requirement};

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn catalog_has_unique_ids_and_valid_domains_and_presets() {
        let domain_ids: HashSet<&str> = DOMAINS.iter().map(|d| d.id).collect();
        assert_eq!(domain_ids.len(), DOMAINS.len(), "duplicate domain id");

        let mut perm_ids = HashSet::new();
        for p in PERMISSIONS {
            assert!(perm_ids.insert(p.id), "duplicate permission id {}", p.id);
            assert!(
                domain_ids.contains(p.domain),
                "permission {} references unknown domain {}",
                p.id,
                p.domain
            );
        }

        let mut preset_ids = HashSet::new();
        for preset in PRESETS {
            assert!(
                preset_ids.insert(preset.id),
                "duplicate preset id {}",
                preset.id
            );
            for rule in preset.rules {
                assert!(
                    AclRule::parse(rule).is_ok(),
                    "preset {} has invalid rule {rule:?}",
                    preset.id
                );
            }
        }
    }

    #[test]
    fn member_defaults_can_be_extended_with_updates_and_app_control() {
        let base_member = EffectiveAcl::for_peer(BaseRole::Member, &AclPolicy::default());
        assert!(!base_member.can(perm::UPDATE_RUN, None));
        assert!(!base_member.can(perm::UPDATE_READ, None));
        assert!(base_member.can(perm::APPS_LAUNCH, None));
        assert!(!base_member.can(perm::HIVE_CONTROL, None));
        assert!(!base_member.can(perm::MARKETPLACE_INSTALL, None));
        assert!(!base_member.can(perm::FLEET_PROXY, Some("studio")));

        let mut custom = AclPolicy::default();
        custom.add_allow("update:*").unwrap();
        custom.add_allow("hive:control@nosh/*").unwrap();
        custom.add_allow("marketplace:install@crm").unwrap();
        custom.add_deny("apps:launch@restricted-app").unwrap();

        let acl = EffectiveAcl::for_peer(BaseRole::Member, &custom);
        assert!(acl.can(perm::UPDATE_RUN, None));
        assert!(acl.can(perm::UPDATE_READ, None));
        assert!(acl.can(perm::HIVE_CONTROL, Some("nosh/web")));
        assert!(!acl.can(perm::HIVE_CONTROL, Some("other/web")));
        assert!(acl.can(perm::MARKETPLACE_INSTALL, Some("crm")));
        assert!(!acl.can(perm::MARKETPLACE_INSTALL, Some("other")));
        assert!(acl.can(perm::APPS_LAUNCH, Some("nosh")));
        assert!(!acl.can(perm::APPS_LAUNCH, Some("restricted-app")));
    }

    #[test]
    fn explicit_deny_overrides_admin_and_explicit_allow() {
        let mut policy = AclPolicy::default();
        policy.add_deny(perm::SECRETS_REVEAL).unwrap();
        policy.add_deny("system:*").unwrap();
        let restricted_admin = EffectiveAcl::for_peer(BaseRole::Admin, &policy);
        assert!(restricted_admin.can(perm::UPDATE_RUN, None));
        assert!(restricted_admin.can(perm::FLEET_MANAGE, None));
        assert!(!restricted_admin.can(perm::SECRETS_REVEAL, None));
        assert!(!restricted_admin.can(perm::SYSTEM_MANAGE, None));
        assert!(!restricted_admin.can(perm::SYSTEM_READ, None));
        assert!(!restricted_admin.is_full_admin());

        let mut conflict = AclPolicy {
            preset: Some("viewer".to_string()),
            allow: vec!["update:run".to_string()],
            deny: vec!["update:*".to_string()],
        };
        assert!(!EffectiveAcl::for_peer(BaseRole::Member, &conflict).can(perm::UPDATE_RUN, None));
        assert!(conflict.remove_rule("update:*"));
        assert!(EffectiveAcl::for_peer(BaseRole::Member, &conflict).can(perm::UPDATE_RUN, None));
    }

    #[test]
    fn operator_preset_grants_updates_and_apps_without_secrets_or_fleet_admin() {
        let policy = AclPolicy {
            preset: Some("operator".to_string()),
            ..AclPolicy::default()
        };
        let acl = EffectiveAcl::for_peer(BaseRole::Member, &policy);
        assert!(acl.can(perm::UPDATE_RUN, None));
        assert!(acl.can(perm::APPS_LAUNCH, None));
        assert!(acl.can(perm::APPS_MANAGE, None));
        assert!(acl.can(perm::HIVE_CONTROL, None));
        assert!(acl.can(perm::MARKETPLACE_INSTALL, None));
        assert!(acl.can(perm::SYSTEM_DIAGNOSE, None));
        assert!(!acl.can(perm::SECRETS_REVEAL, None));
        assert!(!acl.can(perm::SECRETS_MANAGE, None));
        assert!(!acl.can(perm::FLEET_MANAGE, None));
        assert!(!acl.can(perm::MESH_MANAGE, None));
    }

    #[test]
    fn unmapped_routes_fail_closed_for_non_admins() {
        let req = http_route_requirement("POST", "/api/brand-new-dangerous-route", b"{}", None);
        assert_eq!(req, RouteRequirement::Unmapped);

        let member = EffectiveAcl::for_peer(BaseRole::Member, &AclPolicy::default());
        assert!(req.check(&member).is_err());

        let admin = EffectiveAcl::for_peer(BaseRole::Admin, &AclPolicy::default());
        assert!(req.check(&admin).is_ok());

        let local = EffectiveAcl::local_superuser();
        assert!(req.check(&local).is_ok());
    }

    #[test]
    fn self_http_grant_uses_grant_self_or_apps_launch() {
        let body = br#"{"petname":"alice","grant":"http:nosh"}"#;
        let req = http_route_requirement("POST", "/api/fleet/grants/add", body, Some("alice"));
        let member = EffectiveAcl::for_peer(BaseRole::Member, &AclPolicy::default());
        assert!(req.check(&member).is_ok());

        let viewer = EffectiveAcl::for_peer(
            BaseRole::Member,
            &AclPolicy {
                preset: Some("viewer".to_string()),
                ..AclPolicy::default()
            },
        );
        assert!(req.check(&viewer).is_err());

        let viewer_with_app = EffectiveAcl::for_peer(
            BaseRole::Member,
            &AclPolicy {
                preset: Some("viewer".to_string()),
                allow: vec!["apps:launch@nosh".to_string()],
                deny: Vec::new(),
            },
        );
        assert!(req.check(&viewer_with_app).is_ok());

        // Granting someone else still requires fleet:manage.
        let other_body = br#"{"petname":"bob","grant":"http:nosh"}"#;
        let other_req =
            http_route_requirement("POST", "/api/fleet/grants/add", other_body, Some("alice"));
        assert!(other_req.check(&member).is_err());
    }

    #[test]
    fn glob_matching_handles_exact_prefix_suffix_and_middle() {
        assert!(glob_matches("*", "anything"));
        assert!(glob_matches("nosh", "nosh"));
        assert!(!glob_matches("nosh", "nosh2"));
        assert!(glob_matches("nosh*", "nosh-prod"));
        assert!(glob_matches("*-prod", "nosh-prod"));
        assert!(glob_matches("a*b*c", "axxxbyyyc"));
        assert!(!glob_matches("a*b*c", "axxxbyyy"));
    }
}
