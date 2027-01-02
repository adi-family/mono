//! Sibling account resolution and self-service 2-machine confirmation endpoints
//! (`/api/siblings`, `/api/siblings/request`, `/api/siblings/confirm`, `/api/siblings/cancel`,
//! `/api/siblings/unlink`).
//!
//! Two machines on a server become siblings only after both confirm: machine A initiates a
//! request to machine B, and machine B confirms (or sends the reverse request, which confirms
//! immediately). Once confirmed, both machines share their `me` scope across chats, awaits,
//! unread read state, custom chat rooms, and notifications while keeping per-machine config
//! (grants, ACL, credentials, sidebar config) separate.

use adi_agents::launcher::OwnedHumanCaller;
use adi_config::Config;
use adi_db::Db;
use adi_mesh::activity;
use adi_mesh::fleet::{FleetRegistry, LOCAL_SIBLING_ID, SiblingRequest};

use crate::types::{
    SiblingCancelInput, SiblingCandidateDto, SiblingConfirmInput, SiblingRequestDto,
    SiblingRequestInput, SiblingUnlinkInput, SiblingsMe,
};

use super::agents::{FleetSender, asking_user, caller_machine};
use super::response::{Response, error, ok_json};

/// Member id of the current caller in the fleet sibling graph (`"local"` or fleet petname).
#[must_use]
pub fn caller_member_id(sender: Option<FleetSender<'_>>) -> String {
    match sender {
        Some(s) => {
            let trimmed = s.petname.trim();
            if trimmed.is_empty() {
                LOCAL_SIBLING_ID.to_string()
            } else {
                trimmed.to_string()
            }
        }
        None => LOCAL_SIBLING_ID.to_string(),
    }
}

/// All confirmed member ids in the caller's sibling group (always includes the caller itself).
#[must_use]
pub fn sibling_member_ids(config: &Config, sender: Option<FleetSender<'_>>) -> Vec<String> {
    let self_id = caller_member_id(sender);
    FleetRegistry::load_from(config)
        .map(|reg| reg.siblings_of(&self_id))
        .unwrap_or_else(|_| vec![self_id])
}

/// Canonical shared viewer id for the caller's sibling group (`"local"` when local is in the
/// group, else the first sorted petname). Used for shared read state so reading on one sibling
/// machine marks the conversation read on all sibling machines.
#[must_use]
pub fn canonical_sibling_viewer_id(config: &Config, sender: Option<FleetSender<'_>>) -> String {
    let self_id = caller_member_id(sender);
    FleetRegistry::load_from(config)
        .map(|reg| reg.canonical_sibling_id(&self_id))
        .unwrap_or(self_id)
}

/// Whether the caller IS the local machine owner or is confirmed as a sibling of `"local"`.
#[must_use]
pub fn caller_has_local_sibling(config: &Config, sender: Option<FleetSender<'_>>) -> bool {
    sender.is_none()
        || sibling_member_ids(config, sender)
            .iter()
            .any(|id| id == LOCAL_SIBLING_ID)
}

/// Build the full list of [`OwnedHumanCaller`] identities belonging to the caller and all of
/// their confirmed siblings (`me + sibling deviceIds`).
#[must_use]
pub fn sibling_human_callers(
    config: &Config,
    sender: Option<FleetSender<'_>>,
) -> Vec<OwnedHumanCaller> {
    let self_id = caller_member_id(sender);
    let own_machine = caller_machine(config, sender);
    let own_caller = OwnedHumanCaller {
        is_remote: sender.is_some(),
        user: asking_user(sender).map(ToString::to_string),
        machine: own_machine,
    };

    let mut callers = vec![own_caller];
    let Ok(registry) = FleetRegistry::load_from(config) else {
        return callers;
    };
    let members = registry.siblings_of(&self_id);
    if members.len() <= 1 {
        return callers;
    }

    let local_nick = adi_mesh::node::nickname_in(config);
    let local_machine = (!local_nick.trim().is_empty()).then(|| local_nick.trim().to_string());

    for member in members {
        if member == self_id {
            continue;
        }
        let next = if member == LOCAL_SIBLING_ID {
            OwnedHumanCaller {
                is_remote: false,
                user: None,
                machine: local_machine.clone(),
            }
        } else if let Some(record) = registry.get(&member) {
            let user = record.auth.user.trim();
            OwnedHumanCaller {
                is_remote: true,
                user: (!user.is_empty()).then(|| user.to_string()),
                machine: Some(member),
            }
        } else {
            continue;
        };
        if !callers.contains(&next) {
            callers.push(next);
        }
    }
    callers
}

