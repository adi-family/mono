//! Lazy, backend-owned Codex state. Never shares sessions or writer locks with desktop.
use crate::backend::Backend;
use crate::backends::{apply_cli_prefix, resolve_cli_software};
use crate::error::{Error, Result};
use crate::runner::detached::jwt_expiration;
use adi_config::{Config, Module};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, BufRead as _, BufReader, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

/// The SHA-256 of the login last copied into a home, kept there to tell that copy from a login that
/// Codex has renewed since.
const COPIED_LOGIN: &str = "import-auth.txt";

/// The SHA-256 of a login that Codex could not renew any more, written by `codex_app_server.py`
/// when a run ends that way.
const REFUSED_LOGIN: &str = "refused-auth.txt";

/// How long Codex gets to renew a login, and then to leave. More than the 20 seconds after which it
/// drops a request that the sign-in service does not answer.
const RENEWAL_TIMEOUT: Duration = Duration::from_secs(25);

pub(crate) fn prepare(
    config: &Config,
    backend: &str,
    env: &mut Vec<(String, String)>,
) -> Result<()> {
    let key = sha256_hex(backend.as_bytes());
    let root = config.root().join("codex-homes");
    fs::create_dir_all(&root)?;
    let _lock = lock(&root.join(format!("{key}.lock")))?;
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
                let settings: toml::Table = toml::from_str(&text)
                    .map_err(|e| Error::Arguments(format!("invalid source Codex config: {e}")))?;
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
            toml::to_string(&initial).map_err(|e| Error::Arguments(e.to_string()))?,
        )?;
        fs::write(staging.join("backend.txt"), backend)?;
        fs::write(
            staging.join("import-home.txt"),
            source.to_string_lossy().as_bytes(),
        )?;
        fs::rename(&staging, &home)?;
    }
    let module = config.module(&format!("codex-homes/{key}"));
    if let Err(error) = follow_source_login(config, env, &module) {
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
/// A refresh token works once, and signing in again revokes it. So whoever renews a shared login
/// signs the others out: their copy lasts until its access token runs out, and then only the new
/// login helps.
///
/// - A login that is due is therefore renewed at the source and copied from there. Codex would
///   renew it here at the start of the run, and the source would be signed out. A run that is still
///   going when its login falls due does just that.
/// - A copy makes way for a later login of the same person at once. For any other it does so when it
///   is over, because conversations begun on one account cannot go on with another.
/// - A login that Codex has renewed in the home, or that somebody signed in to there, is shared
///   with nobody. It stays until Codex gives it up.
///
/// Always a copy, never a link: a backend must not write the desktop's files.
fn follow_source_login(config: &Config, env: &[(String, String)], home: &Module) -> Result<()> {
    let source = origin(home.dir().to_path_buf());
    let Some((mut offered, next)) = read_login(&source)? else {
        return Ok(());
    };
    let copied = home.read_raw(COPIED_LOGIN)?;
    let refused = home.read_raw(REFUSED_LOGIN)?;
    let held = read_login(home.dir())?.filter(|(held, _)| !names(refused.as_deref(), held));
    let follows = match &held {
        // Signed out here, or given up: the login that was copied does not come back, a new one does.
        None => !names(copied.as_deref(), &offered),
        Some((held, login)) => {
            *held == offered || (is_copy(home, held, copied.as_deref())? && gives_way(login, &next))
        }
    };
    if !follows {
        return Ok(());
    }
    if is_due(&next) {
        offered = renewed_at(&source, config, env)?;
    }
    if held.is_none_or(|(held, _)| held != offered) {
        home.write_raw("auth.json", &offered)?;
    }
    // After the login. Cut off in between, the home holds what the source has, and the next run
    // notes it here. The other way round, the old copy would pass for a login renewed in the home.
    if !names(copied.as_deref(), &offered) {
        home.write_raw(COPIED_LOGIN, sha256_hex(&offered).as_bytes())?;
    }
    Ok(())
}

/// The login of `source` once Codex has renewed it there.
fn renewed_at(source: &Path, config: &Config, env: &[(String, String)]) -> Result<Vec<u8>> {
    // Two backends that renew one login at the same time would spend its refresh token twice.
    let _lock = lock(&config.root().join("codex-homes/renewal.lock"))?;
    let given_up = match read_login(source)? {
        Some((_, login)) if is_due(&login) => renew(source, config, env)?,
        _ => false,
    };
    match read_login(source)? {
        // Nothing is left to spend of a login that Codex has given up, and a run on it says to sign
        // in again, which a run without any does not.
        Some((bytes, login)) if given_up || !is_due(&login) => Ok(bytes),
        _ => Err(Error::Process(format!(
            "the login in {} is due, and Codex did not renew it there",
            source.display()
        ))),
    }
}

/// Have Codex renew the login in its home `source`, and say whether it has given it up instead.
///
/// It gets the environment `env` of the run that needs the login, which may name a proxy.
///
/// `account/read` is answered when the renewed login is on disk. The answer names no account when
/// Codex has none that it could renew, and is an error when it cannot reach the sign-in service.
fn renew(source: &Path, config: &Config, env: &[(String, String)]) -> Result<bool> {
    let path = crate::launch::run_path(None, &[]);
    let cli = resolve_cli_software(config, &Backend::ProcessCodex, None, Some(&path));
    let mut argv = vec!["codex".to_string()];
    apply_cli_prefix(&mut argv, cli.as_ref());
    let mut codex = Command::new(&argv[0])
        .args(&argv[1..])
        .args(["app-server", "--listen", "stdio://"])
        .envs(env.iter().map(|(name, value)| (name, value)))
        .env("PATH", path)
        .env("CODEX_HOME", source)
        // An ADI that a run started inherits it, and it names the state of that run's backend.
        .env_remove("CODEX_SQLITE_HOME")
        .current_dir(source)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut answer = None;
    if let (Some(mut input), Some(output)) = (codex.stdin.take(), codex.stdout.take()) {
        let (tell, told) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(io::Result::ok) {
                let message: Value = serde_json::from_str(&line).unwrap_or_default();
                if message["id"] == 2 {
                    let _ = tell.send(message["result"].clone());
                }
            }
        });
        let client = json!({ "name": "adi_family", "title": "ADI", "version": "1.0.0" });
        for message in [
            json!({ "id": 1, "method": "initialize", "params": { "clientInfo": client } }),
            json!({ "method": "initialized" }),
            json!({ "id": 2, "method": "account/read", "params": { "refreshToken": true } }),
        ] {
            // Fails when Codex has left already, and then there is no answer either.
            let _ = writeln!(input, "{message}");
        }
        answer = told.recv_timeout(RENEWAL_TIMEOUT).ok();
    }
    // Its input has ended, so Codex leaves, but first it finishes a renewal that is under way.
    // Killed, it would lose the new login when the old one is already spent.
    let asked = Instant::now();
    while matches!(codex.try_wait(), Ok(None)) && asked.elapsed() < RENEWAL_TIMEOUT {
        std::thread::sleep(Duration::from_millis(10));
    }
    let _ = codex.kill();
    let _ = codex.wait();
    // A provider that needs no login has no account either.
    Ok(answer
        .is_some_and(|answer| answer["account"].is_null() && answer["requiresOpenaiAuth"] == true))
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
    if copied.is_some() {
        return Ok(names(copied, held));
    }
    // An older build made this home. Whatever wrote the login after that was not a copy.
    let modified = |name| fs::metadata(home.raw_path(name))?.modified();
    Ok(modified("auth.json")? <= modified("import-home.txt")?)
}

