//! The shell a conversation keeps between `Bash` calls — on every engine, however it runs them.
//!
//! A `Bash` call used to be a shell of its own, so nothing a command set outlived it. The runs
//! showed what that cost: an agent working across two checkouts wrote the same
//! `FE=/Users/x/.adi/mono/projects/<uuid>/workspaces/main` prefix onto command after command,
//! paying for the path again on every line, because the variable it had just set was already gone.
//! [`crate::workspace::block`] meanwhile told it the opposite — that its working directory carries
//! over — which was a promise no engine actually kept for a whole conversation.
//!
//! So the state is carried across calls instead: the directory the last command ended in, and the
//! variables it exported. Two files per conversation, sidecars in the session's own `<id>.*`
//! namespace, which is what makes them disappear when the session is deleted without this module
//! being told.
//!
//! # One shell, however the run is answered
//!
//! [`Shell::script`] is what a `Bash` call actually runs, and there is one caller shape:
//! [`crate::backends::harness::tools`]. The adi loop calls those tools directly; every Claude
//! engine reaches the same ones over MCP (see [`crate::backends::mcp`]), because that CLI's own
//! `Bash` is never granted to a run and ours is served in its place.
//!
//! This replaced a `PreToolUse` hook that rewrote the CLI's `Bash` command in flight. The hook
//! worked, but it could only bend a *command* — never the tool's working directory, and never a
//! background call, whose recording would have landed after later commands had already made theirs
//! and left the conversation in the directory of a job that finished minutes ago. Owning the tool
//! outright has neither problem.
//!
//! # What carries, and what deliberately does not
//!
//! Only what the *conversation* changed. Each call notes the environment it was launched with
//! before it loads the carried one, and keeps the difference — so a variable the runner refreshes
//! between turns (a rotated secret, a re-composed prompt) reaches the command as the runner meant
//! it, while `export FE=…` from three calls ago is still set. A plain `FE=…` assignment is not
//! exported and does not carry; the tool description says so, because `export` is the one-word fix.
//!
//! What is carried is the shell's own state and nothing else's: the file tools keep resolving
//! relative paths against the run directory, whatever the shell has since been moved to. A `cd` is
//! therefore reported back when it happens, so the model is never guessing which of the two it just
//! moved.
//!
//! Unix only. Windows runs `cmd /C`, which has neither `export -p` nor a usable `trap`, so a call
//! there stays what every call used to be — a shell of its own.

use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

/// One conversation's shell state, as the two files holding it.
#[derive(Clone)]
pub(crate) struct Shell {
    /// The directory the last command ended in.
    cwd: PathBuf,
    /// The variables this conversation exported, as sourceable `export` lines.
    env: PathBuf,
}

impl Shell {
    /// The shell belonging to one session, as sidecars of that session's files.
    ///
    /// Keyed by *adi's* session id rather than the engine's, so one conversation has one shell
    /// whichever engine answers its turns, and the files sit where the session's own cleanup
    /// already looks.
    ///
    /// Named `<id>.shell-*` for the reason `crate::store` documents: a session owns its whole
    /// `<id>.*` namespace and is deleted by sweeping the prefix, so state parked inside it is
    /// cleaned up by machinery that has never heard of it. Files rather than a directory, because
    /// that sweep removes files.
    pub(crate) fn new(agent_dir: &Path, session_id: &str) -> Self {
        Self {
            cwd: agent_dir.join(format!("{session_id}.shell-cwd")),
            env: agent_dir.join(format!("{session_id}.shell-env")),
        }
    }

    /// The two files the state lives in — the recorded directory, then the exported variables.
    ///
    /// For [`super::pycode`], whose interpreter reads and writes the same pair so that a
    /// conversation has one location whichever of the two tools moved it. Anything else wants
    /// [`Self::script`], which is the only writer that knows the format it writes.
    #[cfg(unix)]
    pub(crate) fn files(&self) -> (&Path, &Path) {
        (&self.cwd, &self.env)
    }

