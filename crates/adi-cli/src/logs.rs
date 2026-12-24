use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

use adi_events::{
    Events,
    diagnostics::{Diagnostic, Level, Query},
};
use clap::Subcommand;

#[derive(Debug, Subcommand)]
pub(crate) enum LogsCommand {
    /// Newest first; use --before with the last id for the next page.
    List {
        #[arg(long, default_value_t = 100)]
        limit: usize,
        #[arg(long)]
        before: Option<u64>,
        #[arg(long)]
        source: Option<String>,
        #[arg(long, value_parser = ["error", "warning", "info"])]
        level: Option<String>,
        #[arg(long)]
        search: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Report a process failure or informational event. Do not include credentials in context.
    Report {
        #[arg(long)]
        source: String,
        #[arg(long)]
        area: String,
        #[arg(long, default_value = "error", value_parser = ["error", "warning", "info"])]
        level: String,
        #[arg(long, default_value = "{}")]
        context: String,
        #[arg(long)]
        event_key: Option<String>,
        message: String,
    },
    /// Help written for a language model rather than for a person. Bare `llm` prints it too.
    Llm(crate::llm_help::LlmHelp),
}

fn level(value: &str) -> Level {
    match value {
        "warning" => Level::Warning,
        "info" => Level::Info,
        _ => Level::Error,
    }
}

pub(crate) fn run(store: Events, command: LogsCommand) -> Result<(), String> {
    match command {
        LogsCommand::Llm(_) => unreachable!("`llm` is answered in main"),
        LogsCommand::List {
            limit,
            before,
            source,
            level: severity,
            search,
            json,
        } => {
            let rows = store
                .diagnostics(&Query {
                    limit: Some(limit),
                    before,
                    source,
                    level: severity.as_deref().map(level),
                    search,
                })
                .map_err(|e| e.to_string())?;
            if json {
                crate::format::print_json(&rows);
            } else {
                for row in rows {
                    println!(
                        "{} {} {} [{} / {}] {}",
                        row.id,
                        row.recorded_at,
                        row.diagnostic.level.as_str(),
                        row.diagnostic.source,
                        row.diagnostic.area,
                        row.diagnostic.message
                    );
                }
            }
        }
        LogsCommand::Report {
            source,
            area,
            level: severity,
            context,
            event_key,
            message,
        } => {
            if source.trim().is_empty() || area.trim().is_empty() || message.trim().is_empty() {
                return Err("source, area and message must not be empty".into());
            }
            let diagnostic = Diagnostic {
                level: level(&severity),
                source,
                area,
                message,
                context: serde_json::from_str(&context).map_err(|e| e.to_string())?,
                event_key,
            };
            store.report(&diagnostic).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// How long a failed command waits for its diagnostic to be stored before it exits without it.
///
/// Every ADI process writes to that one database, so a write can wait on any of them and on the
/// disk, and whoever ran the command is waiting for its exit code meanwhile: a bot that looks for
/// a secret in its project first cannot fall back to the global one until the first lookup has
/// exited. Undisturbed, a write takes some tens of milliseconds.
const STORE_BUDGET: Duration = Duration::from_secs(1);

/// Keep command failures visible after the process exits, without writing to protocol stdout.
///
/// For a caller that exits straight afterwards: that is what ends a write that has outlasted
/// [`STORE_BUDGET`]. SQLite takes it as it takes any crash, with the locks gone and whatever was
/// not committed ignored. A write that is inside a system call the kernel does not interrupt, such
/// as a flush, still holds the exit up until that call returns.
pub(crate) fn report_error(message: &str) {
    eprintln!("error: {message}");
    let record = Diagnostic {
        level: Level::Error,
        source: "adi-mono".into(),
        area: "CLI".into(),
        message: message.chars().take(16000).collect(),
        context: serde_json::json!({"pid": std::process::id()}),
        event_key: None,
    };
    let stored = bounded(
        move || Events::open().report(&record).map_err(|e| e.to_string()),
        STORE_BUDGET,
    );
    if let Err(error) = stored {
        eprintln!("could not store CLI error: {error}");
    }
}

/// What `write` returns, or an error once it has taken longer than `budget`. It runs on a thread
/// of its own, which is then left behind still running: nothing can stop one from outside.
fn bounded(
    write: impl FnOnce() -> Result<(), String> + Send + 'static,
    budget: Duration,
) -> Result<(), String> {
    let (answer, answered) = mpsc::channel();
    std::thread::Builder::new()
        .name("cli-diagnostic".into())
        .spawn(move || {
            let _ = answer.send(write());
        })
        .map_err(|e| format!("no thread to write it on: {e}"))?;
    match answered.recv_timeout(budget) {
        Ok(result) => result,
        Err(RecvTimeoutError::Timeout) => {
            Err(format!("the store did not answer within {budget:?}"))
        }
        Err(RecvTimeoutError::Disconnected) => Err("the write panicked".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only a `bounded` that waits when it should not runs into this.
    const FAR_OFF: Duration = Duration::from_secs(30);

    /// A locked or stalled store must not decide when a failed command exits. The write here is
    /// let go only after `bounded` has returned.
    #[test]
    fn a_write_that_does_not_end_is_given_up_on() {
        let (release, released) = mpsc::channel::<()>();
        let stalled = move || {
            let _ = released.recv_timeout(FAR_OFF);
            Ok(())
        };
        let error = bounded(stalled, Duration::from_millis(10))
            .expect_err("it waited for a write that had not ended");
        drop(release);
        assert!(error.contains("10ms"), "{error}");
    }

    #[test]
    fn a_write_that_ends_is_answered_with_its_own_result() {
        assert_eq!(bounded(|| Ok(()), FAR_OFF), Ok(()));
        let failed = || Err("disk full".to_string());
        assert_eq!(bounded(failed, FAR_OFF), failed());
    }

    /// The command has already failed with an exit code of its own, which a panic in the store
    /// must not replace.
    #[test]
    fn a_write_that_panics_is_an_error() {
        let error = bounded(|| panic!("the store is broken"), FAR_OFF).unwrap_err();
        assert!(error.contains("panicked"), "{error}");
    }
}