/// Count pending incoming sibling requests awaiting confirmation by `sender` (or its confirmed
/// siblings).
#[must_use]
pub fn pending_incoming_sibling_count(config: &Config, sender: Option<FleetSender<'_>>) -> usize {
    let Ok(registry) = FleetRegistry::load_from(config) else {
        return 0;
    };
    let self_id = caller_member_id(sender);
    let my_group = registry.siblings_of(&self_id);
    registry
        .sibling_requests
        .iter()
        .filter(|req| {
            my_group.iter().any(|m| m == &req.to) && !my_group.iter().any(|m| m == &req.from)
        })
        .count()
}

pub(crate) fn sibling_request_dto(req: &SiblingRequest) -> SiblingRequestDto {
    SiblingRequestDto {
        from: req.from.clone(),
        to: req.to.clone(),
        created_at: req.created_at,
    }
}

fn build_siblings_me(
    config: &Config,
    sender: Option<FleetSender<'_>>,
) -> Result<SiblingsMe, String> {
    let registry =
        FleetRegistry::load_from(config).map_err(|e| format!("reading fleet registry: {e}"))?;
    let self_id = caller_member_id(sender);
    let local_nickname = adi_mesh::node::nickname_in(config);
    let siblings = registry.siblings_of(&self_id);

    let incoming: Vec<SiblingRequestDto> = registry
        .sibling_requests
        .iter()
        .filter(|req| {
            siblings.iter().any(|m| m == &req.to) && !siblings.iter().any(|m| m == &req.from)
        })
        .map(sibling_request_dto)
        .collect();
    let outgoing: Vec<SiblingRequestDto> = registry
        .sibling_requests
        .iter()
        .filter(|req| {
            siblings.iter().any(|m| m == &req.from) && !siblings.iter().any(|m| m == &req.to)
        })
        .map(sibling_request_dto)
        .collect();

    let db = Db::with_config(config.clone());
    let seen = activity::last_seen_all(&db);
    let now = adi_config::now_unix();

    let mut candidates = Vec::new();
    if !siblings.iter().any(|m| m == LOCAL_SIBLING_ID) {
        let label = if local_nickname.trim().is_empty() {
            "This machine".to_string()
        } else {
            local_nickname.clone()
        };
        candidates.push(SiblingCandidateDto {
            id: LOCAL_SIBLING_ID.to_string(),
            label,
            is_local: true,
            active: true,
        });
    }
    for (petname, record) in &registry.nodes {
        if siblings.iter().any(|m| m == petname) {
            continue;
        }
        let active = seen
            .get(&record.nickname)
            .copied()
            .is_some_and(|s| activity::is_active(s, now));
        let label = if record.nickname.trim().is_empty() {
            petname.clone()
        } else {
            record.nickname.clone()
        };
        candidates.push(SiblingCandidateDto {
            id: petname.clone(),
            label,
            is_local: false,
            active,
        });
    }

    let can_read_fleet =
        super::acl::resolve_caller_acl(config, sender).can(adi_acl::perm::FLEET_READ, None);
    let groups = if can_read_fleet {
        registry.normalized_siblings()
    } else if siblings.len() >= 2 {
        vec![siblings.clone()]
    } else {
        Vec::new()
    };

    Ok(SiblingsMe {
        self_id,
        local_nickname,
        siblings,
        outgoing,
        incoming,
        candidates,
        groups,
    })
}

/// `GET /api/siblings` — caller's confirmed sibling group, incoming/outgoing confirmation
/// requests, and available machines to link with.
#[must_use]
pub fn siblings_me(config: &Config, sender: Option<FleetSender<'_>>) -> Response {
    match build_siblings_me(config, sender) {
        Ok(state) => ok_json(&state),
        Err(e) => error(500, &e),
    }
}