    /// Where the next command starts: where the last one ended, or `home` — the run's own directory
    /// — when there was no last one, or when what it recorded is no longer a directory.
    ///
    /// Falling back rather than failing is deliberate: a conversation whose `cd` target has since
    /// been deleted is still a conversation, and the run directory is the one place it can always
    /// be resumed in.
    pub(crate) fn start_dir(&self, home: &Path) -> PathBuf {
        std::fs::read_to_string(&self.cwd)
            .map(|dir| PathBuf::from(dir.trim()))
            .ok()
            .filter(|dir| dir.is_dir())
            .unwrap_or_else(|| home.to_path_buf())
    }

    /// Where the shell ended up, when it recorded anything.
    pub(super) fn ended_in(&self) -> Option<PathBuf> {
        std::fs::read_to_string(&self.cwd)
            .map(|dir| PathBuf::from(dir.trim()))
            .ok()
            .filter(|dir| !dir.as_os_str().is_empty())
    }

    /// Where the shell ended up, but only when that is somewhere other than `start` — the answer to
    /// "did this command move me", which is the only time it is worth saying anything.
    ///
    /// Compared as resolved paths, because the recorded one is physical (`pwd -P`) while `start` is
    /// whatever the caller was handed. On a machine whose run directory reaches through a symlink —
    /// every macOS `/tmp` and `/var` path, to begin with — comparing them as written would report a
    /// move on the first command of every run, which is exactly the noise this is meant to replace.
    pub(super) fn moved_from(&self, start: &Path) -> Option<PathBuf> {
        let ended = self.ended_in()?;
        let resolve = |dir: &Path| std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        (resolve(&ended) != resolve(start)).then_some(ended)
    }

    /// `command` with the conversation's state loaded in front of it and **nothing recorded
    /// behind** — what a background job runs under.
    ///
    /// A job inherits where the conversation stands, which is what makes `cd /checkout` and then
    /// `Bash(background) make` mean what it reads like. It must not record, and that asymmetry is
    /// the whole point: a job outlives the call that started it, so its recording would land after
    /// however many later commands had already made theirs, and the conversation would silently
    /// inherit the directory of a job that finished minutes ago.
    #[cfg(unix)]
    pub(crate) fn inherit(&self, command: &str) -> String {
        format!("{}\n{command}", self.prologue(false))
    }

    /// Windows has no session shell — see the module docs.
    #[cfg(windows)]
    pub(crate) fn inherit(&self, command: &str) -> String {
        command.to_string()
    }

    /// Load the carried variables and walk to the recorded directory — the half both callers share.
    ///
    /// `baseline` also notes the launch environment, in a variable of the shell's own, so the
    /// recording at the end can keep the *difference*. Only [`Self::script`] records, so only it
    /// asks for one.
    #[cfg(unix)]
    fn prologue(&self, baseline: bool) -> String {
        let env = quote(&self.env);
        let cwd = quote(&self.cwd);
        // Taken *before* the carried state is loaded, so the difference kept at the end is
        // everything this conversation has ever exported, not just this call's. Grouped so that
        // the redirection covers the assignment too: a shell launched with tracing on prints it.
        let base = if baseline {
            "__adi_next=\"$__adi_env.$$.next\"\n\
             { __adi_base=$(export -p; echo __adi_end); } 2>/dev/null\n"
        } else {
            ""
        };
        format!(
            // `sh -n` first: a sourced file with a syntax error takes the whole shell down with it,
            // and this one is written from whatever the model exported.
            "__adi_env={env}\n\
             __adi_cwd={cwd}\n\
             {base}\
             if [ -f \"$__adi_env\" ] && sh -n \"$__adi_env\" 2>/dev/null; then . \"$__adi_env\"; fi\n\
             if [ -f \"$__adi_cwd\" ]; then __adi_to=$(cat \"$__adi_cwd\"); \
             if [ -d \"$__adi_to\" ]; then cd \"$__adi_to\" || true; fi; fi"
        )
    }

