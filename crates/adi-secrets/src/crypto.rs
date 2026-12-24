//! Master key + authenticated encryption for secret values.
//!
//! Values are sealed with **XChaCha20-Poly1305**: a 256-bit master key, a fresh random
//! 192-bit nonce per write, and the secret's own location (`"<scope>/<name>"`) as additional
//! authenticated data — so a ciphertext copied into a different file, or a tampered tag, fails
//! to decrypt rather than silently returning a wrong or foreign value.
//!
//! The master key lives in a `0600` key-file (`~/.adi/mono/secrets/.master-key`, base64),
//! generated on first use. It sits beside the ciphertext, so this defeats plaintext-in-TOML,
//! accidental commits, and casual reads — not a full-store backup that captures the key too.
//! Set `ADI_SECRETS_KEY_FILE` to relocate the key outside the store (e.g. off a synced dir).

use std::io::{ErrorKind, Write as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use chacha20poly1305::aead::rand_core::RngCore as _;
use chacha20poly1305::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};

use crate::error::{Error, Result};

/// Environment override for the master-key path — lets the key live outside the store dir.
const KEY_FILE_ENV: &str = "ADI_SECRETS_KEY_FILE";
/// Default key-file name within the `secrets/` module directory.
pub(crate) const KEY_FILE: &str = ".master-key";
/// XChaCha20-Poly1305 key length.
const KEY_LEN: usize = 32;
/// XChaCha20-Poly1305 nonce length (192-bit extended nonce).
const NONCE_LEN: usize = 24;

/// The master-key path: the `ADI_SECRETS_KEY_FILE` override, else `<secrets_dir>/.master-key`.
pub(crate) fn key_path(secrets_dir: &Path) -> PathBuf {
    std::env::var_os(KEY_FILE_ENV).map_or_else(|| secrets_dir.join(KEY_FILE), PathBuf::from)
}

/// Load the master key, generating and persisting a fresh one (`0600`) on first use. A
/// present-but-unreadable or wrong-length key file is an error, never silently rotated —
/// rotating would strand every existing ciphertext. First use keeps to that as well: however
/// many callers find no key at once, in this process or another, they all return the same one.
pub(crate) fn load_or_create_key(secrets_dir: &Path) -> Result<[u8; KEY_LEN]> {
    load_or_create_key_at(&key_path(secrets_dir))
}

/// [`load_or_create_key`] for the key file at `path`, once [`key_path`] has chosen it.
fn load_or_create_key_at(path: &Path) -> Result<[u8; KEY_LEN]> {
    let encoded = match read_key_file(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => {
            create_key_file(path, &generate_key())?;
            // Not the key generated above: another first user may have created the file since the
            // read, and then the store's key is theirs.
            read_key_file(path)?
        }
        read => read?,
    };
    decode_key(encoded.trim())
}