/// `POST /api/siblings/request` — initiate a sibling link request from the caller to `target`.
/// Confirms immediately if `target` already requested the caller.
#[must_use]
pub fn siblings_request(config: &Config, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let input: SiblingRequestInput = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => return error(400, &format!("invalid request body: {e}")),
    };
    let target = input.target.trim();
    if target.is_empty() {
        return error(400, "target is required");
    }
    let self_id = caller_member_id(sender);
    let mut registry = match FleetRegistry::load_from(config) {
        Ok(reg) => reg,
        Err(e) => return error(500, &format!("reading fleet registry: {e}")),
    };
    if let Err(e) = registry.request_sibling(&self_id, target) {
        return error(400, &e.to_string());
    }
    if let Err(e) = registry.save_to(config) {
        return error(500, &format!("saving fleet registry: {e}"));
    }
    siblings_me(config, sender)
}

/// `POST /api/siblings/confirm` — confirm an incoming sibling link request from `from`.
#[must_use]
pub fn siblings_confirm(config: &Config, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let input: SiblingConfirmInput = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => return error(400, &format!("invalid request body: {e}")),
    };
    let from = input.from.trim();
    if from.is_empty() {
        return error(400, "from is required");
    }
    let self_id = caller_member_id(sender);
    let mut registry = match FleetRegistry::load_from(config) {
        Ok(reg) => reg,
        Err(e) => return error(500, &format!("reading fleet registry: {e}")),
    };
    if let Err(e) = registry.confirm_sibling(&self_id, from) {
        return error(400, &e.to_string());
    }
    if let Err(e) = registry.save_to(config) {
        return error(500, &format!("saving fleet registry: {e}"));
    }
    siblings_me(config, sender)
}

/// `POST /api/siblings/cancel` — cancel an outgoing request or decline an incoming request.
#[must_use]
pub fn siblings_cancel(config: &Config, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let input: SiblingCancelInput = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => return error(400, &format!("invalid request body: {e}")),
    };
    let other = input.other.trim();
    if other.is_empty() {
        return error(400, "other is required");
    }
    let self_id = caller_member_id(sender);
    let mut registry = match FleetRegistry::load_from(config) {
        Ok(reg) => reg,
        Err(e) => return error(500, &format!("reading fleet registry: {e}")),
    };
    if registry.cancel_sibling_request(&self_id, other)
        && let Err(e) = registry.save_to(config)
    {
        return error(500, &format!("saving fleet registry: {e}"));
    }
    siblings_me(config, sender)
}

/// `POST /api/siblings/unlink` — remove the caller (or a member of its own sibling group, or any
/// member if caller holds `fleet:manage`) from its confirmed sibling group.
#[must_use]
pub fn siblings_unlink(config: &Config, body: &[u8], sender: Option<FleetSender<'_>>) -> Response {
    let input: SiblingUnlinkInput = if body.iter().all(u8::is_ascii_whitespace) {
        SiblingUnlinkInput { member: None }
    } else {
        match serde_json::from_slice(body) {
            Ok(v) => v,
            Err(e) => return error(400, &format!("invalid request body: {e}")),
        }
    };
    let self_id = caller_member_id(sender);
    let target = input
        .member
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&self_id)
        .to_string();

    let mut registry = match FleetRegistry::load_from(config) {
        Ok(reg) => reg,
        Err(e) => return error(500, &format!("reading fleet registry: {e}")),
    };
    let in_own_group = registry.siblings_of(&self_id).iter().any(|m| m == &target);
    let can_manage_fleet =
        super::acl::resolve_caller_acl(config, sender).can(adi_acl::perm::FLEET_MANAGE, None);
    if !in_own_group && !can_manage_fleet {
        return error(403, "you can only unlink members of your own sibling group");
    }
    if registry.unlink_sibling(&target)
        && let Err(e) = registry.save_to(config)
    {
        return error(500, &format!("saving fleet registry: {e}"));
    }
    siblings_me(config, sender)
}

#[cfg(test)]
mod tests {
    use adi_mesh::fleet::{NodeRecord, Role};

    use super::*;