    /// `command` with the state around it: the carried variables loaded in front, the directory and
    /// the new variables recorded behind.
    ///
    /// The recording hangs off an `EXIT` trap so that it still happens when the command itself
    /// exits, and `$?` is captured as the trap's first act so the command's status is what the call
    /// returns. A command killed on timeout records nothing — it was killed precisely because it
    /// was not going to finish, and half of a shell's state is worse than none.
    ///
    /// The walk to the recorded directory is part of the script rather than the caller's business,
    /// because the tool that runs it has no say in where its own child starts.
    ///
    /// # The baseline never reaches the disk
    ///
    /// It holds every token the run was launched with, and nothing is certain to delete a file: a
    /// killed shell runs no trap, and neither does one that `exec` replaced. So it stays in the
    /// shell's memory and reaches the filter, [`CARRIED`], through a pipe. A here-document would be
    /// a file again: the bash 3.2 that macOS has for `sh` writes each one to `/var/tmp`. And it is
    /// unset ahead of the second listing, which it would be part of in a shell that was launched
    /// with `allexport` on.
    ///
    /// # The recording drops the command's own options, traps and functions
    ///
    /// They are still in force when the trap runs. `set -e` would end it at a `pwd` that fails, in
    /// a directory the command deleted, and report that as the command's status. `set -x` would
    /// put the baseline in the command's own trace, and `set -a` would have dash list its name even
    /// once it is unset. An `ERR` or `DEBUG` trap would print too, the second one into what is
    /// carried. A function called `echo` would run instead of the real one, but for `command`.
    #[cfg(unix)]
    pub(crate) fn script(&self, command: &str) -> String {
        format!(
            "{}\n\
             __adi_keep() {{\n\
             __adi_status=$?\n\
             {{ set +aex; trap - DEBUG ERR; }} 2>/dev/null\n\
             command pwd -P > \"$__adi_cwd\" 2>/dev/null\n\
             {{ command printf '%s\\n' \"$__adi_base\"; unset __adi_base; \
             export -p; command echo __adi_end; }} 2>/dev/null \
             | LC_ALL=C command awk '{CARRIED}' > \"$__adi_next\" 2>/dev/null \
             && command mv -f \"$__adi_next\" \"$__adi_env\" 2>/dev/null \
             || command rm -f \"$__adi_next\" 2>/dev/null\n\
             return \"$__adi_status\"\n\
             }}\n\
             trap __adi_keep EXIT\n\
             {command}",
            self.prologue(true)
        )
    }

    /// Windows has no session shell — see the module docs — so the command runs as written.
    #[cfg(windows)]
    pub(crate) fn script(&self, command: &str) -> String {
        command.to_string()
    }
}

/// What [`Shell::script`] records, as an `awk` program: of two `export -p` listings, each closed by
/// a line of `__adi_end`, the lines of the second that are not in the first.
///
/// It prints nothing, and fails, unless it has read both of them to the end. A listing arrives cut
/// short when a kill reaches the shell writing it before it reaches this, and next to half a
/// baseline the other half of the launch environment looks like something the command exported.
///
/// The names it leaves out are the shell's own. From `SHELLOPTS` on they are those that bash lets
/// nothing assign: carried, one of them would end each later call as it starts. All it takes is an
/// `export UID` for `docker compose`.
///
/// Run in the C locale, where any bytes are text. In a UTF-8 one the `awk` of macOS gives up at the
/// first value that is not, and the conversation would lose every variable it exported.
#[cfg(unix)]
const CARRIED: &str = r#"
$0 == "__adi_end" { ends++; next }
!ends { baseline[$0]; next }
$0 in baseline || /^(export|declare -x) (-a )?(PWD|OLDPWD|SHLVL|_|SHELLOPTS|BASHOPTS|BASH_VERSINFO|UID|EUID|PPID|ADI_TOOL_NOTICES)=/ { next }
{ carried = carried $0 "\n" }
END { if (ends != 2) exit 1; printf "%s", carried }"#;