/// Whether a copied login, `held`, is to make way for the one its source has now.
fn gives_way(held: &Value, next: &Value) -> bool {
    let end = access_token_end(held);
    if is_same_person(held, next) {
        // One that ends earlier was put back from a backup, and is spent.
        return access_token_end(next).is_none_or(|next| end <= Some(next));
    }
    // An API key has no account to stay on, and no end to wait for.
    let is_key = account(held).is_none() && end.is_none();
    is_key || end.is_some_and(|end| end <= now())
}

/// Whether two logins are of one person on one account. The members of a workspace share its id.
fn is_same_person(a: &Value, b: &Value) -> bool {
    account(a).is_some() && account(a) == account(b) && user(a) == user(b)
}

fn account(login: &Value) -> Option<&str> {
    login["tokens"]["account_id"].as_str()
}

/// The person a login is of, by the claims that the resume check in `runner::detached` reads.
fn user(login: &Value) -> Option<String> {
    let claims = login["tokens"]["id_token"].as_str()?.split('.').nth(1)?;
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).ok()?).ok()?;
    let openai = &claims["https://api.openai.com/auth"];
    let named = [
        &openai["chatgpt_user_id"],
        &openai["user_id"],
        &claims["https://api.openai.com/auth.chatgpt_user_id"],
        &claims["user_id"],
        &claims["sub"],
    ];
    named.into_iter().find_map(Value::as_str).map(String::from)
}

