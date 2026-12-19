//! Encrypted node-bridge token stored in `adi-secrets`' reserved scope so it is never injected
//! into an agent run's environment.

use adi_secrets::Secrets;

use crate::error::Result;

const SCOPE: &str = "mcp-bridge-nodes";
/// Must be a valid environment-variable identifier (`[A-Za-z_][A-Za-z0-9_]*`) per `adi-secrets`.
const KEY: &str = "MCP_ROUTER";

/// Save or replace the node's bridge token.
///
/// # Errors
/// Propagates storage/encryption failures from [`Secrets::set`].
pub fn save(secrets: &Secrets, token: &str) -> Result<()> {
    secrets.set(
        Some(SCOPE),
        KEY,
        token,
        Some("mcp-router node bridge token"),
    )?;
    Ok(())
}

/// Load the node's stored bridge token, if present.
///
/// # Errors
/// Propagates storage/decryption failures from [`Secrets::reveal`].
pub fn load(secrets: &Secrets) -> Result<Option<String>> {
    Ok(secrets.reveal(Some(SCOPE), KEY)?)
}

/// Delete the node's stored bridge token.
///
/// # Errors
/// Propagates removal errors from [`Secrets::remove`].
pub fn remove(secrets: &Secrets) -> Result<bool> {
    Ok(secrets.remove(Some(SCOPE), KEY)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_load_and_remove_round_trip() {
        let dir = tempfile::tempdir().expect("tempdir");
        let secrets = Secrets::with_config(adi_config::Config::with_root(dir.path()));
        assert_eq!(load(&secrets).expect("initial"), None);
        save(&secrets, "tok_live_123").expect("save");
        assert_eq!(load(&secrets).expect("load"), Some("tok_live_123".into()));
        assert!(remove(&secrets).expect("remove"));
        assert_eq!(load(&secrets).expect("after remove"), None);
    }
}