    fn scratch(label: &str) -> Config {
        let dir = std::env::temp_dir().join(format!(
            "adi-siblings-handler-{label}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&dir);
        Config::with_root(dir)
    }

    fn seed_peer(config: &Config, petname: &str, user: &str, role: Role) {
        let mut reg = FleetRegistry::load_from(config).expect("load");
        let mut rec = NodeRecord {
            key: format!("key-{petname}"),
            nickname: petname.to_string(),
            role,
            ..NodeRecord::default()
        };
        rec.set_password(user, "secret");
        reg.nodes.insert(petname.to_string(), rec);
        reg.save_to(config).expect("save");
    }

    #[test]
    fn two_machine_confirmation_works_for_member_peers_and_expands_human_callers() {
        let config = scratch("member-confirm");
        seed_peer(&config, "iphone", "local-iphone", Role::Member);
        seed_peer(&config, "stranger", "bob", Role::Member);

        let iphone = FleetSender {
            petname: "iphone",
            nickname: "iphone",
            user: "local-iphone",
        };
        let stranger = FleetSender {
            petname: "stranger",
            nickname: "stranger",
            user: "bob",
        };

        // 1. Local requests iphone -> pending; iphone sees incoming, stranger does not.
        let r1 = siblings_request(&config, br#"{"target":"iphone"}"#, None);
        assert_eq!(r1.status, 200, "{}", r1.body);
        let local_view: SiblingsMe = serde_json::from_str(&r1.body).expect("json");
        assert_eq!(local_view.siblings, vec!["local"]);
        assert_eq!(local_view.outgoing.len(), 1);
        assert_eq!(local_view.outgoing[0].to, "iphone");

        let iphone_before: SiblingsMe =
            serde_json::from_str(&siblings_me(&config, Some(iphone)).body).expect("json");
        assert_eq!(iphone_before.incoming.len(), 1);
        assert_eq!(iphone_before.incoming[0].from, "local");
        assert_eq!(iphone_before.siblings, vec!["iphone"]);

        // Stranger cannot confirm iphone's request.
        let bad = siblings_confirm(&config, br#"{"from":"local"}"#, Some(stranger));
        assert_eq!(bad.status, 400);

        // 2. iPhone confirms -> both machines now have sibling group ["local", "iphone"].
        let r2 = siblings_confirm(&config, br#"{"from":"local"}"#, Some(iphone));
        assert_eq!(r2.status, 200, "{}", r2.body);
        let iphone_after: SiblingsMe = serde_json::from_str(&r2.body).expect("json");
        assert_eq!(iphone_after.siblings, vec!["local", "iphone"]);
        assert!(iphone_after.incoming.is_empty());

        let local_after: SiblingsMe =
            serde_json::from_str(&siblings_me(&config, None).body).expect("json");
        assert_eq!(local_after.siblings, vec!["local", "iphone"]);
        assert!(local_after.outgoing.is_empty());

        // 3. Both callers resolve the combined HumanCaller list (local + iphone).
        let from_local = sibling_human_callers(&config, None);
        let from_iphone = sibling_human_callers(&config, Some(iphone));
        assert_eq!(from_local.len(), 2);
        assert_eq!(from_iphone.len(), 2);
        assert!(from_local.iter().any(|c| !c.is_remote));
        assert!(
            from_local
                .iter()
                .any(|c| c.is_remote && c.machine.as_deref() == Some("iphone"))
        );
        assert!(from_iphone.iter().any(|c| !c.is_remote));
        assert!(
            from_iphone
                .iter()
                .any(|c| c.is_remote && c.machine.as_deref() == Some("iphone"))
        );

        // Stranger cannot unlink iphone.
        let forbid = siblings_unlink(&config, br#"{"member":"iphone"}"#, Some(stranger));
        assert_eq!(forbid.status, 403);

        // iPhone can unlink itself.
        let unlinked = siblings_unlink(&config, br#"{}"#, Some(iphone));
        assert_eq!(unlinked.status, 200);
        let after_unlink: SiblingsMe = serde_json::from_str(&unlinked.body).expect("json");
        assert_eq!(after_unlink.siblings, vec!["iphone"]);

        let _ = std::fs::remove_dir_all(config.root());
    }

    #[test]
    fn confirmed_siblings_see_each_others_me_chats_rooms_and_shared_read_state() {
        use adi_agents::{Agents, Backend};

        let config = scratch("e2e-sync");
        seed_peer(&config, "machine-a", "adi", Role::Member);
        seed_peer(&config, "machine-b", "local-iphone", Role::Member);
        seed_peer(&config, "machine-c", "other", Role::Member);

        let a = FleetSender {
            petname: "machine-a",
            nickname: "machine-a",
            user: "adi",
        };
        let b = FleetSender {
            petname: "machine-b",
            nickname: "machine-b",
            user: "local-iphone",
        };
        let c = FleetSender {
            petname: "machine-c",
            nickname: "machine-c",
            user: "other",
        };

        let agents = Agents::with_config(config.clone());
        let saved = crate::handlers::save_agent(
            &agents,
            br#"{"name":"helper","backend":"harness:adi"}"#,
            None,
        );
        assert_eq!(saved.status, 200, "{}", saved.body);

        let sessions = agents.sessions();
        let run_a = sessions
            .create_as(
                "helper",
                Backend::from("harness:adi"),
                None,
                "/tmp",
                "hi from a",
                "human:adi@machine-a",
            )
            .expect("session a");
        let run_b = sessions
            .create_as(
                "helper",
                Backend::from("harness:adi"),
                None,
                "/tmp",
                "hi from b",
                "human:local-iphone@machine-b",
            )
            .expect("session b");
        let run_c = sessions
            .create_as(
                "helper",
                Backend::from("harness:adi"),
                None,
                "/tmp",
                "hi from c",
                "human:other@machine-c",
            )
            .expect("session c");

        let stored = agents.list().expect("list");
        let ids_for = |sender: Option<FleetSender<'_>>| -> Vec<String> {
            let mut ids: Vec<String> = crate::handlers::active_thread_runs_among(
                &agents,
                &stored,
                0,
                Some(false),
                Some(crate::handlers::RunFilter::Me),
                Some(50),
                None,
                Some(50),
                sender,
            )
            .rows
            .into_iter()
            .map(|row| row.run.run_id)
            .collect();
            ids.sort();
            ids
        };

        let mut ab_expected = vec![run_a.id.clone(), run_b.id.clone()];
        ab_expected.sort();

        // Before confirmation: isolated per machine.
        assert_eq!(ids_for(Some(a)), vec![run_a.id.clone()]);
        assert_eq!(ids_for(Some(b)), vec![run_b.id.clone()]);
        assert_eq!(ids_for(Some(c)), vec![run_c.id.clone()]);

        // Request from A -> still isolated until B confirms.
        assert_eq!(
            siblings_request(&config, br#"{"target":"machine-b"}"#, Some(a)).status,
            200
        );
        assert_eq!(ids_for(Some(a)), vec![run_a.id.clone()]);
        assert_eq!(ids_for(Some(b)), vec![run_b.id.clone()]);

        // B confirms -> BOTH A and B see run-a + run-b; C still sees only run-c.
        assert_eq!(
            siblings_confirm(&config, br#"{"from":"machine-a"}"#, Some(b)).status,
            200
        );
        assert_eq!(ids_for(Some(a)), ab_expected);
        assert_eq!(ids_for(Some(b)), ab_expected);
        assert_eq!(ids_for(Some(c)), vec![run_c.id.clone()]);

        // Room access: a room with only machine-a as User participant is accessible by sibling B, not C.
        let room = crate::types::CustomChatRoom {
            id: "room-1".to_string(),
            title: "Team".to_string(),
            participants: vec![crate::types::CustomChatParticipant {
                kind: crate::types::CustomChatParticipantKind::User,
                id: "machine-a".to_string(),
                source: None,
                label: "Machine A".to_string(),
            }],
            messages: Vec::new(),
            agent_links: Vec::new(),
            hidden: false,
            escalation_id: None,
            created_at: 1,
            updated_at: 1,
        };
        assert!(crate::handlers::custom_chat_sender_allowed(
            &config,
            &room,
            Some(a)
        ));
        assert!(crate::handlers::custom_chat_sender_allowed(
            &config,
            &room,
            Some(b)
        ));
        assert!(!crate::handlers::custom_chat_sender_allowed(
            &config,
            &room,
            Some(c)
        ));

        let _ = std::fs::remove_dir_all(config.root());
    }
}