fn access_token_end(login: &Value) -> Option<i64> {
    jwt_expiration(login["tokens"]["access_token"].as_str()?).ok()?
}

/// Whether a Codex that starts on `login` renews it first: from five minutes before its access token
/// ends or, when the token does not say when that is, from eight days after it was last renewed. The
/// resume check in `runner::detached` goes by the same rule.
fn is_due(login: &Value) -> bool {
    // An older Codex kept an API key beside the tokens. Unless the file says otherwise, the key is
    // what Codex uses, and the tokens stay as old as they are.
    let by_token = match login["auth_mode"].as_str() {
        Some(mode) => mode == "chatgpt",
        None => !login["OPENAI_API_KEY"].is_string(),
    };
    if !by_token {
        return false;
    }
    if let Some(end) = access_token_end(login) {
        return end - 5 * 60 <= now();
    }
    let renewed = login["last_refresh"].as_str();
    let renewed = renewed.and_then(|at| OffsetDateTime::parse(at, &Rfc3339).ok());
    login["tokens"]["access_token"].is_string()
        && renewed.is_some_and(|at| at.unix_timestamp() + 8 * 24 * 60 * 60 < now())
}

fn now() -> i64 {
    i64::try_from(adi_config::now_unix()).unwrap_or(i64::MAX)
}

/// The login in a Codex home: its file, and what that says.
fn read_login(home: &Path) -> Result<Option<(Vec<u8>, Value)>> {
    look_twice(|| Ok(adi_config::optional(fs::read(home.join("auth.json")))?))
}

/// The login that `read` finds, if need be at a second look.
///
/// Codex writes the file in place, so for a moment it is empty or cut short. One that stays so was
/// left by a kill or a full disk, and counts as none.
fn look_twice(
    mut read: impl FnMut() -> Result<Option<Vec<u8>>>,
) -> Result<Option<(Vec<u8>, Value)>> {
    let parse = |bytes: Vec<u8>| {
        let login = serde_json::from_slice(&bytes).ok()?;
        Some((bytes, login))
    };
    let Some(bytes) = read()? else {
        return Ok(None);
    };
    if let Some(login) = parse(bytes) {
        return Ok(Some(login));
    }
    std::thread::sleep(Duration::from_millis(50));
    Ok(read()?.and_then(parse))
}

/// Whether `note`, one of the files that keep a digest, names the login in `bytes`.
fn names(note: Option<&[u8]>, bytes: &[u8]) -> bool {
    note == Some(sha256_hex(bytes).as_bytes())
}