/// How long after a scratch file was written a process may have started and still be taken for its
/// writer. The writer was running by then, so this only absorbs clock granularity: a recycled pid
/// is hours or days ahead of it.
const WRITER_SLACK: Duration = Duration::from_secs(60);

/// Delete the scratch files that ended commands left in the agents' directories under
/// `sessions_dir`, and say how many went.
///
/// Two kinds, both named after the process that wrote them. `<id>.shell-env.<pid>.next` is a
/// recording that was killed halfway. `<id>.shell-env.<pid>.base` is a whole launch environment,
/// tokens included, from a build of ADI that keeps the baseline in a file and loses track of it
/// whenever the command is killed.
///
/// Such a build may be running on this very store, so a file goes only once its writer cannot come
/// back for it: nothing has that pid, or what has it started later than the file was written.
/// Anything less certain stays for the next sweep. Judged by name and age alone, without opening
/// one, and best-effort throughout.
pub(crate) fn sweep(sessions_dir: &Path) -> usize {
    let list = |dir: &Path| std::fs::read_dir(dir).into_iter().flatten().flatten();
    let mut swept = 0;
    for agent in list(sessions_dir) {
        for file in list(&agent.path()) {
            let Some(writer) = file.file_name().to_str().and_then(writer_of) else {
                continue;
            };
            if has_ended(writer, &file) && std::fs::remove_file(file.path()).is_ok() {
                swept += 1;
            }
        }
    }
    swept
}

/// The pid in a scratch file's name, and `None` for a file that is not one.
fn writer_of(name: &str) -> Option<u32> {
    let stem = name
        .strip_suffix(".base")
        .or_else(|| name.strip_suffix(".next"))?;
    stem.rsplit_once(".shell-env.")?.1.parse().ok()
}

/// Whether the process that wrote `file` under the pid `writer` is certainly gone.
fn has_ended(writer: u32, file: &std::fs::DirEntry) -> bool {
    if !adi_osext::pid_alive(writer) {
        return true;
    }
    let (Some(started), Ok(written)) = (
        adi_osext::process_start_millis(writer),
        file.metadata().and_then(|meta| meta.modified()),
    ) else {
        return false;
    };
    (UNIX_EPOCH + Duration::from_millis(started))
        .duration_since(written)
        .is_ok_and(|later| later > WRITER_SLACK)
}

