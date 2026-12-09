//! `/api/software/*` — auto-detected and manually configured installed software on this machine.
//!
//! Backed by [`adi_config::software::SoftwareRegistry`], which every ADI crate can also query
//! directly (`resolve("claude-code")`, `snapshot()`, …).

use adi_config::Config;
use adi_config::software::{
    CustomCategory, InstallOrigin, ManualSoftware, ProbeResult, SoftwareCategory, SoftwareError,
    SoftwareInstall, SoftwareRegistry, SoftwareSnapshot,
};

use crate::types::{
    ProbeSoftwareRequest, SaveSoftwareRequest, SetSoftwareDefaultRequest, SoftwareCategoryDto,
    SoftwareInstallDto, SoftwareProbeDto, SoftwareRef, SoftwareStateDto,
};

use super::response::{FromBody, Response, error, ok_json};

/// `GET /api/software` — return the cached system snapshot merged with live manual entries and
/// defaults (instant when `<store>/software/cache.toml` exists), triggering a non-blocking
/// background rescan when the cache is older than [`adi_config::software::CACHE_STALE_SECS`].
#[must_use]
pub fn software(config: &Config) -> Response {
    let registry = SoftwareRegistry::with_config(config.clone());
    match registry.cached_snapshot() {
        Ok(snap) => {
            registry.refresh_cache_if_stale(snap.scanned_at);
            ok_json(&snapshot_dto(snap))
        }
        Err(err) => software_error(&err),
    }
}

/// `POST /api/software/rescan` — force a fresh system scan, update the cache, and return all
/// categories, auto-detected installations, manual entries, and resolved defaults.
#[must_use]
pub fn rescan_software(config: &Config) -> Response {
    let registry = SoftwareRegistry::with_config(config.clone());
    snapshot_response(&registry)
}

/// `POST /api/software/save` — create or update a manual installation, then return the fresh
/// snapshot.
#[must_use]
pub fn save_software(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, SaveSoftwareRequest);
    let registry = SoftwareRegistry::with_config(config.clone());
    let custom_category =
        if req.category_name.trim().is_empty() && req.category_description.trim().is_empty() {
            None
        } else {
            Some(CustomCategory {
                slug: req.category.clone(),
                name: req.category_name,
                description: req.category_description,
            })
        };
    let entry = ManualSoftware {
        id: req.id,
        category: req.category,
        label: req.label,
        path: req.path,
        args: req.args,
        env: req.env,
        version_args: req.version_args,
        notes: req.notes,
        created_at: 0,
        updated_at: 0,
    };
    if let Err(err) = registry.save_manual(entry, custom_category, req.set_default) {
        return software_error(&err);
    }
    cached_snapshot_response(&registry)
}

/// `POST /api/software/delete` — remove a manual installation by id, then return the updated
/// snapshot from cache + live config.
#[must_use]
pub fn delete_software(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, SoftwareRef);
    let registry = SoftwareRegistry::with_config(config.clone());
    match registry.delete_manual(&req.id) {
        Ok(true) => cached_snapshot_response(&registry),
        Ok(false) => error(
            404,
            &format!("no manual installation named {}", req.id.trim()),
        ),
        Err(err) => software_error(&err),
    }
}

/// `POST /api/software/default` — choose or clear the preferred installation for a category, then
/// return the updated snapshot from cache + live config.
#[must_use]
pub fn set_software_default(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, SetSoftwareDefaultRequest);
    let registry = SoftwareRegistry::with_config(config.clone());
    if let Err(err) = registry.set_default(&req.category, req.id.as_deref()) {
        return software_error(&err);
    }
    cached_snapshot_response(&registry)
}

/// `POST /api/software/probe` — check whether a path exists, is executable, and report its
/// version output. Always returns 200 with the probe verdict inside.
#[must_use]
pub fn probe_software(config: &Config, body: &[u8]) -> Response {
    let req = require!(body, ProbeSoftwareRequest);
    let registry = SoftwareRegistry::with_config(config.clone());
    let probed = registry.probe_path(&req.path, &req.version_args);
    ok_json(&probe_dto(probed))
}

fn snapshot_response(registry: &SoftwareRegistry) -> Response {
    match registry.snapshot() {
        Ok(snap) => ok_json(&snapshot_dto(snap)),
        Err(err) => software_error(&err),
    }
}

fn cached_snapshot_response(registry: &SoftwareRegistry) -> Response {
    match registry.cached_snapshot() {
        Ok(snap) => ok_json(&snapshot_dto(snap)),
        Err(err) => software_error(&err),
    }
}

fn software_error(err: &SoftwareError) -> Response {
    match err {
        SoftwareError::Invalid(msg) => error(400, msg),
        SoftwareError::Config(cfg) => error(500, &cfg.to_string()),
    }
}

