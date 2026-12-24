//! Lazy, backend-owned Codex state. Never shares sessions or writer locks with desktop.
use crate::error::Result;
use crate::runner::detached::jwt_expiration;
use adi_config::Module;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};

/// The SHA-256 of the login last copied into a home, kept there to tell that copy from a login that
/// Codex has renewed since.
const COPIED_LOGIN: &str = "import-auth.txt";

pub(crate) fn prepare(
    config: &adi_config::Config,
    backend: &str,
    env: &mut Vec<(String, String)>,
) -> Result<()> {
    let key = sha256_hex(backend.as_bytes());
    let root = config.root().join("codex-homes");
    fs::create_dir_all(&root)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(root.join(format!("{key}.lock")))?;
    lock.lock()?;
    let home = root.join(&key);
    if !home.exists() {
        let source = env
            .iter()
            .rev()
            .find(|(k, _)| k == "CODEX_HOME")
            .map(|(_, v)| PathBuf::from(v))
            .or_else(|| std::env::var_os("CODEX_HOME").map(PathBuf::from))
            .unwrap_or_else(|| adi_config::home().join(".codex"));
        let source = origin(source);
        let staging = root.join(format!(".{key}.{}", uuid::Uuid::new_v4()));
        fs::create_dir(&staging)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&staging, fs::Permissions::from_mode(0o700))?;
        }
        // Preserve explicit execution policy without importing paths to shared state.
        let mut initial = toml::Table::new();
        initial.insert("cli_auth_credentials_store".into(), "file".into());
        match fs::read_to_string(source.join("config.toml")) {
            Ok(text) => {
                let settings: toml::Table = toml::from_str(&text).map_err(|e| {
                    crate::error::Error::Arguments(format!("invalid source Codex config: {e}"))
                })?;
                for key in ["approval_policy", "sandbox_mode"] {
                    if let Some(value) = settings.get(key) {
                        initial.insert(key.into(), value.clone());
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        fs::write(
            staging.join("config.toml"),
            toml::to_string(&initial).map_err(|e| crate::error::Error::Arguments(e.to_string()))?,
        )?;
        fs::write(staging.join("backend.txt"), backend)?;
        fs::write(
            staging.join("import-home.txt"),
            source.to_string_lossy().as_bytes(),
        )?;
        fs::rename(&staging, &home)?;
    }
    if let Err(error) = follow_source_login(&config.module(&format!("codex-homes/{key}"))) {
        // The login that is already here may well do for this run.
        tracing::warn!(backend, %error, "could not bring a Codex backend's login up to date");
    }
    env.retain(|(k, _)| k != "CODEX_HOME" && k != "CODEX_SQLITE_HOME");
    env.push(("CODEX_HOME".into(), home.to_string_lossy().into_owned()));
    env.push((
        "CODEX_SQLITE_HOME".into(),
        home.to_string_lossy().into_owned(),
    ));
    Ok(())
}

/// Give the home the login that its source has now, unless the one it holds is better kept.
///
/// A refresh token works once, and signing in again revokes it. So once the source has renewed its
/// login or signed in again, a copy of the old one ends with its access token, and only the new one
/// helps. Until then the copy moves to nothing but a later login of its own account, because
/// conversations begun on one account cannot go on with another.
///
/// A login that Codex has renewed in the home, or that somebody signed in to there, is shared with
/// nobody and stays. With the source's in its place the two would sign each other out in turn.
///
/// Always a copy, never a link: a backend must not write the desktop's files.
fn follow_source_login(home: &Module) -> Result<()> {
    let source = origin(home.dir().to_path_buf()).join("auth.json");
    let Some(offered) = adi_config::optional(fs::read(source))? else {
        return Ok(());
    };
    // Codex writes the file in place. One at the source that does not parse is half written, and
    // whole by the next run. In the home it counts as none: a kill or a full disk cut it short.
    let parse = |login: &[u8]| serde_json::from_slice::<Value>(login).ok();
    let Some(next) = parse(&offered) else {
        return Ok(());
    };
    let digest = sha256_hex(&offered).into_bytes();
    let copied = home.read_raw(COPIED_LOGIN)?;
    let held = home.read_raw("auth.json")?;
    if held.as_ref() != Some(&offered) {
        let replace = match held.and_then(|held| Some((parse(&held)?, held))) {
            // Signed out here: the login that was given up does not come back, a new one does.
            None => copied.as_ref() != Some(&digest),
            Some((login, held)) => {
                is_copy(home, &held, copied.as_deref())? && gives_way(&login, &next)
            }
        };
        if !replace {
            return Ok(());
        }
        home.write_raw("auth.json", &offered)?;
    }
    // After the login. Cut off in between, the home holds what the source has, and the next run
    // notes it here. The other way round, the old copy would pass for a login renewed in the home.
    if copied.as_ref() != Some(&digest) {
        home.write_raw(COPIED_LOGIN, &digest)?;
    }
    Ok(())
}

/// The home outside ADI that `home` was made from; `home` itself when it is not a backend's.
///
/// A run hands its own `CODEX_HOME` to what it launches, so a home can name another backend's as
/// its source. The login there may be one that backend has renewed for itself: a copy that is
/// renewed first would end it, and nothing would bring it back.
fn origin(home: PathBuf) -> PathBuf {
    let made_from = |home: &PathBuf| {
        let source = fs::read_to_string(home.join("import-home.txt")).ok()?;
        Some(PathBuf::from(source))
    };
    // Bounded, because a home that was deleted under a run and made again by it names itself.
    std::iter::successors(Some(home.clone()), made_from)
        .take(8)
        .last()
        .unwrap_or(home)
}

/// Whether `held` is still the login that was copied into `home`.
fn is_copy(home: &Module, held: &[u8], copied: Option<&[u8]>) -> Result<bool> {
    if let Some(copied) = copied {
        return Ok(copied == sha256_hex(held).as_bytes());
    }
    // An older build made this home. Whatever wrote the login after that was not a copy.
    let modified = |name| fs::metadata(home.raw_path(name))?.modified();
    Ok(modified("auth.json")? <= modified("import-home.txt")?)
}

/// Whether a copied login, `held`, is to make way for the one its source has now.
fn gives_way(held: &Value, next: &Value) -> bool {
    let now = i64::try_from(adi_config::now_unix()).unwrap_or(i64::MAX);
    let (id, end) = (account(held), access_token_end(held));
    // An API key has no account to stay on, and no end to wait for.
    let is_key = id.is_none() && end.is_none();
    let is_over = end.is_some_and(|end| end <= now);
    // An earlier login of the account, put back from a backup, may be spent already.
    let is_outlasted = id.is_some() && id == account(next) && end <= access_token_end(next);
    is_key || is_over || is_outlasted
}

fn account(login: &Value) -> Option<&str> {
    login["tokens"]["account_id"].as_str()
}

fn access_token_end(login: &Value) -> Option<i64> {
    jwt_expiration(login["tokens"]["access_token"].as_str()?).ok()?
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use serde_json::json;
    use std::path::Path;
    use std::time::Duration;

    const DAY: i64 = 86_400;

    /// The Codex home of a desktop, and an ADI store whose backends are made from it.
    struct Desktop {
        dir: PathBuf,
        home: PathBuf,
        config: adi_config::Config,
    }

    impl Desktop {
        fn new() -> Self {
            let dir =
                std::env::temp_dir().join(format!("adi-codex-homes-{}", uuid::Uuid::new_v4()));
            let home = dir.join("source");
            fs::create_dir_all(&home).unwrap();
            let config = adi_config::Config::with_root(dir.join("adi"));
            Self { dir, home, config }
        }

        fn sign_in(&self, login: &str) {
            fs::write(self.home.join("auth.json"), login).unwrap();
        }

        /// Prepare a run on `backend`, and return the home it was given.
        fn launch(&self, backend: &str) -> PathBuf {
            self.launch_within(&self.home, backend)
        }

        /// [`Self::launch`] by a process whose own Codex home is `ambient`.
        fn launch_within(&self, ambient: &Path, backend: &str) -> PathBuf {
            let mut env = vec![("CODEX_HOME".into(), ambient.to_string_lossy().into_owned())];
            prepare(&self.config, backend, &mut env).unwrap();
            PathBuf::from(&env[0].1)
        }
    }

    impl Drop for Desktop {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    /// A made-up `ChatGPT` login whose access token runs out `left` seconds from now.
    fn chatgpt(account: &str, left: i64) -> String {
        let end = i64::try_from(adi_config::now_unix()).unwrap() + left;
        let claims = URL_SAFE_NO_PAD.encode(json!({ "exp": end }).to_string());
        json!({
            "auth_mode": "chatgpt",
            "tokens": {
                "access_token": format!("e30.{claims}.signature"),
                "refresh_token": format!("made-up-{account}-{left}"),
                "account_id": account,
            },
        })
        .to_string()
    }

    fn api_key(key: &str) -> String {
        json!({ "auth_mode": "apikey", "OPENAI_API_KEY": key }).to_string()
    }

    fn login(home: &Path) -> Option<String> {
        fs::read_to_string(home.join("auth.json")).ok()
    }

    #[test]
    fn isolated_idempotent_and_concurrent() {
        let desktop = Desktop::new();
        let source = &desktop.home;
        desktop.sign_in(&chatgpt("a", DAY));
        fs::write(
            source.join("config.toml"),
            r#"approval_policy = "never"
sandbox_mode = "danger-full-access"
sqlite_home = "/desktop/state"
"#,
        )
        .unwrap();
        let config = &desktop.config;
        let make = || vec![("CODEX_HOME".into(), source.to_string_lossy().into_owned())];
        let mut a = make();
        prepare(config, "a", &mut a).unwrap();
        let home = PathBuf::from(&a[0].1);
        let initial: toml::Table =
            toml::from_str(&fs::read_to_string(home.join("config.toml")).unwrap()).unwrap();
        assert_eq!(initial["approval_policy"].as_str(), Some("never"));
        assert_eq!(initial["sandbox_mode"].as_str(), Some("danger-full-access"));
        assert!(!initial.contains_key("sqlite_home"));
        let refreshed = chatgpt("a", 2 * DAY);
        fs::write(home.join("auth.json"), &refreshed).unwrap();
        std::thread::scope(|scope| {
            for _ in 0..4 {
                let make = &make;
                scope.spawn(move || {
                    let mut env = make();
                    prepare(config, "a", &mut env).unwrap();
                });
            }
        });
        assert_eq!(login(&home), Some(refreshed));
        let mut b = make();
        prepare(config, "b", &mut b).unwrap();
        assert_ne!(a, b);
        assert!(!home.join("sessions").exists());
    }

    #[test]
    fn a_copied_login_follows_the_source_once_it_is_over_or_outlasted() {
        let over = chatgpt("a", -DAY);
        let live = chatgpt("a", DAY);
        let next = chatgpt("a", 2 * DAY);
        let other = chatgpt("b", 2 * DAY);
        let half = next[..next.len() / 2].to_string();
        let empty = String::new();
        let (key, new_key) = (api_key("one"), api_key("two"));
        let mut wrong = Vec::new();
        for (case, copied, at_source, follows) in [
            ("over, another account", &over, &other, true),
            ("over, an API key", &over, &key, true),
            ("live, renewed or signed in again", &live, &next, true),
            ("live, another account", &live, &other, false),
            ("live, an API key", &live, &key, false),
            ("live, an older login put back", &live, &over, false),
            ("an API key, a new one", &key, &new_key, true),
            ("an API key, a ChatGPT login", &key, &live, true),
            ("over, the next one half written", &over, &half, false),
            ("over, the next one still empty", &over, &empty, false),
        ] {
            let desktop = Desktop::new();
            desktop.sign_in(copied);
            let home = desktop.launch("codex");
            assert_eq!(login(&home).as_ref(), Some(copied), "{case}: at first");

            desktop.sign_in(at_source);
            desktop.launch("codex");
            if login(&home).as_ref() != Some(if follows { at_source } else { copied }) {
                wrong.push(case);
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn a_home_made_before_the_first_sign_in_gets_the_login_later() {
        let desktop = Desktop::new();
        let home = desktop.launch("codex");
        assert_eq!(login(&home), None);

        let signed_in = chatgpt("a", DAY);
        desktop.sign_in(&signed_in);
        desktop.launch("codex");
        assert_eq!(login(&home), Some(signed_in));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = fs::metadata(home.join("auth.json"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn a_login_renewed_in_the_home_stays() {
        let desktop = Desktop::new();
        desktop.sign_in(&chatgpt("a", -2 * DAY));
        let home = desktop.launch("codex");
        // Expired again since: whether it can still be renewed is for Codex to find out.
        let renewed = chatgpt("a", -DAY);
        fs::write(home.join("auth.json"), &renewed).unwrap();

        for at_source in [chatgpt("a", DAY), chatgpt("b", DAY), api_key("one")] {
            desktop.sign_in(&at_source);
            desktop.launch("codex");
            assert_eq!(login(&home).as_ref(), Some(&renewed));
        }
    }

    #[test]
    fn a_home_that_never_noted_its_copy_goes_by_the_dates() {
        for renewed in [false, true] {
            let desktop = Desktop::new();
            let held = chatgpt("a", -DAY);
            desktop.sign_in(&held);
            let home = desktop.launch("codex");
            let _ = fs::remove_file(home.join("import-auth.txt"));
            let made = fs::metadata(home.join("import-home.txt")).unwrap();
            let (made, minute) = (made.modified().unwrap(), Duration::from_secs(60));
            let written = if renewed {
                made + minute
            } else {
                made - minute
            };
            fs::File::options()
                .write(true)
                .open(home.join("auth.json"))
                .and_then(|file| file.set_modified(written))
                .unwrap();

            let at_source = chatgpt("b", DAY);
            desktop.sign_in(&at_source);
            desktop.launch("codex");
            let expected = if renewed { held } else { at_source };
            assert_eq!(login(&home), Some(expected), "renewed: {renewed}");
        }
    }

    #[test]
    fn a_copy_that_was_cut_off_before_it_was_noted_is_still_known() {
        let desktop = Desktop::new();
        desktop.sign_in(&chatgpt("a", DAY));
        let home = desktop.launch("codex");
        let note = home.join("import-auth.txt");
        let before = fs::read(&note).unwrap_or_default();
        desktop.sign_in(&chatgpt("a", 2 * DAY));
        desktop.launch("codex");
        fs::write(&note, before).unwrap();

        desktop.launch("codex");
        let latest = chatgpt("a", 3 * DAY);
        desktop.sign_in(&latest);
        desktop.launch("codex");
        assert_eq!(login(&home), Some(latest));
    }

    #[test]
    fn signing_out_in_the_home_lasts_until_the_source_has_another_login() {
        let desktop = Desktop::new();
        desktop.sign_in(&chatgpt("a", DAY));
        let home = desktop.launch("codex");
        fs::remove_file(home.join("auth.json")).unwrap();
        desktop.launch("codex");
        assert_eq!(login(&home), None);

        let another = chatgpt("a", 2 * DAY);
        desktop.sign_in(&another);
        desktop.launch("codex");
        assert_eq!(login(&home), Some(another));
    }

    #[test]
    fn a_source_that_cannot_be_read_does_not_stop_a_run() {
        let desktop = Desktop::new();
        let held = chatgpt("a", DAY);
        desktop.sign_in(&held);
        let home = desktop.launch("codex");
        fs::remove_file(desktop.home.join("auth.json")).unwrap();
        fs::create_dir(desktop.home.join("auth.json")).unwrap();
        desktop.launch("codex");
        assert_eq!(login(&home), Some(held));
    }

    #[test]
    fn a_home_made_by_a_run_on_another_backend_follows_the_desktop() {
        let desktop = Desktop::new();
        desktop.sign_in(&chatgpt("a", DAY));
        let outer = desktop.launch("outer");
        let inner = desktop.launch_within(&outer, "inner");
        let made_from = inner.join("import-home.txt");
        assert_eq!(
            fs::read_to_string(&made_from).unwrap(),
            desktop.home.to_string_lossy()
        );

        // What a home made by an older build says.
        fs::write(&made_from, outer.to_string_lossy().as_bytes()).unwrap();
        let renewed = chatgpt("a", 2 * DAY);
        fs::write(outer.join("auth.json"), &renewed).unwrap();
        let at_source = chatgpt("a", 3 * DAY);
        desktop.sign_in(&at_source);
        desktop.launch("inner");
        assert_eq!(login(&inner), Some(at_source));
        assert_eq!(login(&outer), Some(renewed));
    }
}