/// `path` as one single-quoted `sh` word. Everything inside single quotes is literal, so the only
/// character needing work is the quote itself.
#[cfg(unix)]
fn quote(path: &Path) -> String {
    format!("'{}'", path.display().to_string().replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("adi-shell-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    /// One command in the session shell, the way `tools::bash` runs it.
    #[cfg(unix)]
    fn sh(shell: &Shell, home: &Path, command: &str) -> Command {
        let mut cmd = Command::new("sh");
        cmd.arg("-c")
            .arg(shell.script(command))
            .current_dir(shell.start_dir(home));
        cmd
    }

    /// Run it and return everything it printed.
    #[cfg(unix)]
    fn call(shell: &Shell, home: &Path, command: &str) -> String {
        let out = sh(shell, home, command).output().expect("sh");
        let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
        text.push_str(&String::from_utf8_lossy(&out.stderr));
        text
    }

    /// The name of everything in `dir`.
    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .expect("read dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    #[cfg(unix)]
    fn an_exported_variable_and_a_cd_reach_the_next_call() {
        let home = scratch("carry");
        let elsewhere = home.join("workspaces/main");
        std::fs::create_dir_all(&elsewhere).expect("mkdir");
        let shell = Shell::new(&home, "conv");

        let first = call(
            &shell,
            &home,
            "export FE=\"$PWD/workspaces/main\"; cd \"$FE\"; echo set",
        );
        assert!(first.contains("set"), "{first}");

        // `$FE` was set from `$PWD`, which the shell reports physically — so is the directory it
        // recorded, and so is what the next call has to agree with.
        let there = std::fs::canonicalize(&elsewhere).expect("canonicalize");
        let there = there.to_str().expect("utf8");
        let second = call(&shell, &home, "echo \"$FE\"; pwd -P");
        assert!(second.contains(there), "{second}");
        assert_eq!(
            shell.ended_in(),
            Some(PathBuf::from(there)),
            "the recorded directory is where the command ended"
        );
        assert!(shell.moved_from(&shell.start_dir(&home)).is_none());

        let _ = std::fs::remove_dir_all(&home);
    }

    /// Only what the conversation changed is carried. The launch environment is dumped fresh on
    /// every call, so a variable the runner refreshes between turns is not overwritten by a copy
    /// frozen three calls ago.
    #[test]
    #[cfg(unix)]
    fn the_launch_environment_is_not_frozen_into_the_carried_state() {
        let home = scratch("delta");
        let shell = Shell::new(&home, "conv");
        call(&shell, &home, "export FE=/somewhere");

        let kept = std::fs::read_to_string(&shell.env).expect("the env file");
        assert!(kept.contains("FE="), "{kept}");
        for inherited in ["PATH=", "HOME=", "PWD="] {
            assert!(
                !kept.contains(inherited),
                "{inherited} was inherited, not set here: {kept}"
            );
        }

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    #[cfg(unix)]
    fn the_commands_exit_status_survives_the_recording() {
        let home = scratch("status");
        let shell = Shell::new(&home, "conv");
        // The second would have the 3 split away from a `return` that does not quote it.
        for command in ["exit 3", "IFS=3; exit 3"] {
            let status = sh(&shell, &home, command).status().expect("sh");
            assert_eq!(status.code(), Some(3), "{command}");
        }

        assert!(shell.ended_in().is_some());

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_vanished_directory_falls_back_to_the_run_directory() {
        let home = scratch("gone");
        let shell = Shell::new(&home, "conv");
        assert_eq!(shell.start_dir(&home), home, "nothing recorded yet");
        std::fs::write(&shell.cwd, "/no/such/place\n").expect("write");
        assert_eq!(shell.start_dir(&home), home);

        let _ = std::fs::remove_dir_all(&home);
    }

    /// A broken env file is skipped rather than taking the shell down with it — a sourced syntax
    /// error would otherwise end every command in the conversation, not just the one that wrote it.
    #[test]
    #[cfg(unix)]
    fn an_unparseable_carried_environment_is_ignored() {
        let home = scratch("broken");
        let shell = Shell::new(&home, "conv");
        std::fs::write(&shell.env, "export BROKEN='unterminated\n").expect("write");
        let out = call(&shell, &home, "echo still here");
        assert!(out.contains("still here"), "{out}");

        let _ = std::fs::remove_dir_all(&home);
    }

    /// The launch environment holds every token the run was given, and a command can be killed at
    /// any moment. So there must be no copy of it on disk to begin with, rather than one that is
    /// cleaned up at the end.
    #[test]
    #[cfg(unix)]
    fn a_running_or_killed_command_has_no_copy_of_its_environment_on_disk() {
        use std::io::BufRead as _;
        use std::process::Stdio;

        let home = scratch("killed");
        let shell = Shell::new(&home, "conv");
        // Held open by `read`, a builtin, so that the kill leaves no orphan behind.
        let mut child = sh(&shell, &home, "echo running; read -r _")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("sh");
        let mut line = String::new();
        std::io::BufReader::new(child.stdout.take().expect("stdout"))
            .read_line(&mut line)
            .expect("the command's own output");
        let while_it_ran = names(&home);
        child.kill().expect("kill");
        child.wait().expect("reap");

        assert_eq!(line, "running\n");
        assert_eq!(while_it_ran, Vec::<String>::new(), "while it ran");
        assert_eq!(names(&home), Vec::<String>::new(), "after the kill");

        let _ = std::fs::remove_dir_all(&home);
    }

    /// `exec` replaces the shell that would have recorded, and a command's own `EXIT` trap replaces
    /// the recording: neither may depend on it to tidy up.
    #[test]
    #[cfg(unix)]
    fn a_command_that_is_never_recorded_leaves_nothing_behind() {
        let home = scratch("unrecorded");
        let shell = Shell::new(&home, "conv");
        for command in ["exec true", "trap 'echo mine' EXIT"] {
            call(&shell, &home, command);
            assert_eq!(names(&home), Vec::<String>::new(), "{command}");
        }

        let _ = std::fs::remove_dir_all(&home);
    }

    /// Ends in a directory that is gone, which is where recording it fails.
    #[cfg(unix)]
    const LEAVES_A_DELETED_DIRECTORY: &str = "mkdir gone; cd gone; rmdir ../gone";

    /// A step of the recording that fails, or finds nothing to record, must not end it under the
    /// command's `set -e`, and must not stand in for the command's own status.
    #[test]
    #[cfg(unix)]
    fn a_commands_set_e_does_not_reach_the_recording() {
        let home = scratch("errexit");
        let shell = Shell::new(&home, "conv");
        call(&shell, &home, "export FE=/somewhere");
        for (command, status) in [
            ("unset FE", 0),
            ("exit 3", 3),
            (LEAVES_A_DELETED_DIRECTORY, 0),
        ] {
            let out = sh(&shell, &home, &format!("set -e; {command}"))
                .output()
                .expect("sh");
            assert_eq!(out.status.code(), Some(status), "{command}: {out:?}");
            assert_eq!(names(&home), ["conv.shell-cwd", "conv.shell-env"]);
        }
        let out = call(&shell, &home, "echo \"[$FE]\"");
        assert_eq!(out, "[]\n", "what it unset stays unset");

        let _ = std::fs::remove_dir_all(&home);
    }

    /// Nor do its traps, which `set -E` and `set -T` hand down to the recording. What a `DEBUG`
    /// trap prints there would be carried, and run by the next call.
    #[test]
    #[cfg(unix)]
    fn a_commands_own_traps_do_not_fire_in_the_recording() {
        let home = scratch("traps");
        let shell = Shell::new(&home, "conv");
        // Not every `sh` has these two, and one without them has nothing to hand down. Counting,
        // because a line that never changed would be in the baseline as well, and cancel out.
        let trapped = |option: &str, signal: &str| {
            let set = format!("set {option}; trap 'echo tripped $((n += 1))' {signal}");
            let out = call(
                &shell,
                &home,
                &format!(
                    "if ({set}) >/dev/null 2>&1; then {set}; fi; {LEAVES_A_DELETED_DIRECTORY}"
                ),
            );
            let kept = std::fs::read_to_string(&shell.env).expect("env file");
            assert_eq!(kept, "", "{signal}");
            out
        };
        assert_eq!(trapped("-E", "ERR"), "", "nothing in the command failed");
        trapped("-T", "DEBUG");

        let _ = std::fs::remove_dir_all(&home);
    }

    /// Nor do its functions. One that wraps `echo` must not cost the conversation its variables.
    #[test]
    #[cfg(unix)]
    fn a_commands_own_functions_do_not_run_in_the_recording() {
        let home = scratch("functions");
        let shell = Shell::new(&home, "conv");
        for name in ["pwd", "printf", "echo", "awk", "mv"] {
            call(
                &shell,
                &home,
                &format!("mkdir {name}; cd {name}; export FE={name}; {name}() {{ :; }}"),
            );
            let ended = shell.ended_in().expect("a recorded directory");
            assert!(ended.ends_with(name), "{name}: {ended:?}");
            let out = call(&shell, &home, "echo \"$FE\"");
            assert_eq!(out, format!("{name}\n"));
        }

        let _ = std::fs::remove_dir_all(&home);
    }

    /// The baseline is an argument of the recording's own commands, and a trace prints those.
    #[test]
    #[cfg(unix)]
    fn tracing_a_command_does_not_print_its_launch_environment() {
        let home = scratch("traced");
        let shell = Shell::new(&home, "conv");
        let trace = home.join("trace");
        for (command, options) in [
            ("set -x; echo ran", ""),
            // To a file, where the shell can: nothing the recording does to its output hides that.
            ("exec 5> trace; BASH_XTRACEFD=5; set -x; echo ran", ""),
            // From the first line on, by an environment that asks for it.
            ("echo ran", "xtrace"),
        ] {
            let mut cmd = sh(&shell, &home, command);
            cmd.env("ADI_SHELL_TEST_TOKEN", "launch-only");
            if !options.is_empty() {
                cmd.env("SHELLOPTS", options);
            }
            let out = cmd.output().expect("sh");
            let mut said = String::from_utf8_lossy(&out.stdout).into_owned();
            said.push_str(&String::from_utf8_lossy(&out.stderr));
            said.push_str(&std::fs::read_to_string(&trace).unwrap_or_default());
            assert!(said.contains("ran"), "{said}");
            assert!(!said.contains("launch-only"), "{command}: {said}");
        }

        let _ = std::fs::remove_dir_all(&home);
    }

    /// The baseline is a variable like any other, and a shell may export every one it assigns. It
    /// must not be listed as something the command exported, with all that is in it.
    #[test]
    #[cfg(unix)]
    fn an_exported_baseline_is_not_carried() {
        let home = scratch("exported");
        let shell = Shell::new(&home, "conv");
        // The second stands in for the first where `sh` takes no options from its environment.
        for (name, value) in [("SHELLOPTS", "allexport"), ("__adi_base", "")] {
            sh(&shell, &home, "set -a; export FE=/somewhere")
                .env("ADI_SHELL_TEST_TOKEN", "launch-only")
                .env(name, value)
                .output()
                .expect("sh");
            let kept = std::fs::read_to_string(&shell.env).expect("env file");
            assert!(kept.contains("FE="), "{name}: {kept}");
            assert!(!kept.contains("launch-only"), "{name}: {kept}");
            assert!(!kept.contains("__adi_base"), "{name}: {kept}");
        }

        let _ = std::fs::remove_dir_all(&home);
    }

    /// Carried, one of these would end every later call before its command ran.
    #[test]
    #[cfg(unix)]
    fn what_bash_lets_nothing_assign_is_not_carried() {
        for name in [
            "SHELLOPTS",
            "BASHOPTS",
            "BASH_VERSINFO",
            "UID",
            "EUID",
            "PPID",
        ] {
            let home = scratch("readonly");
            let shell = Shell::new(&home, "conv");
            call(&shell, &home, &format!("export {name} FE=/somewhere"));
            let out = call(&shell, &home, "echo \"still in $FE\"");
            assert_eq!(out, "still in /somewhere\n", "{name}");
            let _ = std::fs::remove_dir_all(&home);
        }
    }

    /// One variable that is not text in the caller's locale is no reason to lose the others, be it
    /// the runner's or the conversation's.
    #[test]
    #[cfg(unix)]
    fn a_variable_of_raw_bytes_does_not_stop_the_recording() {
        use std::os::unix::ffi::OsStrExt as _;

        let home = scratch("bytes");
        let shell = Shell::new(&home, "conv");
        for (raw, command, value) in [
            (&b"\xff\xfe"[..], "export FE=/a", "/a\n"),
            (b"", "export FE=/b RAW=$(printf '\\377\\376')", "/b\n"),
        ] {
            sh(&shell, &home, command)
                .env("LC_ALL", "en_US.UTF-8")
                .env("ADI_SHELL_TEST_BYTES", std::ffi::OsStr::from_bytes(raw))
                .output()
                .expect("sh");
            assert_eq!(call(&shell, &home, "echo \"$FE\""), value, "{command}");
        }

        let _ = std::fs::remove_dir_all(&home);
    }

    /// A kill can reach the shell writing the listings before the filter reading them. Wherever
    /// that cuts them off, the filter must not take what it never saw for something new.
    #[test]
    #[cfg(unix)]
    fn listings_that_were_cut_short_record_nothing() {
        use std::io::Write as _;
        use std::process::Stdio;

        let carried = |listings: &str| {
            let mut awk = Command::new("awk")
                .arg(CARRIED)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .expect("awk");
            let mut stdin = awk.stdin.take().expect("stdin");
            stdin.write_all(listings.as_bytes()).expect("write");
            drop(stdin);
            let out = awk.wait_with_output().expect("awk");
            let kept = String::from_utf8(out.stdout).expect("utf8");
            out.status.success().then_some(kept)
        };
        let whole = "export PWD='/'\nexport TOKEN='launch-only'\n__adi_end\n\
                     export FE='/x'\nexport PWD='/y'\nexport TOKEN='launch-only'\n__adi_end\n";
        assert_eq!(carried(whole).as_deref(), Some("export FE='/x'\n"));
        for cut in 0..whole.len() - "\n".len() {
            assert_eq!(carried(&whole[..cut]), None, "{:?}", &whole[..cut]);
        }
    }

    /// Everything looks new against a baseline that is missing, and writing everything down is the
    /// one thing the recording must never do.
    #[test]
    #[cfg(unix)]
    fn without_a_baseline_the_carried_variables_stay_as_they_were() {
        let home = scratch("no-baseline");
        let shell = Shell::new(&home, "conv");
        call(&shell, &home, "export FE=/somewhere");
        let before = std::fs::read_to_string(&shell.env).expect("env file");
        call(&shell, &home, "unset __adi_base; export BE=/elsewhere");
        assert_eq!(
            std::fs::read_to_string(&shell.env).expect("env file"),
            before
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_sweep_takes_the_scratch_of_ended_commands_and_nothing_else() {
        let sessions = scratch("sweep");
        let dir = sessions.join("solver");
        std::fs::create_dir_all(&dir).expect("agent dir");
        // One pid above any a kernel hands out, and one that is certainly in use: this test's own.
        let (gone, here) = (i32::MAX, std::process::id());
        let ended = [
            format!("1-a.shell-env.{gone}.base"),
            format!("1-a.shell-env.{gone}.next"),
            format!("1-b.shell-env.{here}.base"),
        ];
        let kept = [
            format!("1-a.{gone}.base"),
            "1-a.log".to_string(),
            "1-a.shell-cwd".to_string(),
            "1-a.shell-env".to_string(),
            "1-a.shell-env.base".to_string(),
            "1-a.shell-env.notes.base".to_string(),
            format!("1-c.shell-env.{here}.base"),
            format!("1-c.shell-env.{here}.next"),
        ];
        for name in ended.iter().chain(&kept) {
            std::fs::write(dir.join(name), "").expect("seed");
        }
        let started = adi_osext::process_start_millis(here).expect("this platform can say");
        let started = UNIX_EPOCH + Duration::from_millis(started);
        let written_before_this_started = |name: &str, by: Duration| {
            std::fs::File::options()
                .write(true)
                .open(dir.join(name))
                .and_then(|file| file.set_modified(started - by))
                .expect("backdate");
        };
        // The first is an earlier process's that had the same pid; the second is within what two
        // clocks may disagree by, so it may be this one's.
        written_before_this_started(&ended[2], WRITER_SLACK * 2);
        written_before_this_started(&kept[6], WRITER_SLACK / 2);

        assert_eq!(sweep(&sessions), ended.len());
        assert_eq!(names(&dir), kept);
        assert_eq!(sweep(&sessions), 0, "and there is nothing left to take");
        assert_eq!(sweep(&sessions.join("nowhere")), 0);

        let _ = std::fs::remove_dir_all(&sessions);
    }
}