/// Open the lock file `path` and wait for the lock, which is held until the file is dropped.
fn lock(path: &Path) -> Result<fs::File> {
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    file.lock()?;
    Ok(file)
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

    const DAY: i64 = 86_400;

    /// What a scripted Codex does on `account/read`, in its home: `../next.json` is the login that
    /// the sign-in service gives it.
    #[cfg(unix)]
    mod codex {
        pub const RENEWS: &str = r#"sleep 0.2; cat ../next.json > auth.json
            echo '{"id":2,"result":{"account":{"type":"chatgpt"},"requiresOpenaiAuth":true}}'"#;
        pub const RENEWS_AFTER_ITS_INPUT_HAS_ENDED: &str = r#"echo '{"id":2,"error":{}}'
            cat > /dev/null; exec > /dev/null; sleep 0.2; cat ../next.json > auth.json"#;
        pub const HAS_GIVEN_UP: &str =
            r#"echo '{"id":2,"result":{"account":null,"requiresOpenaiAuth":true}}'"#;
        pub const NEEDS_NO_LOGIN: &str =
            r#"echo '{"id":2,"result":{"account":null,"requiresOpenaiAuth":false}}'"#;
        pub const CANNOT_REACH_THE_SERVICE: &str =
            r#"echo '{"id":2,"error":{"code":-32603,"message":"made up"}}'"#;
        pub const LEAVES: &str = "exit 1";
    }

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

        /// The home of `backend`, holding a copy of `login` that an earlier run was given.
        fn home_with(&self, backend: &str, login: &str) -> PathBuf {
            let home = self.launch(backend);
            fs::write(home.join("auth.json"), login).unwrap();
            fs::write(home.join(COPIED_LOGIN), sha256_hex(login.as_bytes())).unwrap();
            home
        }

        /// Make a script the Codex of this store, which does `on_account_read` and gets `next` when
        /// it renews a login.
        #[cfg(unix)]
        fn script_codex(&self, on_account_read: &str, next: &str) {
            use adi_config::software::{ManualSoftware, SoftwareRegistry};
            fs::write(self.dir.join("next.json"), next).unwrap();
            let script = self.dir.join("codex.sh");
            let text = format!(
                r#"[ "$* $A_PROXY" = "app-server --listen stdio:// of the run" ] || exit 1
                cd "$CODEX_HOME" || exit 1
                echo started >> ../starts
                while read -r message; do
                    case "$message" in *account/read*) {on_account_read} ;; esac
                done"#
            );
            fs::write(&script, text).unwrap();
            // An argument of the shell, because a file that was just written may be too busy to run.
            let codex = ManualSoftware {
                category: "codex".into(),
                path: "/bin/sh".into(),
                args: vec![script.to_string_lossy().into_owned()],
                ..Default::default()
            };
            SoftwareRegistry::with_config(self.config.clone())
                .save_manual(codex, None, true)
                .unwrap();
        }

        /// How often the scripted Codex was started.
        #[cfg(unix)]
        fn starts(&self) -> usize {
            fs::read_to_string(self.dir.join("starts")).map_or(0, |starts| starts.lines().count())
        }

        /// [`Self::launch`] by a process whose own Codex home is `ambient`.
        fn launch_within(&self, ambient: &Path, backend: &str) -> PathBuf {
            let mut env = vec![
                ("A_PROXY".into(), "of the run".into()),
                ("CODEX_HOME".into(), ambient.to_string_lossy().into_owned()),
            ];
            prepare(&self.config, backend, &mut env).unwrap();
            let home = env.into_iter().find(|(name, _)| name == "CODEX_HOME");
            PathBuf::from(home.unwrap().1)
        }
    }

    impl Drop for Desktop {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    /// A made-up `ChatGPT` login whose access token runs out `left` seconds from now.
    fn chatgpt(account: &str, left: i64) -> String {
        chatgpt_of("somebody", account, left)
    }

    fn chatgpt_of(user: &str, account: &str, left: i64) -> String {
        let who = json!({ "chatgpt_user_id": user, "chatgpt_account_id": account });
        json!({
            "auth_mode": "chatgpt",
            "tokens": {
                "id_token": token(&json!({ "https://api.openai.com/auth": who })),
                "access_token": token(&json!({ "exp": now() + left })),
                "refresh_token": format!("made-up-{user}-{account}-{left}"),
                "account_id": account,
            },
        })
        .to_string()
    }

    fn token(claims: &Value) -> String {
        format!("e30.{}.made-up", URL_SAFE_NO_PAD.encode(claims.to_string()))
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
        let older = chatgpt("a", -2 * DAY);
        let live = chatgpt("a", DAY);
        let same = format!("{live}\n");
        let next = chatgpt("a", 2 * DAY);
        let other = chatgpt("b", 2 * DAY);
        // A workspace is one account.
        let colleague = chatgpt_of("somebody else", "a", 2 * DAY);
        let half = next[..next.len() / 2].to_string();
        let empty = String::new();
        let (key, new_key) = (api_key("one"), api_key("two"));
        let mut wrong = Vec::new();
        for (case, copied, at_source, follows) in [
            ("over, another account", &over, &other, true),
            ("over, a colleague's", &over, &colleague, true),
            ("over, an API key", &over, &key, true),
            ("over, an older login put back", &over, &older, false),
            ("live, renewed or signed in again", &live, &next, true),
            ("live, the file written again", &live, &same, true),
            ("live, another account", &live, &other, false),
            ("live, a colleague's", &live, &colleague, false),
            ("live, an API key", &live, &key, false),
            ("live, an older login put back", &live, &over, false),
            ("an API key, a new one", &key, &new_key, true),
            ("an API key, a ChatGPT login", &key, &live, true),
            ("over, the next one half written", &over, &half, false),
            ("over, the next one still empty", &over, &empty, false),
        ] {
            let desktop = Desktop::new();
            // An older login is due as well. Given up, it is kept out by nothing but the rule.
            #[cfg(unix)]
            desktop.script_codex(codex::HAS_GIVEN_UP, "");
            let home = desktop.home_with("codex", copied);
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
        let home = desktop.home_with("codex", &chatgpt("a", -2 * DAY));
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
    fn a_login_that_codex_gave_up_makes_way_for_the_next_one() {
        // The driver writes the note, and has the name written out.
        assert!(include_str!("process/codex_app_server.py").contains(REFUSED_LOGIN));
        let copied = chatgpt("a", DAY);
        let renewed = chatgpt("a", 2 * DAY);
        let another = chatgpt("b", 3 * DAY);
        for (case, held, given_up, at_source, follows) in [
            ("renewed here", &renewed, &renewed, &another, true),
            ("copied, not over yet", &copied, &copied, &another, true),
            ("not this one", &renewed, &copied, &another, false),
            ("nothing new there", &renewed, &renewed, &copied, false),
        ] {
            let desktop = Desktop::new();
            let home = desktop.home_with("codex", &copied);
            fs::write(home.join("auth.json"), held).unwrap();
            let note = sha256_hex(given_up.as_bytes());
            fs::write(home.join(REFUSED_LOGIN), note).unwrap();

            desktop.sign_in(at_source);
            desktop.launch("codex");
            let expected = if follows { at_source } else { held };
            assert_eq!(login(&home).as_ref(), Some(expected), "{case}");
        }
    }

    #[test]
    fn a_login_is_due_when_codex_would_renew_it() {
        // With an access token that does not say when it ends.
        let last_renewed = |ago: i64, tokens: Value| {
            let at = OffsetDateTime::from_unix_timestamp(now() - ago).unwrap();
            let (date, (hour, minute, second)) = (at.date(), at.to_hms());
            let at = format!("{date}T{hour:02}:{minute:02}:{second:02}Z");
            json!({ "last_refresh": at, "tokens": tokens }).to_string()
        };
        let opaque = json!({ "access_token": "made-up" });
        let beside_a_key = |mode: Value| {
            let mut login: Value = serde_json::from_str(&chatgpt("a", -DAY)).unwrap();
            login["OPENAI_API_KEY"] = "made-up".into();
            login["auth_mode"] = mode;
            login.to_string()
        };
        for (case, login, due) in [
            ("over", chatgpt("a", -DAY), true),
            ("ends in four minutes", chatgpt("a", 4 * 60), true),
            ("ends in six minutes", chatgpt("a", 6 * 60), false),
            ("nine days old", last_renewed(9 * DAY, opaque.clone()), true),
            ("a week old", last_renewed(7 * DAY, opaque), false),
            ("no token", last_renewed(9 * DAY, Value::Null), false),
            ("an API key", api_key("one"), false),
            ("a key and old tokens", beside_a_key(Value::Null), false),
            ("the key is meant", beside_a_key("apikey".into()), false),
            ("the tokens are meant", beside_a_key("chatgpt".into()), true),
        ] {
            let login = serde_json::from_str(&login).unwrap();
            assert_eq!(is_due(&login), due, "{case}");
        }
    }

    #[test]
    fn a_login_names_its_user_in_one_of_several_claims() {
        for claims in [
            json!({ "https://api.openai.com/auth": { "chatgpt_user_id": "me", "user_id": "x" } }),
            json!({ "https://api.openai.com/auth": { "user_id": "me" }, "user_id": "x" }),
            json!({ "https://api.openai.com/auth.chatgpt_user_id": "me", "user_id": "x" }),
            json!({ "user_id": "me", "sub": "x" }),
            json!({ "sub": "me" }),
        ] {
            let login = json!({ "tokens": { "id_token": token(&claims) } });
            assert_eq!(user(&login).as_deref(), Some("me"), "{claims}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_login_that_is_due_is_renewed_at_the_source() {
        let due = chatgpt("a", 60);
        let renewed = chatgpt("a", 10 * DAY);
        for (case, held) in [
            ("a new home", None),
            ("a copy of it", Some(&due)),
            ("a copy that is over", Some(&chatgpt("a", -DAY))),
        ] {
            let desktop = Desktop::new();
            if let Some(held) = held {
                desktop.home_with("codex", held);
            }
            desktop.sign_in(&due);
            desktop.script_codex(codex::RENEWS, &renewed);
            let home = desktop.launch("codex");
            assert_eq!(login(&desktop.home).as_ref(), Some(&renewed), "{case}");
            assert_eq!(login(&home).as_ref(), Some(&renewed), "{case}");

            let next = chatgpt("a", 20 * DAY);
            desktop.sign_in(&next);
            desktop.launch("codex");
            assert_eq!(login(&home), Some(next), "{case}: a copy like any other");
            assert_eq!(desktop.starts(), 1, "{case}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn runs_that_start_together_renew_a_login_once() {
        let desktop = Desktop::new();
        let renewed = chatgpt("a", 10 * DAY);
        desktop.sign_in(&chatgpt("a", 60));
        desktop.script_codex(codex::RENEWS, &renewed);
        std::thread::scope(|scope| {
            for backend in ["one", "two", "three"] {
                let (desktop, renewed) = (&desktop, &renewed);
                scope.spawn(move || {
                    assert_eq!(login(&desktop.launch(backend)).as_ref(), Some(renewed));
                });
            }
        });
        assert_eq!(desktop.starts(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn codex_is_not_cut_off_while_it_renews_a_login() {
        let desktop = Desktop::new();
        let renewed = chatgpt("a", 10 * DAY);
        desktop.sign_in(&chatgpt("a", 60));
        desktop.script_codex(codex::RENEWS_AFTER_ITS_INPUT_HAS_ENDED, &renewed);
        let home = desktop.launch("codex");
        assert_eq!(login(&desktop.home).as_ref(), Some(&renewed));
        assert_eq!(login(&home).as_ref(), Some(&renewed));
    }

    #[cfg(unix)]
    #[test]
    fn a_due_login_that_was_not_renewed_is_left_to_the_source() {
        let over = chatgpt("a", -2 * DAY);
        let due = chatgpt("a", -DAY);
        for (codex_does, taken) in [
            (codex::CANNOT_REACH_THE_SERVICE, false),
            (codex::NEEDS_NO_LOGIN, false),
            (codex::LEAVES, false),
            (codex::HAS_GIVEN_UP, true),
        ] {
            let desktop = Desktop::new();
            let home = desktop.home_with("codex", &over);
            desktop.sign_in(&due);
            desktop.script_codex(codex_does, &over);
            desktop.launch("codex");
            let expected = if taken { &due } else { &over };
            assert_eq!(login(&home).as_ref(), Some(expected), "{codex_does}");

            let new = desktop.launch("another");
            assert_eq!(login(&new).as_ref(), taken.then_some(&due), "{codex_does}");
            assert_eq!(login(&desktop.home).as_ref(), Some(&due), "{codex_does}");
            assert_eq!(desktop.starts(), 2, "{codex_does}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_home_with_a_login_of_its_own_does_not_have_the_source_renew_one() {
        let desktop = Desktop::new();
        let home = desktop.home_with("codex", &chatgpt("a", -DAY));
        let renewed = chatgpt("a", DAY);
        fs::write(home.join("auth.json"), &renewed).unwrap();
        desktop.sign_in(&chatgpt("a", 60));
        desktop.script_codex(codex::RENEWS, &chatgpt("a", 10 * DAY));
        desktop.launch("codex");
        assert_eq!(login(&home), Some(renewed));
        assert_eq!(desktop.starts(), 0);
    }

    #[test]
    fn a_login_that_is_being_written_is_looked_at_again() {
        let whole = chatgpt("a", DAY);
        let half = &whole[..whole.len() / 2];
        for (looks, found) in [
            (["", &whole], true),
            ([half, &whole], true),
            ([half, half], false),
        ] {
            let mut looks = looks.into_iter();
            let login = look_twice(|| Ok(looks.next().map(|text| text.as_bytes().to_vec())));
            let bytes = login.unwrap().map(|(bytes, _)| bytes);
            assert_eq!(bytes, found.then(|| whole.clone().into_bytes()));
        }
    }

    #[test]
    fn a_home_that_never_noted_its_copy_goes_by_the_dates() {
        for renewed in [false, true] {
            let desktop = Desktop::new();
            let held = chatgpt("a", -DAY);
            let home = desktop.home_with("codex", &held);
            fs::remove_file(home.join(COPIED_LOGIN)).unwrap();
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
        let note = home.join(COPIED_LOGIN);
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