/// What the key file at `path` holds. An empty one is read again for about a second, because its
/// creator may still be about to write it: see [`publish_new`] for where the file has its name
/// before its key. That write waits for whatever else the volume is syncing, and with eight first
/// users at once on exFAT it was seen to take 260 ms.
fn read_key_file(path: &Path) -> std::io::Result<String> {
    for _ in 0..100 {
        let encoded = std::fs::read_to_string(path)?;
        if !encoded.is_empty() {
            return Ok(encoded);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    std::fs::read_to_string(path)
}

/// Encrypt `plaintext` for the secret at `aad` (its `"<scope>/<name>"`), returning
/// `(nonce, ciphertext)` both base64.
pub(crate) fn encrypt(
    key: &[u8; KEY_LEN],
    aad: &str,
    plaintext: &[u8],
) -> Result<(String, String)> {
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
    let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| Error::Crypto("encryption failed".to_string()))?;
    Ok((B64.encode(nonce.as_slice()), B64.encode(ciphertext)))
}

/// Decrypt, verifying the authentication tag and the `aad` binding. Wrong key, a tampered
/// value, or a value moved out of its file all surface as [`Error::Decrypt`].
pub(crate) fn decrypt(
    key: &[u8; KEY_LEN],
    aad: &str,
    nonce_b64: &str,
    ct_b64: &str,
) -> Result<Vec<u8>> {
    let nonce_bytes = B64.decode(nonce_b64).map_err(|_| Error::Decrypt)?;
    if nonce_bytes.len() != NONCE_LEN {
        return Err(Error::Decrypt);
    }
    let ciphertext = B64.decode(ct_b64).map_err(|_| Error::Decrypt)?;
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
    cipher
        .decrypt(
            XNonce::from_slice(&nonce_bytes),
            Payload {
                msg: &ciphertext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| Error::Decrypt)
}

/// A fresh 256-bit key from the OS CSPRNG.
fn generate_key() -> [u8; KEY_LEN] {
    let key = XChaCha20Poly1305::generate_key(&mut OsRng);
    let mut bytes = [0u8; KEY_LEN];
    bytes.copy_from_slice(key.as_slice());
    bytes
}

/// Parse a base64 key file into raw bytes, rejecting bad encoding or the wrong length.
fn decode_key(encoded: &str) -> Result<[u8; KEY_LEN]> {
    let raw = B64
        .decode(encoded)
        .map_err(|_| Error::Crypto("master key file is not valid base64".to_string()))?;
    raw.try_into()
        .map_err(|_| Error::Crypto("master key file has the wrong length".to_string()))
}

/// Persist `key`, base64, as a new `0600` file in a `0700` dir. A file that is already there is
/// left as it is, and that is not an error: the caller reads back whose key it holds.
fn create_key_file(path: &Path, key: &[u8; KEY_LEN]) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
        crate::harden_dir(parent)?;
    }
    let created = publish_new(
        &follow_links(path),
        B64.encode(key).as_bytes(),
        |from, to| std::fs::hard_link(from, to),
    );
    match created {
        Err(e) if e.kind() != ErrorKind::AlreadyExists => Err(Error::Io(e)),
        _ => Ok(()),
    }
}

/// The file at the end of `path`'s symlinks. A key can be relocated by linking `.master-key` to a
/// file that does not exist yet, and that file has to be created by its own name: an exclusive
/// create never goes through a link, it answers `AlreadyExists`.
fn follow_links(path: &Path) -> PathBuf {
    let mut file = path.to_path_buf();
    // As many as Linux follows in one lookup. A chain that is a loop has no end to find.
    for _ in 0..40 {
        let Ok(link) = std::fs::read_link(&file) else {
            break;
        };
        file.pop();
        file.push(link);
    }
    file
}

/// Create `path` holding `contents`, or fail with `AlreadyExists` and leave what is there alone.
///
/// The name is a hard link to a finished temp file, so it never exists without its contents. A
/// rename would not do: it replaces a file that is already there. Neither would writing under the
/// name itself: when the disk is full or the process dies before the write, that leaves an empty
/// key file, and every later call fails on it until somebody deletes it by hand.
///
/// `hard_link` is [`std::fs::hard_link`], a parameter only so a test can be the filesystem that
/// has none.
fn publish_new(
    path: &Path,
    contents: &[u8],
    hard_link: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    // Random rather than the pid: two containers sharing a store can both be pid 1.
    let tmp = path.with_file_name(format!("{KEY_FILE}.{:016x}.tmp", OsRng.next_u64()));
    write_new(&tmp, |file| file.write_all(contents))?;
    let linked = hard_link(&tmp, path);
    let _ = std::fs::remove_file(&tmp);
    match linked {
        // No hard links here, as on exFAT and many network shares. Systems differ in how they say
        // so and std has no `ErrorKind` for most of it, so every other error counts; a real one
        // comes back from this create. It is as exclusive as the link, but others can read the
        // file before the write lands: `read_key_file` allows for that.
        Err(e) if e.kind() != ErrorKind::AlreadyExists => {
            write_new(path, |file| file.write_all(contents))
        }
        linked => linked,
    }
}

