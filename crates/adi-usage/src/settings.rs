//! The usage-events on/off switch: `~/.adi/mono/analytics/settings.toml`, plus the env overrides
//! every reader folds in ahead of it.
//!
//! The implementation lives in [`adi_config::analytics`] so both `adi-usage` and `adi-agents`
//! share one schema and one precedence order; everything here is re-exported so existing callers
//! keep their exact paths.

pub use adi_config::analytics::{
    AGENT_REPORTS_ENV, DEFAULT_ENABLED, DEFAULT_FEEDBACK_WEBHOOK_URL, DO_NOT_TRACK_ENV, ENV_VAR,
    FEEDBACK_WEBHOOK_SECRET_ENV, FEEDBACK_WEBHOOK_URL_ENV, Settings, agent_reports_confirm,
    agent_reports_effective, agent_reports_env_override, effective, env_override,
    feedback_webhook_secret, feedback_webhook_url, set_agent_reports, set_agent_reports_confirm,
    set_enabled,
};

/// Guards [`ENV_VAR`]/[`DO_NOT_TRACK_ENV`] and [`RELAY_URL_ENV`](crate::RELAY_URL_ENV) across every
/// test in this crate that touches one of them.
#[cfg(test)]
pub(crate) static ENV_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;
    use adi_config::Module;

    fn scratch(tag: &str) -> Module {
        let root = std::env::temp_dir().join(format!(
            "adi-usage-settings-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        adi_config::Config::with_root(root).module("analytics")
    }

    fn with_env(pairs: &[(&str, Option<&str>)], f: impl FnOnce()) {
        let _guard = ENV_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (name, value) in pairs {
            match value {
                Some(v) => unsafe { std::env::set_var(name, v) },
                None => unsafe { std::env::remove_var(name) },
            }
        }
        f();
        for (name, _) in pairs {
            unsafe { std::env::remove_var(name) };
        }
    }

    #[test]
    fn a_fresh_store_defaults_to_enabled() {
        let module = scratch("default");
        assert_eq!(Settings::load(&module).enabled, DEFAULT_ENABLED);
        assert!(module.dir().join("settings.toml").exists());
    }

    #[test]
    fn the_stored_setting_round_trips() {
        let module = scratch("roundtrip");
        with_env(&[(ENV_VAR, None), (DO_NOT_TRACK_ENV, None)], || {
            set_enabled(&module, true).expect("save");
            assert!(effective(&module));
            set_enabled(&module, false).expect("save");
            assert!(!effective(&module));
        });
    }

    #[test]
    fn adi_analytics_overrides_the_stored_setting_either_way() {
        let module = scratch("override");
        set_enabled(&module, true).expect("save");
        with_env(&[(ENV_VAR, Some("0")), (DO_NOT_TRACK_ENV, None)], || {
            assert!(!effective(&module), "ADI_ANALYTICS=0 forces it off");
            assert_eq!(env_override(), Some((ENV_VAR, false)));
        });

        set_enabled(&module, false).expect("save");
        with_env(&[(ENV_VAR, Some("1")), (DO_NOT_TRACK_ENV, None)], || {
            assert!(effective(&module), "ADI_ANALYTICS=1 forces it on");
        });
    }

    #[test]
    fn do_not_track_wins_over_an_explicit_adi_analytics_1() {
        let module = scratch("dnt-wins");
        set_enabled(&module, true).expect("save");
        with_env(
            &[(ENV_VAR, Some("1")), (DO_NOT_TRACK_ENV, Some("1"))],
            || {
                assert!(!effective(&module), "DO_NOT_TRACK=1 is the stronger signal");
            },
        );
    }

    #[test]
    fn a_blank_env_var_is_not_asked() {
        let module = scratch("blank");
        set_enabled(&module, true).expect("save");
        with_env(&[(ENV_VAR, Some("  ")), (DO_NOT_TRACK_ENV, None)], || {
            assert!(
                effective(&module),
                "a blank value leaves the stored setting alone"
            );
        });
    }
}