fn snapshot_dto(snap: SoftwareSnapshot) -> SoftwareStateDto {
    SoftwareStateDto {
        categories: snap.categories.into_iter().map(category_dto).collect(),
        installs: snap.installs.into_iter().map(install_dto).collect(),
        scanned_at: snap.scanned_at,
    }
}

fn category_dto(cat: SoftwareCategory) -> SoftwareCategoryDto {
    SoftwareCategoryDto {
        slug: cat.slug,
        name: cat.name,
        group: cat.group,
        description: cat.description,
        binaries: cat.binaries,
        builtin: cat.builtin,
        default_id: cat.default_id,
    }
}

fn install_dto(inst: SoftwareInstall) -> SoftwareInstallDto {
    SoftwareInstallDto {
        id: inst.id,
        category: inst.category,
        label: inst.label,
        path: inst.path,
        resolved_path: inst.resolved_path,
        source: inst.source,
        origin: match inst.origin {
            InstallOrigin::Detected => "detected".to_string(),
            InstallOrigin::Manual => "manual".to_string(),
        },
        version: inst.version,
        available: inst.available,
        is_default: inst.is_default,
        args: inst.args,
        env: inst.env,
        version_args: inst.version_args,
        notes: inst.notes,
    }
}

fn probe_dto(probe: ProbeResult) -> SoftwareProbeDto {
    SoftwareProbeDto {
        path: probe.path,
        expanded_path: probe.expanded_path,
        exists: probe.exists,
        executable: probe.executable,
        resolved_path: probe.resolved_path,
        source: probe.source,
        version: probe.version,
        error: probe.error,
    }
}

impl FromBody for SaveSoftwareRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"category\": \"claude-code\", \"path\": \"/path/to/bin\", … }";

    fn is_complete(&self) -> bool {
        !self.category.trim().is_empty() && !self.path.trim().is_empty()
    }
}

impl FromBody for SoftwareRef {
    const EXPECTED: &'static str = "expected JSON body { \"id\": \"…\" }";

    fn is_complete(&self) -> bool {
        !self.id.trim().is_empty()
    }
}

impl FromBody for SetSoftwareDefaultRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"category\": \"claude-code\", \"id\"?: \"…\" }";

    fn is_complete(&self) -> bool {
        !self.category.trim().is_empty()
    }
}

impl FromBody for ProbeSoftwareRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"path\": \"/path/to/bin\", \"version_args\"?: [\"--version\"] }";

    fn is_complete(&self) -> bool {
        !self.path.trim().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn scratch() -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-webapp-api-software-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Config::with_root(root)
    }

    #[test]
    fn manual_software_round_trips_through_api_handlers() {
        let cfg = scratch();
        let res = save_software(
            &cfg,
            json!({
                "category": "custom-cli",
                "category_name": "Custom CLI",
                "label": "My wrapper",
                "path": "/bin/sh",
                "args": ["-c"],
                "env": {"FOO": "bar"},
                "set_default": true
            })
            .to_string()
            .as_bytes(),
        );
        assert_eq!(res.status, 200, "{}", res.body);
        let parsed: Value = serde_json::from_str(&res.body).unwrap();
        let entry = parsed["installs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["category"] == "custom-cli")
            .expect("custom-cli entry present");
        let id = entry["id"].as_str().unwrap().to_string();
        assert_eq!(entry["origin"], "manual");
        assert_eq!(entry["is_default"], true);
        assert_eq!(entry["label"], "My wrapper");

        let probe = probe_software(
            &cfg,
            br#"{"path":"/bin/sh","version_args":["-c","echo 1.2.3"]}"#,
        );
        assert_eq!(probe.status, 200, "{}", probe.body);
        let probed: Value = serde_json::from_str(&probe.body).unwrap();
        assert_eq!(probed["exists"], true);
        assert_eq!(probed["executable"], true);

        let cleared = set_software_default(&cfg, br#"{"category":"custom-cli","id":null}"#);
        assert_eq!(cleared.status, 200, "{}", cleared.body);

        let del = delete_software(&cfg, json!({ "id": id }).to_string().as_bytes());
        assert_eq!(del.status, 200, "{}", del.body);
        assert_eq!(
            delete_software(&cfg, json!({ "id": id }).to_string().as_bytes()).status,
            404
        );
    }

    #[test]
    fn missing_fields_return_400() {
        let cfg = scratch();
        assert_eq!(
            save_software(&cfg, br#"{"category":"","path":""}"#).status,
            400
        );
        assert_eq!(delete_software(&cfg, br#"{"id":""}"#).status, 400);
        assert_eq!(
            set_software_default(&cfg, br#"{"category":""}"#).status,
            400
        );
        assert_eq!(probe_software(&cfg, br#"{"path":""}"#).status, 400);
    }
}
