//! adi-dashboards — the on-disk contract of a dashboard directory.
//!
//! A dashboard is a bun-served frontend/backend pair under `~/.adi/mono/dashboards/<id>/`, and
//! everything about one that two subsystems have to agree on lives here: its `config.toml`
//! [`manifest`], the `.adi/hive.yaml` the supervisor and the front door both read — and the
//! one hostname its two services claim ([`hive`]) — and the [`bundle`] a dashboard becomes when
//! it travels: between machines over the mesh, or from a marketplace onto this one.
//!
//! The crate is the extraction of those rules from `adi-webapp-api`'s handlers, done when the
//! marketplace needed the same landing path the panel's import uses. Two implementations of
//! "put a dashboard on disk" would be two chances to get the path jail or the one-origin hive
//! file wrong, and the jail is the one that matters: a bundle is somebody else's directory.
//!
//! It owns *shapes and rules*, not policy. Deciding when a dashboard is migrated, listed, or
//! archived stays with the caller; this crate answers what a valid dashboard directory is and
//! what may be written into one.

pub mod bundle;
pub mod hive;
pub mod icon;
pub mod manifest;

pub use bundle::{
    BundleError, BundleFile, CollectError, DashboardBundle, DecodedFiles, KEPT_ON_IMPORT,
    MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, NEVER_BUNDLED_DIRS, NEVER_BUNDLED_ROOT_FILES,
    clear_imported, collect_files, decode_bundle, valid_id, write_import,
};
pub use hive::{
    API_PATH, HIVE_ARCHIVED, HIVE_LIVE, HOST_ZONE, HiveFile, WIDGET_DIR, WIDGET_PATH,
    dashboard_host, declared_host, has_widgets, hive_yaml, is_current, is_one_origin, parse_hive,
    preferred_host,
};
pub use icon::{
    IconBytes, IconError, MAX_ICON_BYTES, ROOT_ICON_CANDIDATES, ResolvedIcon, content_type_for_ext,
    delete_icon, ext_for_content_type, icon_url_for, is_image_url, read_icon, resolve_icon,
    write_icon,
};
pub use manifest::{CreatedFrom, Manifest, Widget, read_manifest, write_manifest};

/// Follow a project rename into the dashboards of a store: every one filed under `from`, archived
/// ones too, is re-filed under `to`. Returns how many changed, and a sentence for each whose
/// manifest could not be read or written, which is left as it was.
///
/// Only the value of `project` is replaced. [`write_manifest`] would put the file through
/// [`Manifest`], and so drop its comments and every key this build does not know. Nor does
/// [`read_manifest`] do for finding them: it takes a file that does not parse for an empty one, and
/// a dashboard would be left behind without a word.
#[must_use]
pub fn rename_project(config: &adi_config::Config, from: &str, to: &str) -> (usize, Vec<String>) {
    let mut changed = 0;
    let mut warnings = Vec::new();
    if from == to {
        return (changed, warnings);
    }
    let root = config.module("dashboards").dir().to_path_buf();
    let entries = match adi_config::optional(std::fs::read_dir(&root)) {
        Ok(entries) => entries,
        Err(e) => {
            warnings.push(format!(
                "dashboards may still point at the old id — they could not be listed: {e}"
            ));
            None
        }
    };
    for entry in entries.into_iter().flatten().flatten() {
        // The supervisor's own `hive.yaml` lives beside the dashboards; only dirs count.
        if !entry.path().is_dir() {
            continue;
        }
        let id = entry.file_name().to_string_lossy().into_owned();
        match refile(config, &id, from, to) {
            Ok(true) => changed += 1,
            Ok(false) => {}
            Err(why) => warnings.push(format!(
                "the dashboard {id} may still point at the old id — its config.toml {why}"
            )),
        }
    }
    (changed, warnings)
}