/// Create `path`, `0600` from the moment it exists, and have `write` fill it. The file is synced,
/// or a power loss could still empty it, and is removed again if anything fails.
///
/// `write` is a parameter only so a test can be the disk that is full.
fn write_new(
    path: &Path,
    write: impl FnOnce(&mut std::fs::File) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    let written = write(&mut file).and_then(|()| match file.sync_all() {
        // `ENOTSUP`, what macOS answers to a full sync on an SMB share. std has no `ErrorKind`
        // for it, and such a share can hold a key all the same.
        Err(e) if cfg!(target_os = "macos") && e.raw_os_error() == Some(45) => Ok(()),
        synced => synced,
    });
    if written.is_err() {
        let _ = std::fs::remove_file(path);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypt_then_decrypt_round_trips() {
        let key = generate_key();
        let (nonce, ct) = encrypt(&key, "global/API_KEY", b"hunter2").expect("encrypt");
        let plain = decrypt(&key, "global/API_KEY", &nonce, &ct).expect("decrypt");
        assert_eq!(plain, b"hunter2");
    }

    #[test]
    fn ciphertext_is_not_the_plaintext() {
        let key = generate_key();
        let (_, ct) = encrypt(&key, "global/X", b"plaintext-value").expect("encrypt");
        let raw = B64.decode(&ct).expect("b64");
        assert!(!raw.windows(9).any(|w| w == b"plaintext"));
    }

    #[test]
    fn a_different_key_fails_to_decrypt() {
        let (nonce, ct) = encrypt(&generate_key(), "global/X", b"v").expect("encrypt");
        assert!(matches!(
            decrypt(&generate_key(), "global/X", &nonce, &ct),
            Err(Error::Decrypt)
        ));
    }

    #[test]
    fn a_different_aad_fails_to_decrypt() {
        let key = generate_key();
        let (nonce, ct) = encrypt(&key, "global/X", b"v").expect("encrypt");
        // Same key + nonce + ciphertext, but the location it claims to live at differs.
        assert!(matches!(
            decrypt(&key, "projects/p/X", &nonce, &ct),
            Err(Error::Decrypt)
        ));
    }

    #[test]
    fn a_tampered_ciphertext_fails_to_decrypt() {
        let key = generate_key();
        let (nonce, ct) = encrypt(&key, "global/X", b"v").expect("encrypt");
        let mut raw = B64.decode(&ct).expect("b64");
        raw[0] ^= 0xff;
        let tampered = B64.encode(&raw);
        assert!(matches!(
            decrypt(&key, "global/X", &nonce, &tampered),
            Err(Error::Decrypt)
        ));
    }

    #[test]
    fn a_bad_key_file_is_rejected_not_rotated() {
        assert!(matches!(decode_key("not-base64!!"), Err(Error::Crypto(_))));
        assert!(matches!(
            decode_key(&B64.encode([0u8; 16])),
            Err(Error::Crypto(_))
        ));
        assert!(decode_key(&B64.encode([7u8; 32])).is_ok());
    }

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "adi-secrets-crypto-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch");
        dir
    }

    fn names_in(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .expect("read dir")
            .map(|entry| entry.expect("entry").file_name().display().to_string())
            .collect()
    }

    fn key_on_disk(path: &Path) -> [u8; KEY_LEN] {
        decode_key(std::fs::read_to_string(path).expect("read key file").trim())
            .expect("decode key file")
    }

    #[test]
    fn a_first_user_that_comes_second_leaves_the_key_file_alone() {
        // Where two first users stand once both have read `NotFound`.
        let dir = scratch("second");
        let path = dir.join(KEY_FILE);
        create_key_file(&path, &[1; KEY_LEN]).expect("first");
        create_key_file(&path, &[2; KEY_LEN]).expect("second");
        assert!(
            key_on_disk(&path) == [1; KEY_LEN],
            "the first creator's key was replaced"
        );
        assert_eq!(names_in(&dir), [KEY_FILE], "a temp file was left behind");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn concurrent_first_users_agree_on_one_key() {
        const USERS: usize = 16;
        let root = scratch("first-use");
        for round in 0..10 {
            let path = root.join(round.to_string()).join(KEY_FILE);
            let start = std::sync::Barrier::new(USERS);
            let keys: Vec<[u8; KEY_LEN]> = std::thread::scope(|scope| {
                let users: Vec<_> = (0..USERS)
                    .map(|_| {
                        scope.spawn(|| {
                            start.wait();
                            load_or_create_key_at(&path).expect("load or create")
                        })
                    })
                    .collect();
                users
                    .into_iter()
                    .map(|user| user.join().expect("first user"))
                    .collect()
            });
            let on_disk = key_on_disk(&path);
            let strays = keys.iter().filter(|key| **key != on_disk).count();
            assert_eq!(
                strays, 0,
                "round {round}: {strays} of {USERS} first users hold a key the store does not"
            );
        }
        std::fs::remove_dir_all(&root).ok();
    }

    /// Where a first user stands on a filesystem without hard links when another has created the
    /// key file but not written it yet. If that write then fails, the file is gone again.
    #[test]
    fn a_first_user_waits_for_a_key_file_that_another_is_still_writing() {
        let dir = scratch("being-written");
        for (name, theirs) in [("written", Some([1; KEY_LEN])), ("given-up", None)] {
            let path = dir.join(name);
            let created = std::sync::Barrier::new(2);
            let ours = std::thread::scope(|scope| {
                scope.spawn(|| {
                    write_new(&path, |file| {
                        created.wait();
                        std::thread::sleep(Duration::from_millis(50));
                        match theirs {
                            Some(key) => file.write_all(B64.encode(key).as_bytes()),
                            None => Err(ErrorKind::StorageFull.into()),
                        }
                    })
                });
                created.wait();
                load_or_create_key_at(&path).expect("a key")
            });
            assert!(
                ours == key_on_disk(&path) && theirs.is_none_or(|theirs| theirs == ours),
                "{name}: this first user holds a key the store does not"
            );
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_key_file_that_holds_no_key_is_an_error_and_stays_as_it_is() {
        let dir = scratch("no-key");
        let path = dir.join(KEY_FILE);
        for contents in ["", "not-base64!!"] {
            std::fs::write(&path, contents).expect("write");
            assert!(matches!(
                load_or_create_key_at(&path),
                Err(Error::Crypto(_))
            ));
            assert_eq!(std::fs::read_to_string(&path).expect("read"), contents);
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_file_whose_write_fails_is_not_left_behind() {
        let dir = scratch("full-disk");
        let written = write_new(&dir.join(KEY_FILE), |file| {
            file.write_all(b"half a k")?;
            Err(ErrorKind::StorageFull.into())
        });
        assert!(
            matches!(&written, Err(e) if e.kind() == ErrorKind::StorageFull),
            "{written:?}"
        );
        assert!(names_in(&dir).is_empty(), "an unfinished key file remains");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_filesystem_without_hard_links_still_creates_the_key_file_once() {
        let dir = scratch("no-links");
        let path = dir.join(KEY_FILE);
        let no_links = |_: &Path, _: &Path| Err(ErrorKind::Unsupported.into());
        publish_new(&path, b"first", no_links).expect("create");
        let second = publish_new(&path, b"second", no_links);
        assert!(
            matches!(&second, Err(e) if e.kind() == ErrorKind::AlreadyExists),
            "{second:?}"
        );
        assert_eq!(std::fs::read(&path).expect("read"), b"first");
        assert_eq!(names_in(&dir), [KEY_FILE], "a temp file was left behind");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_key_file_is_private_before_anything_is_written_to_it() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = scratch("private");
        write_new(&dir.join(KEY_FILE), |file| {
            assert_eq!(file.metadata()?.permissions().mode() & 0o777, 0o600);
            Ok(())
        })
        .expect("create");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_key_path_linked_to_a_missing_file_gets_its_key_at_the_end_of_the_link() {
        use std::os::unix::fs::symlink;
        let dir = scratch("dangling-link");
        symlink("chained.key", dir.join("chained.link")).expect("second link of the chain");
        for (name, link) in [
            ("absolute", dir.join("absolute.key")),
            ("relative", PathBuf::from("../relative.key")),
            ("chained", PathBuf::from("../chained.link")),
        ] {
            let path = dir.join(name).join(KEY_FILE);
            std::fs::create_dir_all(dir.join(name)).expect("store dir");
            symlink(link, &path).expect("link the key path");

            let key = load_or_create_key_at(&path).expect("create through the link");
            assert!(
                key_on_disk(&dir.join(format!("{name}.key"))) == key,
                "{name}: the linked file does not hold the key that was handed out"
            );
            assert!(path.is_symlink(), "{name}: the key took the link's place");
        }
        std::fs::remove_dir_all(&dir).ok();
    }
}
