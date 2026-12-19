//! This ADI installation's opaque node identifier for the MCP bridge, persisted once under
//! `~/.adi/mono/mcp-bridge/node_id`.

use crate::error::Result;

const MODULE: &str = "mcp-bridge";
const FILE_NAME: &str = "node_id";

/// Return this installation's stable MCP bridge node id, creating it on first use.
///
/// # Errors
/// Returns [`crate::Error::Config`] if the id cannot be read or persisted.
pub fn get_or_create(config: &adi_config::Config) -> Result<String> {
    let module = config.module(MODULE);
    if let Some(bytes) = module.read_raw(FILE_NAME)? {
        let id = String::from_utf8_lossy(&bytes).trim().to_string();
        if !id.is_empty() {
            return Ok(id);
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    module.write_raw(FILE_NAME, id.as_bytes())?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_id_is_minted_once_and_stable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let config = adi_config::Config::with_root(dir.path());
        let first = get_or_create(&config).expect("first");
        let second = get_or_create(&config).expect("second");
        assert!(!first.is_empty());
        assert_eq!(first, second);
    }
}
