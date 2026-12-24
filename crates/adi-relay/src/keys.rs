//! This node's own relay identity: an ed25519 signing key and an
//! X25519 sealing key, two independent 32-byte raw files under this shared store's own `relay`
//! module dir — a sibling of `mesh/`, deliberately not inside it, because this relationship has
//! nothing to do with mesh/fleet identity. **Never through `adi-secrets`**: these are node
//! identity material, the same shape `adi-mesh::identity`/`devicekey` already are, not a value a
//! run resolves into its environment.
//!
//! The only function in this crate that touches the shared store at all is [`load_or_create`]
//! (and [`load_or_create_in`]) — `adi-relay-server` depends on this crate for [`crate::openssh`],
//! [`crate::sign::verify`], and [`crate::seal::seal`], and calls none of these.

use adi_config::Config;
use anyhow::Context as _;
use ed25519_dalek::SigningKey;
use x25519_dalek::{PublicKey, StaticSecret};

/// The shared-store module this crate owns: `~/.adi/mono/relay/`.
pub const MODULE: &str = "relay";

const SIGNING_KEY_FILE: &str = "signing.key";
const SEALING_KEY_FILE: &str = "sealing.key";

/// This node's two relay keys, loaded together because every relay-backed trigger on the node
/// shares the one pair: one pair per node, not per trigger — the relay tells triggers apart by
/// `endpoint_id`, not by key.
pub struct RelayIdentity {
    pub signing: SigningKey,
    pub sealing: StaticSecret,
}

/// Neither key type implements `Debug` (secret material never should) — print only what's safe
/// to print: the rendered public signing key.
impl std::fmt::Debug for RelayIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayIdentity")
            .field("signing_public", &self.public_key_line())
            .finish_non_exhaustive()
    }
}

impl RelayIdentity {
    /// This node's OpenSSH-rendered public signing key — what every signed request's
    /// `X-Relay-Key` header carries and the panel's "copy public key" button shows.
    #[must_use]
    pub fn public_key_line(&self) -> String {
        crate::openssh::encode(&self.signing.verifying_key())
    }

    /// This node's public sealing key, raw 32 bytes — what `register`'s body sends as
    /// `sealing_key`, base64-encoded by the caller, not here.
    #[must_use]
    pub fn sealing_public(&self) -> [u8; 32] {
        *PublicKey::from(&self.sealing).as_bytes()
    }
}

/// Load this node's relay keys, generating and saving a fresh pair on first use — the same
/// `load_or_create` shape `adi-mesh::identity`/`devicekey` already use, and deliberately not
/// sharing their implementation: conflating this with the mesh identity key would make "can
/// prove this request came from the node" and "can read this node's inbox" one capability,
/// which is exactly the mistake to avoid.
///
/// However many callers find no keys at the same moment, in this process or another, they all
/// return the same pair.
///
/// # Errors
/// Fails if either key file exists but is not exactly 32 bytes, if it is a link to a file that is
/// missing, or on any store I/O error.
pub fn load_or_create() -> anyhow::Result<RelayIdentity> {
    load_or_create_in(&Config::open())
}

/// [`load_or_create`] against an explicit store — for tests and alternate installs.
///
/// # Errors
/// Fails if either key file exists but is not exactly 32 bytes, if it is a link to a file that is
/// missing, or on any store I/O error.
pub fn load_or_create_in(store: &Config) -> anyhow::Result<RelayIdentity> {
    let module = store.module(MODULE);
    // Not a `context`: callers print the error with `{}`, which shows the outermost context only,
    // and the reason would stay hidden behind the name of the key.
    let load = |file, key| {
        load_or_create_32(&module, file).map_err(|e| anyhow::anyhow!("the relay {key} key: {e}"))
    };
    let signing = load(SIGNING_KEY_FILE, "signing")?;
    let sealing = load(SEALING_KEY_FILE, "sealing")?;
    Ok(RelayIdentity {
        signing: SigningKey::from_bytes(&signing),
        sealing: StaticSecret::from(sealing),
    })
}

fn load_or_create_32(module: &adi_config::Module, file: &str) -> anyhow::Result<[u8; 32]> {
    if let Some(key) = load_32(module, file)? {
        return Ok(key);
    }
    let key = generate_32();
    if module.create_raw(file, &key)? {
        return Ok(key);
    }
    // Another first user created the file since the read above, and the node's key is theirs.
    load_32(module, file)?.with_context(|| {
        format!(
            "there is no key in {}: it is empty, or a link to a file that is missing",
            module.raw_path(file).display()
        )
    })
}

/// The key in `file`, or `None` when there is no such file or, as [`create_raw`] can leave it for
/// a moment, nothing in it yet.
///
/// [`create_raw`]: adi_config::Module::create_raw
fn load_32(module: &adi_config::Module, file: &str) -> anyhow::Result<Option<[u8; 32]>> {
    let Some(bytes) = module.read_raw(file)?.filter(|bytes| !bytes.is_empty()) else {
        return Ok(None);
    };
    let key = bytes.as_slice().try_into().map_err(|_| {
        anyhow::anyhow!(
            "key at {} is {} bytes, expected 32",
            module.raw_path(file).display(),
            bytes.len()
        )
    })?;
    Ok(Some(key))
}