/// [`rename_project`] for the one dashboard `id`: whether it was filed under `from`, or what became
/// of its manifest.
fn refile(config: &adi_config::Config, id: &str, from: &str, to: &str) -> Result<bool, String> {
    #[derive(serde::Deserialize)]
    struct Filed {
        project: Option<toml::Spanned<String>>,
    }

    let dashboards = config.module("dashboards");
    let name = format!("{id}/config.toml");
    let unread = |e: &dyn std::fmt::Display| format!("could not be read: {e}");
    let path = dashboards.raw_path(&name);
    let Some(mut raw) =
        adi_config::optional(std::fs::read_to_string(path)).map_err(|e| unread(&e))?
    else {
        return Ok(false);
    };
    let filed: Filed = toml::from_str(&raw).map_err(|e| unread(&e.message()))?;
    let Some(project) = filed.project.filter(|project| project.get_ref() == from) else {
        return Ok(false);
    };
    raw.replace_range(project.span(), &toml::Value::from(to).to_string());
    dashboards
        .write_raw(&name, raw.as_bytes())
        .map_err(|e| format!("could not be written: {e}"))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use adi_config::Config;

    /// A store holding one dashboard for each `(id, manifest)`.
    fn store(tag: &str, dashboards: &[(&str, &str)]) -> Config {
        let root = std::env::temp_dir().join(format!(
            "adi-dashboards-rename-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        let config = Config::with_root(root);
        for (id, manifest) in dashboards {
            config
                .module("dashboards")
                .write_raw(&format!("{id}/config.toml"), manifest.as_bytes())
                .expect("write a manifest");
        }
        config
    }

    fn manifest(config: &Config, id: &str) -> String {
        let path = config.module("dashboards").dir().join(id);
        std::fs::read_to_string(path.join("config.toml")).expect("read a manifest")
    }

    /// The other places that say `old` are there to be left alone: a person's own words, and a key
    /// of the same name in a table this crate knows nothing of.
    #[test]
    fn rename_project_changes_the_project_of_a_manifest_and_nothing_else_in_it() {
        let filed = "# kept by hand\n\
             name = \"CRM\"\n\
             description = \"\"\"\n\
             project = \"old\"\n\
             \"\"\"\n\
             project = 'old' # the client's\n\
             theme = \"dark\"\n\
             archived_at = 1786839320\n\
             \n\
             [widget.chat]\n\
             url = \"/widget/chat\"\n\
             \n\
             [deploy]\n\
             project = \"old\"\n";
        let others = [
            ("theirs", "name = \"Theirs\"\nproject = \"other\"\n"),
            ("unfiled", "name = \"Unfiled\"\n"),
        ];
        let config = store("refile", &[&[("crm", filed)], &others[..]].concat());
        let root = config.module("dashboards").dir().to_path_buf();
        std::fs::create_dir(root.join("no-manifest")).expect("a dashboard without a manifest");
        std::fs::write(root.join("hive.yaml"), "imports: []\n").expect("the supervisor's file");

        assert_eq!(rename_project(&config, "old", "old"), (0, Vec::new()));
        assert_eq!(manifest(&config, "crm"), filed);

        assert_eq!(rename_project(&config, "old", "new"), (1, Vec::new()));
        assert_eq!(manifest(&config, "crm"), filed.replace("'old'", "\"new\""));
        for (id, before) in others {
            assert_eq!(manifest(&config, id), before);
        }

        assert_eq!(rename_project(&config, "old", "new"), (0, Vec::new()));
        let _ = std::fs::remove_dir_all(config.root());
    }

    #[test]
    fn rename_project_names_a_manifest_it_cannot_read_and_leaves_it_alone() {
        let broken = "name = [oh no\nproject = \"old\"\n";
        let filed = "project = \"old\"\n";
        let config = store("broken", &[("broken", broken), ("crm", filed)]);

        let (changed, warnings) = rename_project(&config, "old", "new");
        assert_eq!(
            changed, 1,
            "one broken manifest must not keep the others back"
        );
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert!(
            warnings[0].contains("the dashboard broken") && !warnings[0].contains('\n'),
            "{warnings:?}"
        );
        assert_eq!(manifest(&config, "broken"), broken);
        assert_eq!(
            read_manifest(&config.module("dashboards").dir().join("crm"))
                .project
                .as_deref(),
            Some("new")
        );
        let _ = std::fs::remove_dir_all(config.root());
    }

    #[test]
    fn rename_project_in_a_store_without_dashboards_is_nothing_to_report() {
        let config = store("none", &[]);
        assert_eq!(rename_project(&config, "old", "new"), (0, Vec::new()));
        assert!(!config.root().exists(), "and creates nothing");
    }
}
