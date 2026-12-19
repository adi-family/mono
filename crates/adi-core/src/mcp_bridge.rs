//! Provision the local MCP server daemon (`adi-mcpd`) in the existing per-user Hive supervisor.
//!
//! Mirrors [`crate::channels`]: the user Hive owns the `adi-mcpd` process and leased HTTP port on
//! `mcp.<domain>`, while the front door imports only its route definition.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use adi_config::{Config, Flavor};

const MODULE: &str = "mcp-bridge";
const CONFIG_FILE: &str = "hive.yaml";
const ROUTES_FILE: &str = "routes.yaml";

#[allow(dead_code)]
pub(crate) fn routes_path() -> PathBuf {
    Config::open().module(MODULE).raw_path(ROUTES_FILE)
}

/// Materialize `adi-mcpd` in Hive's configuration if the sibling binary is present.
///
/// # Errors
/// Returns an error string when configuration files cannot be read, parsed, or written.
pub fn ensure() -> Result<(), String> {
    let store = Config::open();
    crate::dashboards::Dashboards::new().ensure_config();
    let binary = crate::dns::sibling_binary("adi-mcpd", "ADI_MCPD_BIN");
    if !Path::new(&binary).exists() {
        return Ok(());
    }
    ensure_in(&store, Flavor::current(), &binary)
}

fn ensure_in(store: &Config, flavor: &Flavor, binary: &str) -> Result<(), String> {
    let module = store.module(MODULE);
    let path = module.raw_path(CONFIG_FILE);
    let old = read_optional(&path)?;
    let mut environment = BTreeMap::<String, String>::new();
    if let Some(raw) = old.as_deref() {
        let previous: serde_yaml_ng::Value =
            serde_yaml_ng::from_str(raw).map_err(|e| e.to_string())?;
        for key in [
            "ADI_MCP_ROUTER_URL",
            "ADI_MCP_LOCAL_TOKEN",
            "ADI_MCP_DEV_ALLOW_UNAUTH",
        ] {
            if let Some(value) =
                previous["services"]["server"]["environment"]["static"][key].as_str()
            {
                environment.insert(key.to_string(), value.to_string());
            }
        }
    }
    environment.extend(
        flavor
            .env()
            .into_iter()
            .map(|(key, value)| (key.to_string(), value)),
    );
    for key in [
        "ADI_MCP_ROUTER_URL",
        "ADI_MCP_LOCAL_TOKEN",
        "ADI_MCP_DEV_ALLOW_UNAUTH",
    ] {
        if let Ok(value) = std::env::var(key) {
            environment.insert(key.to_string(), value);
        }
    }

    let rendered = render(flavor, Some(binary), environment, crate::VERSION)?;
    if old.as_deref() != Some(&rendered) {
        module
            .write_raw(CONFIG_FILE, rendered.as_bytes())
            .map_err(|e| e.to_string())?;
    }

    let routes = render(flavor, None, BTreeMap::new(), crate::VERSION)?;
    let routes_path = module.raw_path(ROUTES_FILE);
    if read_optional(&routes_path)?.as_deref() != Some(&routes) {
        module
            .write_raw(ROUTES_FILE, routes.as_bytes())
            .map_err(|e| e.to_string())?;
    }

    for (target, import) in [
        (store.module("dashboards").raw_path(CONFIG_FILE), path),
        (crate::dns::front_door_in_use(store), routes_path),
    ] {
        if let Some(raw) = read_optional(&target)? {
            let updated = crate::channels::with_import(&raw, &import.to_string_lossy())?;
            if updated != raw {
                let parent = target.parent().ok_or("Hive config has no parent")?;
                let name = target
                    .file_name()
                    .and_then(|n| n.to_str())
                    .ok_or("invalid Hive config path")?;
                Config::with_root(parent)
                    .module("")
                    .write_raw(name, updated.as_bytes())
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

fn read_optional(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(raw) => Ok(Some(raw)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

fn render(
    flavor: &Flavor,
    binary: Option<&str>,
    mut environment: BTreeMap<String, String>,
    version: &str,
) -> Result<String, String> {
    let mut document = serde_json::json!({
        "version": "1",
        "services": {
            "server": {
                "proxy": { "host": format!("mcp.{}", flavor.domain) },
                "start": "always",
                "restart": "always"
            }
        }
    });
    if let Some(binary) = binary {
        environment.insert("ADI_MCPD_VERSION".to_string(), version.to_string());
        document["services"]["server"]["runner"] =
            serde_json::json!({ "script": { "run": shell_command(binary) } });
        document["services"]["server"]["environment"] =
            serde_json::json!({ "static": environment });
    }
    serde_yaml_ng::to_string(&document)
        .map(|yaml| {
            format!(
                "# Managed by adi-core: mcp-bridge/server gets its HTTP port from Hive.\n{yaml}"
            )
        })
        .map_err(|e| e.to_string())
}

#[cfg(not(windows))]
fn shell_command(binary: &str) -> String {
    format!("exec '{}'", binary.replace('\'', "'\\''"))
}

#[cfg(windows)]
fn shell_command(binary: &str) -> String {
    format!("\"{}\"", binary.replace('"', "\"\""))
}