/// A fresh 256-bit key from the OS CSPRNG — the same primitive `adi-mesh::devicekey` uses, kept
/// as a one-line duplicate rather than a new cross-crate dependency.
fn generate_32() -> [u8; 32] {
    use rand::TryRng as _;
    let mut bytes = [0u8; 32];
    rand::rngs::SysRng
        .try_fill_bytes(&mut bytes)
        .expect("the OS random source is unavailable");
    bytes
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;

    use super::*;

    fn scratch(tag: &str) -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-relay-keys-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Config::with_root(root)
    }

    #[test]
    fn a_fresh_store_mints_a_pair_and_persists_it() {
        let store = scratch("fresh");
        let first = load_or_create_in(&store).expect("mint");
        let second = load_or_create_in(&store).expect("reload");
        assert_eq!(first.signing.to_bytes(), second.signing.to_bytes());
        assert_eq!(first.sealing.to_bytes(), second.sealing.to_bytes());
    }

    /// The first boot of a panel: the webhook poller's task and the OAuth flow registry both load
    /// the pair, and neither finds one.
    #[test]
    fn first_users_at_the_same_moment_all_hold_the_pair_on_disk() {
        const USERS: usize = 8;
        for round in 0..10 {
            let store = scratch(&format!("together-{round}"));
            let start = std::sync::Barrier::new(USERS);
            let loaded: Vec<RelayIdentity> = std::thread::scope(|scope| {
                let users: Vec<_> = (0..USERS)
                    .map(|_| {
                        scope.spawn(|| {
                            start.wait();
                            load_or_create_in(&store).expect("load or create")
                        })
                    })
                    .collect();
                users
                    .into_iter()
                    .map(|user| user.join().expect("a first user"))
                    .collect()
            });
            let on_disk = load_or_create_in(&store).expect("reload");
            let strays = loaded
                .iter()
                .filter(|id| {
                    id.signing.to_bytes() != on_disk.signing.to_bytes()
                        || id.sealing.to_bytes() != on_disk.sealing.to_bytes()
                })
                .count();
            assert_eq!(
                strays, 0,
                "round {round}: {strays} of {USERS} first users hold a key the store does not"
            );
            let _ = std::fs::remove_dir_all(store.root());
        }
    }

    /// Where there are no hard links, a key file has its name before the key is in it. The other
    /// first user here has got as far as the name.
    #[test]
    fn a_key_that_another_first_user_is_still_writing_is_waited_for() {
        let store = scratch("being-written");
        let module = store.module(MODULE);
        module.ensure_dir().expect("module dir");
        let mut theirs =
            std::fs::File::create_new(module.raw_path(SIGNING_KEY_FILE)).expect("create");
        let ours = std::thread::scope(|scope| {
            scope.spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(50));
                theirs.write_all(&[7; 32]).expect("write");
            });
            load_or_create_in(&store).expect("load")
        });
        assert_eq!(ours.signing.to_bytes(), [7; 32]);
        let _ = std::fs::remove_dir_all(store.root());
    }

    #[test]
    fn two_stores_mint_different_pairs() {
        let a = load_or_create_in(&scratch("a")).expect("a");
        let b = load_or_create_in(&scratch("b")).expect("b");
        assert_ne!(a.signing.to_bytes(), b.signing.to_bytes());
        assert_ne!(a.sealing.to_bytes(), b.sealing.to_bytes());
    }

    #[test]
    fn signing_and_sealing_keys_are_never_equal() {
        let id = load_or_create_in(&scratch("distinct")).expect("mint");
        assert_ne!(id.signing.to_bytes(), id.sealing.to_bytes());
    }

    #[test]
    fn public_key_line_round_trips_through_openssh() {
        let id = load_or_create_in(&scratch("line")).expect("mint");
        let line = id.public_key_line();
        assert_eq!(
            crate::openssh::parse(&line).expect("parses"),
            id.signing.verifying_key()
        );
    }

    #[cfg(unix)]
    #[test]
    fn both_key_files_are_0600() {
        use std::os::unix::fs::PermissionsExt as _;
        let store = scratch("perms");
        load_or_create_in(&store).expect("mint");
        let module = store.module(MODULE);
        for file in [SIGNING_KEY_FILE, SEALING_KEY_FILE] {
            let mode = std::fs::metadata(module.raw_path(file))
                .expect("meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "{file} must be 0600");
        }
    }

    /// The keys were moved to a volume that is not mounted right now, say. A new key in place of
    /// the link would cut the node off from everything registered with the old one.
    #[cfg(unix)]
    #[test]
    fn a_link_to_a_missing_key_file_is_an_error_and_is_not_replaced() {
        let store = scratch("dangling");
        let module = store.module(MODULE);
        module.ensure_dir().expect("module dir");
        let link = module.raw_path(SIGNING_KEY_FILE);
        std::os::unix::fs::symlink(module.raw_path("elsewhere.key"), &link).expect("link");
        let error = load_or_create_in(&store).expect_err("there is no key");
        assert!(
            error.to_string().contains(&link.display().to_string()),
            "what callers print does not name the file: {error}"
        );
        assert!(link.is_symlink(), "the link was replaced");
        let _ = std::fs::remove_dir_all(store.root());
    }

    #[test]
    fn a_wrong_length_key_file_is_rejected_not_rotated() {
        let store = scratch("wrong-length");
        store
            .module(MODULE)
            .write_raw(SIGNING_KEY_FILE, &[7u8; 16])
            .expect("write a bad key file");
        assert!(load_or_create_in(&store).is_err());
    }

    #[test]
    fn an_empty_key_file_is_rejected_not_rotated() {
        let store = scratch("empty");
        let module = store.module(MODULE);
        module.write_raw(SIGNING_KEY_FILE, b"").expect("write");
        assert!(load_or_create_in(&store).is_err());
        assert_eq!(
            module.read_raw(SIGNING_KEY_FILE).expect("read"),
            Some(Vec::new())
        );
        let _ = std::fs::remove_dir_all(store.root());
    }
}
