//! Installing, updating, uninstalling and starting a bundle's elements — phase B (installing
//! part of a bundle, and provenance without one directory per element) and phase C (update
//! through uninstall) of the v2 marketplace.
//!
//! [`update`], [`uninstall_element`] and [`start_service`] are [`install`]'s own counterparts, one
//! ledger entry at a time: an update re-lands every installed element that is behind the clone's
//! fresh pin (per element, not all-or-nothing — a drifted element is left alone and reported,
//! [`Relanded`] is [`Landed`]'s mirror for it), an uninstall removes one element by its own kind's
//! ordinary path and drops it from the ledger, and starting a service copies its parked
//! `ServiceSpec` block into the target `hive.yaml`. None of the three touch the legacy
//! single-dashboard bundle (decision #6): it keeps no ledger, so [`read_ledger`] answers `None` for
//! it and [`update`]/[`uninstall_element`] refuse with [`Error::BundleNotInstalled`] — it keeps
//! updating through `crate::install::update`, by its own dashboard id, unchanged.
//!
//! [`install()`] is new code beside `crate::install`'s own pipeline, not a change to it (see that
//! document's "What v1's code assumes this design changes"): a v1 app moves one clone into one
//! directory with one `std::fs::rename`, and a general bundle's clone becomes zero, one, or many
//! store locations of at least three different shapes. The one exception is the legacy
//! single-dashboard bundle (decision #6), which this module detects and delegates to
//! [`crate::install::install`] wholesale rather than folding into the general case —
//! [`BundleOutcome::Legacy`] is how a caller tells the two apart.
//!
//! **Every kind lands through its own store's own write path** — `adi_agents::Agents::save`,
//! `adi_tools::Tools::create_file`, `adi_triggers::Triggers::save`, `adi_projects::Projects::
//! create_with_id`, `adi_agents::llm::LlmBackends::save`, `adi_embeddings::EmbeddingBackends::
//! save`, `adi_mcp::McpServers::save` — never a hand-rolled file write, so what lands can never
//! drift from the store's own invariants (`created_at`/`updated_at` stamped fresh, names
//! validated, and so on).
//!
//! **The two collision regimes** come down to one
//! question per kind: does landing under a fresh id ever leave a sibling's *structured* reference
//! — `bin_tools`, `mcp`, `backends[].backend`, `project` — silently pointing at a stranger's
//! pre-existing entry?
//!
//! * Agents, dashboards, triggers, and hive services: no. Nothing reads their id back out of a
//!   sibling's structured field, so `land_agent`/`land_dashboard`/`land_trigger`/`land_service`
//!   mint past a collision exactly like v1's dashboards.
//! * Tools, MCP servers, LLM backends, embedding backends, and the project scaffold: yes.
//!   `land_tool`/`land_mcp`/`land_llm`/`land_embedding`/`land_project` refuse a collision
//!   outright — the id an installed sibling's `bin_tools`/`mcp`/`backends`/`project` names is
//!   either exactly what the repository published, or that element simply did not land.
//!
//! Because a refuse-kind element only ever lands under its published name, **no cross-element
//! reference is ever rewritten**: an agent's `bin_tools = ["csv-import"]` is passed through
//! byte-for-byte, and it resolves correctly whenever the sibling tool landed at all. The one
//! rewrite this module does perform is `project`, which every kind's own manifest carries and
//! which a publisher cannot fill in honestly: it is
//! always struck from what the repository shipped and replaced with this bundle's own landed
//! project id, or `None` when this bundle carries no project scaffold at all.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::Marketplace;
use crate::address::{Address, ElementAddress};
use crate::error::{Error, Result};
use crate::git;
use crate::install::{self, entry_of};
use crate::kind::Kind;
use crate::layout::{self, Layout, LayoutElement};
use crate::manifest::BundleEntry;
use crate::scope::Scope;

/// The three dashboard entry points a fingerprint leaves out, as v1 leaves them out of its own drift
/// check (`crate::git::GENERATED`): the panel rewrites them in place, and one hash over a directory
/// cannot tell that from an edit. [`LedgerElement::files`] has them, and [`PANEL_STAMPS`] tells.
///
/// A build without that field leaves out the same three, so they stay as they are.
const GENERATED_DASHBOARD_FILES: [&str; 3] = [
    "frontend/index.html",
    "frontend/index.ts",
    "backend/index.ts",
];

/// The files the control panel generates in a dashboard, each with what it knows its own by: the
/// start of the stamp it writes into them. One without a stamp is the publisher's, and the panel
/// leaves it as it is.
///
/// The `*_STAMP_PREFIX` constants of `adi-webapp-api`'s `handlers::dashboards`, which this crate
/// cannot name: that one is built on top of it.
const PANEL_STAMPS: [(&str, &str); 4] = [
    ("frontend/index.html", "<!-- adi-shell:"),
    ("frontend/index.ts", "// adi-frontend-entry:"),
    ("backend/index.ts", "// adi-backend-entry:"),
    ("widget/index.ts", "// adi-widget-entry:"),
];

/// Where the permanent per-bundle state lives under the marketplace module, one directory level
/// per coordinate (`<marketplace>/<slug>`) rather than a single flattened id — the source and the
/// slug are each already one safe path segment, and joining them as a path costs nothing that
/// inventing a delimiter would not also have to pay for.
const BUNDLES_DIR: &str = "bundles";
const INSTALLS_DIR: &str = "installs";
const SERVICES_DIR: &str = "services";

/// One element as an install call answers for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ElementOutcome {
    /// Which of the ten kinds this is.
    pub kind: Kind,
    /// The published name — the file or directory stem the repository carried it under.
    pub name: String,
    /// The id it actually landed as, or `None` when it did not land at all (blocked by a
    /// collision, already installed from an earlier call, or a failure of its own).
    pub id: Option<String>,
    /// Whether the landed id differs from the published name — only ever `true` for a kind that
    /// mints freely on a collision (an agent, a dashboard, a trigger, a hive service).
    pub renamed: bool,
    /// Anything worth telling the operator about this one element: why it was blocked, that a
    /// repository-versioned stamp was dropped, that it failed outright.
    pub note: Option<String>,
    /// For a service element started as part of installing it (`start_it`): `Some(true)` when its
    /// block was copied into a live hive, `Some(false)` when starting it was attempted and
    /// refused, and `None` for an element that is not a service, did not land, or was installed
    /// without `start_it`.
    pub started: Option<bool>,
}

/// What installing a general (non-legacy) bundle answers with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BundleInstalled {
    /// The source's local name — the first half of `<marketplace>/<slug>`.
    pub marketplace: String,
    /// The bundle's published slug — the second half.
    pub slug: String,
    /// This bundle's own landed project id, or `None` when it carries no project scaffold (or the
    /// scaffold has not been installed yet).
    pub project: Option<String>,
    /// Every element this call considered, in the order [`Kind::ALL`] lists the kinds.
    pub elements: Vec<ElementOutcome>,
    /// Every declared secret name (an agent's `secrets`, a backend's `api_key_env`) that this
    /// machine does not have set, global or project scope both. Not a gate — every element lands
    /// regardless.
    pub missing_secrets: Vec<String>,
    /// One sentence per name in [`missing_secrets`](Self::missing_secrets), phrased for the
    /// operator, the same role v1's `Installed.notes` plays for a repository-versioned stamp.
    pub notes: Vec<String>,
}

/// What [`install()`] answers with — the legacy single-dashboard bundle is decision #6's named
/// exception, kept on v1's own mechanism verbatim rather than folded into the general shape above.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum BundleOutcome {
    /// A legacy v1 app repository — no kind directories, a dashboard at the root. Installed
    /// exactly as `crate::install::install` has always installed one: its own clone under
    /// `dashboards/<id>/`, its own `.adi/marketplace.json`, none of this module's ledger.
    Legacy(install::Installed),
    /// A general bundle, landed element by element through this module's own pipeline.
    Bundle(BundleInstalled),
}

/// One installed element, as the ledger keeps it: enough to answer "what does this bundle have
/// installed, and under what id" without re-reading every store — and, once phase C reads it, a
/// content fingerprint to notice an operator's edit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LedgerElement {
    pub kind: Kind,
    /// The published name — how a later call recognises "this element is already installed",
    /// independent of what it was minted or refused under.
    pub name: String,
    /// The id it landed as.
    pub id: String,
    /// A content fingerprint of what was last landed — sha-256, hex, of the bytes on disk for a
    /// flat-file kind, or of every tracked file (sorted, generated entry points excluded) for a
    /// dashboard or a template. [`update`] tells an edit by it, except where there are
    /// [`files`](Self::files).
    pub fingerprint: String,
    /// The files a dashboard shipped when it was last landed: the path of each inside it,
    /// `/`-separated, with the sha-256 of its contents. A dashboard keeps its data beside its code,
    /// and this is what tells the two apart.
    ///
    /// Empty for every other kind, and absent in a ledger that a build without this field wrote,
    /// which includes a newer ledger it has written back.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub files: BTreeMap<String, String>,
    /// The commit this one element stands at: the pin it was last read from, or one that no update
    /// could have brought it onto. Not simply the ledger's, because an update can land some
    /// elements and leave others on the release before, and those have to be offered the pin again.
    ///
    /// Absent in a ledger that a build without this field wrote, which includes a newer ledger it
    /// has written back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}

/// One bundle's whole install record, at `marketplace/installs/<marketplace>/<slug>.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ledger {
    pub marketplace: String,
    pub slug: String,
    pub repo: String,
    pub commit: String,
    pub branch: Option<String>,
    pub installed_at: u64,
    pub updated_at: Option<u64>,
    /// Every element installed from this bundle so far — never emptied while any element remains,
    /// growing across calls exactly as "installing one more element later" describes.
    pub elements: Vec<LedgerElement>,
}

impl Ledger {
    fn fresh(marketplace: &str, slug: &str, entry: &BundleEntry, pin: &git::Pin) -> Self {
        Self {
            marketplace: marketplace.to_string(),
            slug: slug.to_string(),
            repo: entry.repo.clone(),
            commit: pin.commit.clone(),
            branch: Some(pin.branch.clone()),
            installed_at: adi_config::now_unix(),
            updated_at: None,
            elements: Vec::new(),
        }
    }

    /// The id this bundle's own project scaffold landed as, if it has been installed at all.
    #[must_use]
    pub fn project_id(&self) -> Option<String> {
        self.elements
            .iter()
            .find(|e| e.kind == Kind::Project)
            .map(|e| e.id.clone())
    }

    /// Whether an element by this published name and kind is already recorded — the question that
    /// makes a second `install` call of the same bundle grow the ledger rather than re-land what
    /// is already there.
    fn find(&self, kind: Kind, name: &str) -> Option<&LedgerElement> {
        self.elements
            .iter()
            .find(|e| e.kind == kind && e.name == name)
    }

    /// The position of the ledger element an [`ElementAddress`] names — every kind matches by its
    /// published name, except the [`Kind::Project`] singleton, which the address carries no name
    /// for at all and the ledger keeps filed under the bundle's own slug instead. A position
    /// rather than the element itself, so a caller that is about to remove it never needs a second
    /// pass to relocate what it just found.
    fn position_addressed(&self, target: &ElementAddress) -> Option<usize> {
        self.elements.iter().position(|e| {
            e.kind == target.kind
                && (target.kind == Kind::Project || target.name.as_deref() == Some(e.name.as_str()))
        })
    }

    /// The first commit other than `pin` that anything here stands at — the install's own, else
    /// that of an element an update left where it was. `None` is an install wholly at `pin`.
    fn behind(&self, pin: &str) -> Option<&str> {
        std::iter::once(&self.commit)
            .chain(self.elements.iter().filter_map(|el| el.commit.as_ref()))
            .map(String::as_str)
            .find(|commit| !commit.eq_ignore_ascii_case(pin))
    }
}

/// One element's own outcome from an [`update`] call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ElementUpdateOutcome {
    pub kind: Kind,
    /// The published name — how [`update`] matches this ledger entry against the fresh pin's tree.
    pub name: String,
    /// The id it is landed as, unchanged by an update (only a fresh install ever mints one).
    pub id: String,
    /// Whether this element's content actually moved.
    pub changed: bool,
    /// Anything worth telling the operator: that it was left alone because it was edited, that an
    /// edit was overwritten because `--force` named it, that the new pin no longer publishes it.
    pub note: Option<String>,
}

impl ElementUpdateOutcome {
    /// What an element whose landed copy was not written answers.
    fn unchanged(el: &LedgerElement, note: Option<String>) -> Self {
        Self {
            kind: el.kind,
            name: el.name.clone(),
            id: el.id.clone(),
            changed: false,
            note,
        }
    }
}

/// What updating a general (non-legacy) bundle answers with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BundleUpdated {
    pub marketplace: String,
    pub slug: String,
    /// The commit this install stood at before the update — when an earlier update left only some
    /// of its elements behind, the one they were left at.
    pub from: String,
    /// The commit it stands at now.
    pub to: String,
    /// Whether there was anything to do. An install with every element at the pin already, and none
    /// of them forced, is not a failure, and nothing in it is touched. `true` does not say that
    /// each element moved: that is [`ElementUpdateOutcome::changed`], per element.
    pub changed: bool,
    /// Every installed element this call considered, in ledger order.
    pub elements: Vec<ElementUpdateOutcome>,
}

/// What [`uninstall_element`] answers with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ElementUninstalled {
    pub marketplace: String,
    pub slug: String,
    pub kind: Kind,
    pub name: String,
    pub id: String,
    /// Set when this was the last element the ledger carried: the ledger entry and the permanent
    /// clone were removed along with it.
    pub bundle_removed: bool,
    /// Anything worth telling the operator — a `runner.docker` service whose container keeps
    /// running, say.
    pub note: Option<String>,
}

/// What [`start_service`] answers with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ServiceStarted {
    pub marketplace: String,
    pub slug: String,
    pub name: String,
    pub id: String,
    /// The project whose `.adi/hive.yaml` the service's block now lives in, or `None` for the
    /// global `hive.yaml` — the bundle's own project, when it carries one.
    pub project: Option<String>,
}

/// One element's landing, before it is folded into an [`ElementOutcome`] and (on success) a
/// [`LedgerElement`].
enum Landed {
    Ok {
        id: String,
        fingerprint: String,
        /// [`LedgerElement::files`].
        files: BTreeMap<String, String>,
        renamed: bool,
        note: Option<String>,
    },
    /// A verbatim-or-refuse kind whose published name already names something else here.
    Blocked(String),
    /// Anything else that stopped this one element — a parse failure, a store's own validation
    /// refusal, an I/O error. Never the whole install's problem: the loop moves on to the next
    /// element, per "a failure partway leaves what landed landed".
    Failed(String),
}

/// One already-installed element's relanding, before it is folded into an
/// [`ElementUpdateOutcome`] and the row the ledger keeps for it.
enum Relanded {
    Ok {
        fingerprint: String,
        /// [`LedgerElement::files`].
        files: BTreeMap<String, String>,
        /// Whether the content on disk actually moved — fast-forwarding onto a pin that never
        /// touched this element is a success too, just not a change.
        changed: bool,
        note: Option<String>,
    },
    /// Left alone rather than overwritten: a drifted fingerprint without `--force`. The element
    /// stays behind the pin, so a later call that does force it finds something to do.
    Skipped(String),
    /// Left as it stands because no call could land it, forced or not: a kind with no in-place
    /// update path, an element the new pin no longer publishes, one that is no longer on this
    /// machine. The ledger takes it as at the pin, or the install would read as outdated for ever
    /// with nothing an operator can do about it.
    Kept(String),
    /// Anything else that stopped this one element's update — a parse failure, a store's own
    /// validation refusal, an I/O error. Never the whole update's problem, per the same rule
    /// [`Landed::Failed`] follows for a fresh install — and never recorded as done either: the
    /// element stays behind the pin and the next call tries it again.
    Failed(String),
}

/// Install `<marketplace>/<slug>` (the whole bundle) or `<marketplace>/<slug>/<kind>/<name>` (one
/// element of it): read the pinned tree, land every element the selection names into its real
/// store location, and record each one as it lands — an install that is cut short is finished by
/// the next call, which leaves what is on record as it stands.
///
/// `name` is the legacy single-dashboard bundle's own knob — what to call the copy — passed
/// straight through to [`crate::install::install`] when the tree turns out to be that shape, and
/// meaningless for a general bundle, whose every element lands under its published name (decision
/// #3's own reasoning). `start_it` applies to both shapes: a legacy app is started in the same
/// act, and a general bundle's hive service elements are copied live once everything has landed —
/// best-effort, so a service that refuses to start is reported on its own element rather than
/// failing the whole install.
///
/// # Errors
/// [`Error::BadSpec`] / [`Error::BadAddress`] for a malformed address, [`Error::UnknownSource`] /
/// [`Error::NotSynced`] / [`Error::UnknownApp`] for a bundle that is not cached, whatever
/// [`BundleEntry::validate`] refuses, [`Error::Store`] / [`Error::Io`] when there is a ledger here
/// already and it cannot be read, [`Error::Git`] for a clone failure, [`Error::CarriesRust`] for a
/// repository that ships Rust under a kind directory, [`Error::UnknownElement`] when a
/// single-element address names nothing the tree carries, [`Error::EmptyBundle`] when the tree
/// carries nothing installable at all, and [`Error::Config`] when an element that landed cannot be
/// recorded, which ends the call there. Every other way *one element* can fail is not one of these
/// — it is reported in that element's own [`ElementOutcome::note`], and the rest of the selection
/// still lands.
pub fn install(
    market: &Marketplace,
    spec: &str,
    name: &str,
    start_it: bool,
    scope: &Scope,
) -> Result<BundleOutcome> {
    let addr = Address::parse(spec)?;
    let config = market.config();
    let entry = entry_of(config, &addr.marketplace, &addr.slug)?;
    entry.validate()?;
    let projects = adi_projects::Projects::with_config(config.clone());
    if let Scope::Project(id) = scope
        && !matches!(projects.get(id), Ok(Some(_)))
    {
        return Err(Error::UnknownProject(id.clone()));
    }
    // Asked before the clone moves, so that an install over a ledger nobody here can read changes
    // nothing. Asked again below for what it says: reaching the pin can take a while, and another
    // install of this bundle may have recorded an element by then.
    load_ledger(market, &addr.marketplace, &addr.slug, scope)?;

    let clone_dir = bundle_dir(market, &addr.marketplace, &addr.slug, scope);
    let Standing { pin, behind } = ensure_clone(
        market,
        &addr.marketplace,
        &addr.slug,
        scope,
        &clone_dir,
        &entry,
    )?;
    let tree = layout::read_layout(&clone_dir, &entry.slug)?;

    if tree.legacy {
        if addr.element.is_some() {
            return Err(Error::UnknownElement(spec.to_string()));
        }
        // Decision #6: this shape keeps v1's mechanism verbatim. `crate::install::install` clones
        // its own copy under `dashboards/<id>/`, so the permanent clone this function just made at
        // `marketplace/bundles/…` is not what a legacy bundle uses — removed rather than left to
        // sit, since nothing will ever read it.
        let done = install::install(market, spec, name, start_it)?;
        let _ = std::fs::remove_dir_all(&clone_dir);
        // A v1 app is one dashboard, and a dashboard carries the same `project` field every other
        // kind does — so the operator's chosen scope still means something here, even though none
        // of this module's own machinery is involved.
        if let Some(project) = scope.project() {
            file_dashboard_under(&market.dashboards_dir().join(&done.id), project)?;
        }
        return Ok(BundleOutcome::Legacy(done));
    }

    let selected: Vec<&LayoutElement> = match &addr.element {
        None => tree.elements.iter().collect(),
        Some(target) => {
            let found = tree
                .elements
                .iter()
                .find(|e| e.kind == target.kind && e.name == target.name);
            match found {
                Some(el) => vec![el],
                // An element the catalog lists and the clone lacks is, on a clone that could not
                // be moved onto the pin, most likely one the pin added: the reason it is missing
                // is the move that failed, and "no such element" would send the reader to the
                // catalog instead of the network.
                None => {
                    return Err(match behind {
                        Some(why) => Error::Git(why),
                        None => Error::UnknownElement(spec.to_string()),
                    });
                }
            }
        }
    };
    if selected.is_empty() {
        return Err(Error::EmptyBundle(entry.slug.clone()));
    }

    let mut ledger = load_ledger(market, &addr.marketplace, &addr.slug, scope)?
        .unwrap_or_else(|| Ledger::fresh(&addr.marketplace, &addr.slug, &entry, &pin));

    // decision (ADI-MONO-237): a publisher's `project/config.toml` may set `require_project`,
    // enforced here — the one place every install call, whole-bundle or one element, passes
    // through before anything lands. `has_project` is true exactly when this call's elements will
    // be filed under a real project: the operator chose one (`scope.is_project()`), or an earlier
    // call already landed this bundle's own scaffold under this same scope. `landing_project_now`
    // is true when *this* call is about to attempt the scaffold itself — the whole bundle, or the
    // scaffold addressed on its own — which is the only other way a call can end this gate-free.
    // Neither, and there is no project for anything selected to land under: refused before
    // anything is touched, rather than filing a service (or anything else) with nowhere to be.
    let bundle_requires_project = requires_project_flag(&clone_dir, &tree);
    if bundle_requires_project {
        let has_project = scope.is_project() || ledger.project_id().is_some();
        let landing_project_now = selected.iter().any(|el| el.kind == Kind::Project);
        if !has_project && !landing_project_now {
            return Err(Error::ProjectRequired(addr.slug.clone()));
        }
    }
    // Still true after the check above when this call is the one expected to land the scaffold
    // under no operator-chosen project: if that landing fails (a stray collision, a bad
    // `project/config.toml`), every element ranked after it in this same call must not be filed
    // without one either — the loop below reads this to turn "continue landing anyway" into "stop
    // here and say why", one element short of the whole-transaction rollback the design otherwise
    // deliberately does not do.
    let project_gate =
        bundle_requires_project && scope.project().is_none() && ledger.project_id().is_none();

    // Landing order, not layout order: every kind whose id a sibling's structured field names —
    // the project, the tools, the two backend kinds — lands first, so that by the time an agent is
    // written, `bin_tools` and `backends[].backend` can be rewritten to the ids that really
    // landed. Nothing else in the store reads an agent's, a trigger's, a dashboard's or a
    // service's id back out of another element's field, so those four go last in any order.
    let mut ordered = selected;
    ordered.sort_by_key(|el| landing_rank(el.kind));

    let stores = Stores::open(market, config, &addr.marketplace, &addr.slug, scope);
    // Which project everything is filed under: the operator's choice when they made one, else the
    // bundle's own scaffold (decision #4 — the only project a publisher can honestly name is one
    // it brought itself).
    let mut project_id = scope
        .project()
        .map(str::to_string)
        .or_else(|| ledger.project_id());
    // Seeded from the ledger, so an agent installed *after* its tool still names the id that tool
    // actually landed under — this install's own rewrite map outlives the call that built it.
    let mut renames = Renames::from_ledger(&ledger);
    let mut outcomes = Vec::new();
    let mut missing_secrets: BTreeSet<String> = BTreeSet::new();

    for el in ordered {
        // The project scaffold is the one singleton — it carries no published name of its own, so
        // the bundle's own slug stands for it, the same way the address spells it with none.
        let name = el.name.clone().unwrap_or_else(|| addr.slug.clone());

        // The scaffold ranks first (`landing_rank`), so by the time a later element reaches this
        // point `project_id` already says whether it actually landed. It did not: nothing else in
        // this call gets filed with no project either, however `require_project` talked this call
        // into starting in the first place.
        if project_gate && el.kind != Kind::Project && project_id.is_none() {
            outcomes.push(ElementOutcome {
                kind: el.kind,
                name,
                id: None,
                renamed: false,
                note: Some(format!(
                    "not installed: {} requires a project, and its own scaffold did not land this \
                     call — see the project outcome above, then install with --new-project or \
                     --project <id>",
                    addr.slug
                )),
                started: None,
            });
            continue;
        }

        // An operator who named a destination has already answered the question the scaffold
        // exists to answer, and two projects for one install is not what they asked for.
        if el.kind == Kind::Project && scope.is_project() {
            outcomes.push(ElementOutcome {
                kind: el.kind,
                name,
                id: None,
                renamed: false,
                note: Some(format!(
                    "not created: this install is filed under {}, which you chose — the bundle's \
                     own project scaffold is only used when you install it globally",
                    scope.project().unwrap_or_default()
                )),
                started: None,
            });
            continue;
        }

        if let Some(already) = ledger.find(el.kind, &name) {
            renames.remember(el.kind, &name, &already.id);
            outcomes.push(ElementOutcome {
                kind: el.kind,
                name,
                id: Some(already.id.clone()),
                renamed: false,
                note: Some("already installed by an earlier call — left as it stands".to_string()),
                started: None,
            });
            continue;
        }

        let landed = stores.land(
            el,
            &clone_dir,
            project_id.as_deref(),
            &addr.slug,
            &mut missing_secrets,
            scope,
            &renames,
        );
        let (outcome, ledgered) = fold(el.kind, name.clone(), landed, &pin.commit);
        if el.kind == Kind::Project {
            project_id = ledgered.as_ref().map(|e| e.id.clone()).or(project_id);
        }
        if let Some(ledgered) = ledgered {
            renames.remember(el.kind, &name, &ledgered.id);
            ledger.elements.push(ledgered);
            // Not once at the end: an element that landed before the process died, or the disk
            // filled up, belongs to nobody unless it is on record, and the next install collides
            // with it. One that cannot be recorded ends the call before there are more of them.
            write_ledger(market, &addr.marketplace, &addr.slug, scope, &ledger)?;
        }
        outcomes.push(outcome);
    }

    if ledger.elements.is_empty() {
        // An install that had every element refused is listed all the same, as one holding none.
        write_ledger(market, &addr.marketplace, &addr.slug, scope, &ledger)?;
    }

    // Starting on install. A hive service arrives parked; when the caller asked to start it — the
    // panel's default, and the CLI without `--no-start` — copy each landed service's block into
    // its hive the way `start_service` does, best-effort. A service that refuses to start (no
    // build for this OS, a port already taken) is reported on its own element and never fails the
    // whole install, exactly as the legacy single-dashboard path has always treated `start_it`.
    if start_it {
        for outcome in &mut outcomes {
            if outcome.kind != Kind::Service || outcome.id.is_none() {
                continue;
            }
            let spec = format!(
                "{}/{}/{}/{}",
                addr.marketplace,
                addr.slug,
                Kind::Service,
                outcome.name
            );
            match start_service(market, &spec, scope) {
                Ok(_) => outcome.started = Some(true),
                Err(e) => {
                    outcome.started = Some(false);
                    let failed = format!("installed, but did not start: {e}");
                    outcome.note = Some(match outcome.note.take() {
                        Some(prev) => format!("{prev}; {failed}"),
                        None => failed,
                    });
                }
            }
        }
    }

    let mut notes: Vec<String> = missing_secrets
        .iter()
        .map(|name| {
            format!(
                "names {name}, which is not set — the bundle's elements that declare it will not \
                 work until you set it"
            )
        })
        .collect();
    if let Some(why) = behind {
        notes.push(format!(
            "installed from {}, not the catalog's current {} — {why}. Update the bundle once \
             that is fixed",
            git::short(&pin.commit),
            git::short(&entry.pin()),
        ));
    }

    Ok(BundleOutcome::Bundle(BundleInstalled {
        marketplace: addr.marketplace,
        slug: addr.slug,
        project: project_id,
        elements: outcomes,
        missing_secrets: missing_secrets.into_iter().collect(),
        notes,
    }))
}

/// The order elements land in, and it is load-bearing: a kind whose id a sibling names by value
/// has to be on disk before the sibling that names it is written (see [`Renames`]).
fn landing_rank(kind: Kind) -> u8 {
    match kind {
        Kind::Project => 0,
        Kind::Tool | Kind::Mcp | Kind::Binary => 1,
        Kind::Llm => 2,
        Kind::Embedding => 3,
        _ => 4,
    }
}

/// File an already-landed legacy dashboard under a project, the one thing an operator's chosen
/// scope can still mean for the v1 shape.
fn file_dashboard_under(dir: &Path, project: &str) -> Result<()> {
    let mut manifest = adi_dashboards::read_manifest(dir);
    manifest.project = Some(project.to_string());
    adi_dashboards::write_manifest(dir, &manifest)?;
    Ok(())
}

/// What one install landed each of its elements as, keyed by what the publisher called it.
///
/// This is the whole of the cross-element wiring problem. v2 solved it by never renaming the kinds whose ids get read back
/// out of a sibling's structured field: a tool, an LLM or embedding backend, or the project landed
/// verbatim or not at all, so `bin_tools = ["csv-import"]` was passed through byte for byte and
/// resolved by construction.
///
/// A second copy of the same bundle cannot have that. Every kind's ids live in one global
/// namespace, so the second `csv-import` can only be `csv-import-2` — and passing the publisher's
/// string through unchanged would point the second copy's agent at the *first* copy's tool, which
/// is the exact failure decision #3 refuses to risk. So a **project-scoped** install mints past the
/// collision and rewrites the references it just invalidated; a global one keeps refusing, because
/// there is nothing there to distinguish the copies (see [`Scope`]).
///
/// Only structured references are rewritten — `bin_tools`, `backends[].backend`, `project`. A
/// name inside a shell command or a dashboard's TypeScript is not something this can see, and the
/// design document says so out loud rather than pretending otherwise.
#[derive(Debug, Default)]
struct Renames {
    landed: Vec<(Kind, String, String)>,
}

impl Renames {
    /// Everything an earlier call already landed for this install — an agent installed on its own,
    /// months after the tool it names, still gets the right id.
    fn from_ledger(ledger: &Ledger) -> Self {
        Self {
            landed: ledger
                .elements
                .iter()
                .map(|e| (e.kind, e.name.clone(), e.id.clone()))
                .collect(),
        }
    }

    fn remember(&mut self, kind: Kind, name: &str, id: &str) {
        self.landed.retain(|(k, n, _)| !(*k == kind && n == name));
        self.landed.push((kind, name.to_string(), id.to_string()));
    }

    /// The id a published name landed under, or the name itself when this install never landed it
    /// — an unresolved reference is ordinary (an agent whose tool
    /// was left out simply has an empty bin), and a name nobody rewrote is the honest thing to
    /// leave in the file.
    fn resolve(&self, kind: Kind, name: &str) -> String {
        self.landed
            .iter()
            .find(|(k, n, _)| *k == kind && n == name)
            .map(|(_, _, id)| id.clone())
            .unwrap_or_else(|| name.to_string())
    }

    /// Apply the map to the two structured references an agent manifest carries.
    fn apply_to_agent(&self, manifest: &mut adi_agents::StoredAgentManifest) {
        for tool in &mut manifest.bin_tools {
            *tool = self.resolve(Kind::Tool, tool);
        }
        for server in &mut manifest.mcp {
            *server = self.resolve(Kind::Mcp, server);
        }
        for entry in &mut manifest.backends {
            entry.backend = self.resolve(Kind::Llm, &entry.backend);
        }
    }
}

/// Update `<marketplace>/<slug>`: move the bundle's own internal clone onto its manifest's current
/// pin, then re-apply every ledgered element from that clone into its live location — per element,
/// not all-or-nothing.
///
/// The clone is **reset** onto the pin, as an install does it: none of the operator's work is in
/// it, and only a reset can follow a publisher back to an earlier commit.
///
/// A flat-file or script element whose live fingerprint still matches what was last written is
/// fast-forwarded; one that has drifted (the operator edited it) is left alone and reported, unless
/// `force` names it — `(kind, published name)` pairs, exactly the coordinates [`LedgerElement`]
/// keeps. A dashboard gets the same treatment over the files it shipped ([`LedgerElement::files`]):
/// what the app keeps beside them is neither an edit nor the update's to touch, forced or not. A
/// project scaffold is never relanded in place: nothing in `adi_projects` exposes an in-place
/// rewrite of a project's name or description outside creation, so it is reported rather than
/// silently skipped.
///
/// An element that drifted or failed stays behind ([`LedgerElement::commit`]), and every later call
/// offers it the pin again whether or not the pin has moved since, passing over the elements that
/// are already there. `force` reaches those too, which is what repairs an element that a build
/// keeping one commit for the whole install recorded as updated when it was not.
///
/// Nothing here applies to the legacy single-dashboard bundle (decision #6): it keeps no ledger, so
/// [`read_ledger`] answers `None` for it and this refuses with [`Error::BundleNotInstalled`] —
/// exactly as it would for a slug nothing has ever installed. It keeps updating through
/// [`crate::install::update`], by its own dashboard id, unchanged.
///
/// # Errors
/// [`Error::BundleNotInstalled`] when nothing is installed from this address yet, [`Error::Store`] /
/// [`Error::Io`] when its ledger cannot be read, whatever [`entry_of`] and
/// [`BundleEntry::validate`] refuse, [`Error::Git`] when the internal clone cannot be moved onto
/// the pin, and [`Error::Config`] when an element that landed cannot be recorded, which ends the
/// call there. Anything one element's own relanding can fail on is reported in that element's own
/// [`ElementUpdateOutcome::note`] instead — the rest of the ledger still updates.
pub fn update(
    market: &Marketplace,
    marketplace: &str,
    slug: &str,
    scope: &Scope,
    force: &[(Kind, &str)],
) -> Result<BundleUpdated> {
    let config = market.config();
    let mut ledger = load_ledger(market, marketplace, slug, scope)?
        .ok_or_else(|| Error::BundleNotInstalled(marketplace.to_string(), slug.to_string()))?;
    let entry = entry_of(config, marketplace, slug)?;
    entry.validate()?;

    let clone_dir = bundle_dir(market, marketplace, slug, scope);
    let to = entry.pin();
    // Where an element whose row names no commit was read from. A ledger already at the pin does
    // not settle that it was the pin: an element installed later was read from wherever the clone
    // stood by then ([`ensure_clone`]), and that can be a release the pin has since gone back on.
    let unrecorded = git::head(&clone_dir)
        .filter(|_| ledger.commit.eq_ignore_ascii_case(&to))
        .unwrap_or_else(|| ledger.commit.clone());
    let branch = entry
        .branch()
        .or(ledger.branch.as_deref())
        .map(str::to_string);
    let pin = git::reset_to(&clone_dir, &to, branch.as_deref()).map_err(Error::Git)?;
    // Every row, not only the ones this call will land: the ledger's own commit is about to move
    // on, and a row left behind with none of its own would move on with it.
    for el in &mut ledger.elements {
        el.commit.get_or_insert_with(|| unrecorded.clone());
    }

    let behind = ledger.behind(&pin.commit).map(str::to_string);
    let is_forced = |el: &LedgerElement| {
        force
            .iter()
            .any(|(k, n)| *k == el.kind && *n == el.name.as_str())
    };
    if behind.is_none() && !ledger.elements.iter().any(is_forced) {
        // Nothing is behind, so nothing is re-read from the tree: every element answers exactly as
        // installed, the same "already at the pin" no-op v1's own update reports.
        let elements = ledger
            .elements
            .iter()
            .map(|el| ElementUpdateOutcome::unchanged(el, None))
            .collect();
        return Ok(BundleUpdated {
            marketplace: marketplace.to_string(),
            slug: slug.to_string(),
            from: pin.commit.clone(),
            to: pin.commit,
            changed: false,
            elements,
        });
    }

    let tree = layout::read_layout(&clone_dir, slug)?;
    // [`install`]'s own gate (ADI-MONO-237) never lets a bundle whose *current* pin requires a
    // project reach this call with no project filed for it — so reaching here with one anyway
    // means either the ledger predates the publisher adding the flag, or this update just moved
    // onto the first commit that sets it. Refused rather than quietly fast-forwarded in place:
    // there is no project to move it into without an operator's own choice, and silently
    // perpetuating (or newly creating) the violation is not this call's to do.
    if requires_project_flag(&clone_dir, &tree)
        && scope.project().is_none()
        && ledger.project_id().is_none()
    {
        return Err(Error::ProjectRequired(slug.to_string()));
    }
    let stores = Stores::open(market, config, marketplace, slug, scope);
    // The operator's own choice wins over the bundle's scaffold, exactly as it did at install.
    let project = scope
        .project()
        .map(str::to_string)
        .or_else(|| ledger.project_id());
    let renames = Renames::from_ledger(&ledger);
    let target_hive = target_hive_path(market, &stores.projects, project.as_deref())?;

    let mut outcomes = Vec::with_capacity(ledger.elements.len());
    for i in 0..ledger.elements.len() {
        let el = ledger.elements[i].clone();
        let forced = is_forced(&el);
        let at_pin = el
            .commit
            .as_deref()
            .is_some_and(|commit| commit.eq_ignore_ascii_case(&pin.commit));
        if at_pin && !forced {
            outcomes.push(ElementUpdateOutcome::unchanged(&el, None));
            continue;
        }
        let layout_el = tree.elements.iter().find(|le| {
            le.kind == el.kind
                && (el.kind == Kind::Project || le.name.as_deref() == Some(el.name.as_str()))
        });
        let relanded = match layout_el {
            None => {
                Relanded::Kept("no longer published at the new pin — left as it stands".to_string())
            }
            Some(layout_el) => stores.reland(
                &el,
                layout_el,
                &clone_dir,
                project.as_deref(),
                &target_hive,
                forced,
                &renames,
            ),
        };
        let (outcome, row) = fold_update(el, relanded, &pin.commit);
        if row != ledger.elements[i] {
            ledger.elements[i] = row;
            // As [`install`] does: an element relanded with no record of it reads as edited by
            // hand from then on. The ledger's own commit only moves once every element has had its
            // turn, so an update that is cut short still reads as one to make.
            write_ledger(market, marketplace, slug, scope, &ledger)?;
        }
        outcomes.push(outcome);
    }

    ledger.commit.clone_from(&pin.commit);
    ledger.branch = Some(pin.branch);
    ledger.updated_at = Some(adi_config::now_unix());
    write_ledger(market, marketplace, slug, scope, &ledger)?;

    Ok(BundleUpdated {
        marketplace: marketplace.to_string(),
        slug: slug.to_string(),
        from: behind.unwrap_or_else(|| pin.commit.clone()),
        to: pin.commit,
        changed: true,
        elements: outcomes,
    })
}

/// Uninstall one element of `<marketplace>/<slug>/<kind>/<name>` by its own kind's ordinary path,
/// drop it from the ledger, and leave every sibling
/// untouched. The ledger entry and the permanent clone go only once nothing from the bundle remains
/// installed anywhere.
///
/// # Errors
/// [`Error::BadAddress`] when `spec` names the whole bundle rather than one element (there is no
/// marketplace-wide uninstall verb), [`Error::BundleNotInstalled`] when nothing is installed from
/// this bundle, [`Error::ElementNotInstalled`] when the address names nothing in the ledger,
/// [`Error::Store`] / [`Error::Io`] when the ledger cannot be read, [`Error::EmbeddingInUse`] for an
/// embedding backend a consumer still resolves through, and [`Error::Store`] for anything else the
/// owning store refused.
pub fn uninstall_element(
    market: &Marketplace,
    spec: &str,
    scope: &Scope,
) -> Result<ElementUninstalled> {
    let addr = Address::parse(spec)?;
    let Some(target) = &addr.element else {
        return Err(Error::BadAddress(spec.to_string()));
    };
    let mut ledger = load_ledger(market, &addr.marketplace, &addr.slug, scope)?
        .ok_or_else(|| Error::BundleNotInstalled(addr.marketplace.clone(), addr.slug.clone()))?;
    let idx = ledger
        .position_addressed(target)
        .ok_or_else(|| Error::ElementNotInstalled(spec.to_string()))?;
    let element = ledger.elements[idx].clone();
    let config = market.config();

    let note = match element.kind {
        Kind::Agent => {
            adi_agents::Agents::with_config(config.clone())
                .delete(&element.id)
                .map_err(store_err)?;
            None
        }
        Kind::Tool => {
            let tools = adi_tools::Tools::with_config(config.clone());
            tools.archive(&element.id).map_err(store_err)?;
            tools.remove(&element.id).map_err(store_err)?;
            None
        }
        Kind::Trigger => {
            adi_triggers::Triggers::with_config(config.clone())
                .delete(&element.id)
                .map_err(store_err)?;
            None
        }
        Kind::Llm => {
            adi_agents::llm::LlmBackends::with_config(config.clone())
                .delete(&element.id)
                .map_err(store_err)?;
            None
        }
        Kind::Embedding => {
            uninstall_embedding(config, &element.id)?;
            None
        }
        Kind::Project => {
            adi_projects::Projects::with_config(config.clone())
                .remove(&element.id)
                .map_err(store_err)?;
            None
        }
        Kind::Dashboard => {
            uninstall_dashboard(&market.dashboards_dir(), &element.id)?;
            None
        }
        Kind::Service => uninstall_service(
            market,
            &addr.marketplace,
            &addr.slug,
            scope,
            &ledger,
            &element,
        )?,
        Kind::Template => {
            uninstall_template(&market.templates_dir(), &element.id)?;
            None
        }
        Kind::Mcp => {
            adi_mcp::McpServers::with_config(config.clone())
                .delete(&element.id)
                .map_err(store_err)?;
            None
        }
        Kind::Binary => {
            crate::binary::Binaries::with_config(config.clone())
                .remove(&element.id)
                .map_err(Error::Store)?;
            None
        }
    };

    ledger.elements.remove(idx);
    let bundle_removed = ledger.elements.is_empty();
    if bundle_removed {
        delete_ledger(market, &addr.marketplace, &addr.slug, scope);
        let _ = std::fs::remove_dir_all(bundle_dir(market, &addr.marketplace, &addr.slug, scope));
        let _ = std::fs::remove_dir_all(services_dir(market, &addr.marketplace, &addr.slug, scope));
        // Fails unless it is empty, which is the point: another project's copy keeps its clone
        // where it is, whether or not this build can read the ledger that goes with it.
        let _ = std::fs::remove_dir(bundle_root(market, &addr.marketplace, &addr.slug));
    } else {
        write_ledger(market, &addr.marketplace, &addr.slug, scope, &ledger)?;
    }

    Ok(ElementUninstalled {
        marketplace: addr.marketplace,
        slug: addr.slug,
        kind: element.kind,
        name: element.name,
        id: element.id,
        bundle_removed,
        note,
    })
}

/// Start a parked hive service: copy its `ServiceSpec` block out of `marketplace/services/…` into
/// the target `hive.yaml` — the bundle's own project, when it carries one, else the global hive —
/// under its landed key, and drop the parked file. From here the supervisor's own periodic re-read
/// picks it up and its `start:` policy governs it like any hand-written service.
///
/// Idempotent: starting a service that is already started (its parked file is already gone, and its
/// block is already in the target hive.yaml) answers the same outcome rather than erroring.
///
/// # Errors
/// [`Error::BadAddress`] when `spec` does not name one `service` element, [`Error::BundleNotInstalled`]
/// / [`Error::ElementNotInstalled`] when the address does not name an installed service,
/// [`Error::Store`] / [`Error::Io`] when the ledger cannot be read, and [`Error::Store`] when the
/// target hive.yaml cannot be read or written, or already names something under this service's key.
pub fn start_service(market: &Marketplace, spec: &str, scope: &Scope) -> Result<ServiceStarted> {
    let addr = Address::parse(spec)?;
    let Some(target) = &addr.element else {
        return Err(Error::BadAddress(spec.to_string()));
    };
    if target.kind != Kind::Service {
        return Err(Error::BadAddress(spec.to_string()));
    }
    let name = target.name.clone().unwrap_or_default();
    let ledger = load_ledger(market, &addr.marketplace, &addr.slug, scope)?
        .ok_or_else(|| Error::BundleNotInstalled(addr.marketplace.clone(), addr.slug.clone()))?;
    let Some(ledger_el) = ledger.find(Kind::Service, &name) else {
        return Err(Error::ElementNotInstalled(spec.to_string()));
    };
    let id = ledger_el.id.clone();
    let project = scope
        .project()
        .map(str::to_string)
        .or_else(|| ledger.project_id());
    let projects = adi_projects::Projects::with_config(market.config().clone());
    let target_hive = target_hive_path(market, &projects, project.as_deref())?;
    let parked_path =
        services_dir(market, &addr.marketplace, &addr.slug, scope).join(format!("{id}.yaml"));

    if !parked_path.is_file() {
        // Either already started, or nothing was ever parked here — the two look identical from
        // this side, and only the first is a state worth answering rather than refusing.
        if read_service_block(&target_hive, &id).is_some() {
            return Ok(ServiceStarted {
                marketplace: addr.marketplace,
                slug: addr.slug,
                name,
                id,
                project,
            });
        }
        return Err(Error::ElementNotInstalled(spec.to_string()));
    }

    if read_service_block(&target_hive, &id).is_some() {
        return Err(Error::Store(format!(
            "{id} already names a service in {} — remove or rename it there first",
            target_hive.display()
        )));
    }
    let text = std::fs::read_to_string(&parked_path)?;
    write_service_block(&target_hive, &id, &text)?;
    let _ = std::fs::remove_file(&parked_path);

    Ok(ServiceStarted {
        marketplace: addr.marketplace,
        slug: addr.slug,
        name,
        id,
        project,
    })
}

/// One general bundle's status for a listing: installed is a fraction of what the
/// manifest's own preview declares, and every field here is computed live off the ledger, the
/// current pin and the current secrets store — never stored and frozen at install time, the same
/// posture `outdated` and `missing_secrets` already take right after an install.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BundleStatus {
    /// How many elements the manifest's own preview lists — `0` when it publishes none at all,
    /// which is legal and simply means the listing has no denominator to show.
    pub declared: usize,
    /// Everything this bundle offers, installed or not: the union of what the manifest's preview
    /// declares and what any install of it actually landed, one row per `(kind, published name)`,
    /// in a fixed order ([`Kind::ALL`], then name). The catalogue — ids are never filled in here,
    /// because "what id did it land as" is a question about one install, not about the bundle.
    pub elements: Vec<BundleElementRow>,
    /// Every install of this bundle on this machine, global first and then one per project. More
    /// than one is ordinary: a bundle installed into two projects is two independent copies, each
    /// with its own pin, its own ledger and its own update.
    pub installs: Vec<BundleInstall>,
}

/// One install of one bundle — what it landed, where it is filed, and where it stands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BundleInstall {
    /// The project everything here is filed under, or `None` for the machine's global scope.
    pub project: Option<String>,
    /// The commit this install's own clone stands at — not the manifest's current pin, which is
    /// what [`outdated`](Self::outdated) compares it to.
    pub commit: String,
    /// Whether this install, or any one element of it an update has left where it was, stands
    /// behind the manifest's current pin. Per install: one project's copy may be behind while
    /// another's is current, which is the point of installing twice.
    pub outdated: bool,
    /// Every secret name an element of *this* install declares and this machine does not have set,
    /// read fresh off the landed files and the secrets store on every call.
    pub missing_secrets: Vec<String>,
    /// Every element this install landed, in ledger order, each with the id it landed as.
    pub elements: Vec<BundleElementRow>,
}

/// One row of [`BundleStatus::elements`] — a declared element, an installed one, or both at once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BundleElementRow {
    pub kind: Kind,
    /// The published name — the file or directory stem the repository carries it under, and the
    /// third address coordinate.
    pub name: String,
    /// The one line the manifest's preview publishes for it, when it publishes one at all — the
    /// preview is advisory, so this is absent whenever the manifest never described this element
    /// (an old-shape publisher, or one whose preview undersells what the tree actually carries).
    pub description: Option<String>,
    /// The id it landed as, for a row inside a [`BundleInstall`]. Always `None` in the catalogue.
    pub id: Option<String>,
    /// For a service row inside an install: `Some(true)` when its block is live in a hive,
    /// `Some(false)` when it is still parked and has never been started. `None` for a non-service
    /// row, and for every row in the catalogue — "is it running" is a question about one install.
    pub started: Option<bool>,
}

/// A general bundle's status for the listing — `None` only when there is truly nothing to say:
/// the manifest publishes no preview *and* nothing has been installed from it, which is exactly
/// what the legacy single-dashboard bundle looks like from here too (it keeps no ledger at all,
/// decision #6, and is shown through `crate::install::cached_apps` instead). A bundle that
/// declares a preview but has never been installed still answers `Some`, with an empty
/// [`installs`](BundleStatus::installs) — the preview is the only list there is to show before
/// anything is cloned (decision #2), and showing nothing for it would read as "this bundle carries
/// nothing" when the honest answer is "nothing here has been installed yet."
#[must_use]
pub fn status(
    market: &Marketplace,
    marketplace: &str,
    slug: &str,
    entry: &BundleEntry,
) -> Option<BundleStatus> {
    let declared = entry.elements();
    let ledgers = ledgers(market, marketplace, slug);
    if declared.is_empty() && ledgers.is_empty() {
        return None;
    }

    let description_of = |kind: Kind, name: &str| -> Option<String> {
        declared
            .iter()
            .find(|(k, el)| *k == kind && (kind == Kind::Project || el.name() == name))
            .and_then(|(_, el)| el.description().map(str::to_string))
    };

    // The catalogue: what the manifest declares, plus anything an install landed that it never
    // mentioned (installed by address, ahead of the publisher writing a preview for it).
    let mut elements: Vec<BundleElementRow> = declared
        .iter()
        .map(|(kind, el)| BundleElementRow {
            kind: *kind,
            // The project scaffold lands under the bundle's own slug, never under whatever name a
            // preview happened to give it — predict that here rather than showing a name nothing
            // will ever be filed as.
            name: if *kind == Kind::Project {
                slug.to_string()
            } else {
                el.name().to_string()
            },
            description: el.description().map(str::to_string),
            id: None,
            started: None,
        })
        .collect();
    for (_, ledger) in &ledgers {
        for el in &ledger.elements {
            let known = elements.iter().any(|row| {
                row.kind == el.kind && (el.kind == Kind::Project || row.name == el.name)
            });
            if !known {
                elements.push(BundleElementRow {
                    kind: el.kind,
                    name: el.name.clone(),
                    description: None,
                    id: None,
                    started: None,
                });
            }
        }
    }
    sort_rows(&mut elements);

    let pin = entry.pin();
    let installs = ledgers
        .into_iter()
        .map(|(scope, ledger)| {
            let parked = services_dir(market, marketplace, slug, &scope);
            let mut rows: Vec<BundleElementRow> = ledger
                .elements
                .iter()
                .map(|el| BundleElementRow {
                    kind: el.kind,
                    name: el.name.clone(),
                    description: description_of(el.kind, &el.name),
                    id: Some(el.id.clone()),
                    // A service parks at `<id>.yaml` until something starts it; once started the
                    // parked file is gone. That file's presence is the whole truth of "running?".
                    started: (el.kind == Kind::Service)
                        .then(|| !parked.join(format!("{}.yaml", el.id)).is_file()),
                })
                .collect();
            sort_rows(&mut rows);
            BundleInstall {
                project: scope.project().map(str::to_string),
                outdated: ledger.behind(&pin).is_some(),
                missing_secrets: live_missing_secrets(market.config(), &ledger),
                commit: ledger.commit.clone(),
                elements: rows,
            }
        })
        .collect();

    Some(BundleStatus {
        declared: declared.len(),
        elements,
        installs,
    })
}

/// The one order every list of elements is drawn in, wherever it is drawn: the kind order
/// [`Kind::ALL`] fixes, then the published name. The eye learns it once.
fn sort_rows(rows: &mut [BundleElementRow]) {
    rows.sort_by_key(|row| {
        (
            Kind::ALL
                .iter()
                .position(|k| *k == row.kind)
                .unwrap_or(Kind::ALL.len()),
            row.name.clone(),
        )
    });
}

/// Every declared secret name an installed element still lacks, read fresh rather than off
/// whatever was reported the moment it landed: an operator who sets a secret an hour later should
/// see the listing agree without reinstalling anything, and one who edits an agent's own
/// attachments in the panel should see *that* edit reflected too.
fn live_missing_secrets(config: &adi_config::Config, ledger: &Ledger) -> Vec<String> {
    let secrets = adi_secrets::Secrets::with_config(config.clone());
    let mut missing = BTreeSet::new();
    for el in &ledger.elements {
        match el.kind {
            Kind::Agent => {
                if let Ok(Some(agent)) = adi_agents::Agents::with_config(config.clone()).get(&el.id)
                {
                    for attachment in &agent.manifest.secrets {
                        if !secret_set(&secrets, attachment.project.as_deref(), &attachment.name) {
                            missing.insert(attachment.name.clone());
                        }
                    }
                }
            }
            Kind::Llm => {
                if let Ok(Some(backend)) =
                    adi_agents::llm::LlmBackends::with_config(config.clone()).get(&el.id)
                    && let Some(name) = backend.manifest.api_key_env.as_deref()
                    && !secret_set(&secrets, None, name)
                {
                    missing.insert(name.to_string());
                }
            }
            Kind::Embedding => {
                if let Ok(Some(backend)) =
                    adi_embeddings::EmbeddingBackends::with_config(config.clone()).get(&el.id)
                    && let Some(name) = backend.manifest.api_key_env.as_deref()
                    && !secret_set(&secrets, None, name)
                {
                    missing.insert(name.to_string());
                }
            }
            Kind::Mcp => {
                if let Ok(Some(server)) =
                    adi_mcp::McpServers::with_config(config.clone()).get(&el.id)
                {
                    for name in server.manifest.transport.required_secrets() {
                        if !secret_set(&secrets, server.manifest.project.as_deref(), &name) {
                            missing.insert(name);
                        }
                    }
                }
            }
            Kind::Tool
            | Kind::Dashboard
            | Kind::Service
            | Kind::Trigger
            | Kind::Project
            | Kind::Template
            | Kind::Binary => {}
        }
    }
    missing.into_iter().collect()
}

/// One handle per store a bundle might land an element into, opened once per [`install`] call
/// rather than once per element — cheap (every one of them is a thin wrapper over [`Config`]), and
/// it is what keeps [`install`] itself down to the address/layout/ledger bookkeeping.
struct Stores {
    agents: adi_agents::Agents,
    tools: adi_tools::Tools,
    triggers: adi_triggers::Triggers,
    projects: adi_projects::Projects,
    llm_backends: adi_agents::llm::LlmBackends,
    embedding_backends: adi_embeddings::EmbeddingBackends,
    mcp_servers: adi_mcp::McpServers,
    binaries: crate::binary::Binaries,
    secrets: adi_secrets::Secrets,
    dashboards_dir: PathBuf,
    parked_services_dir: PathBuf,
    templates_dir: PathBuf,
}

impl Stores {
    fn open(
        market: &Marketplace,
        config: &adi_config::Config,
        marketplace: &str,
        slug: &str,
        scope: &Scope,
    ) -> Self {
        Self {
            agents: adi_agents::Agents::with_config(config.clone()),
            tools: adi_tools::Tools::with_config(config.clone()),
            triggers: adi_triggers::Triggers::with_config(config.clone()),
            projects: adi_projects::Projects::with_config(config.clone()),
            llm_backends: adi_agents::llm::LlmBackends::with_config(config.clone()),
            embedding_backends: adi_embeddings::EmbeddingBackends::with_config(config.clone()),
            mcp_servers: adi_mcp::McpServers::with_config(config.clone()),
            binaries: crate::binary::Binaries::with_config(config.clone()),
            secrets: adi_secrets::Secrets::with_config(config.clone()),
            dashboards_dir: market.dashboards_dir(),
            parked_services_dir: services_dir(market, marketplace, slug, scope),
            templates_dir: market.templates_dir(),
        }
    }

    /// Dispatch one element to its kind's own landing function.
    ///
    /// `scope` reaches exactly three of them, and only to answer one question: may this element
    /// mint past a name that is already taken? A project-scoped install may (and rewrites its own
    /// references to match — see [`Renames`]); a global one may not (decision #3).
    fn land(
        &self,
        el: &LayoutElement,
        root: &Path,
        project: Option<&str>,
        bundle_slug: &str,
        missing_secrets: &mut BTreeSet<String>,
        scope: &Scope,
        renames: &Renames,
    ) -> Landed {
        let may_mint = scope.is_project();
        match el.kind {
            Kind::Agent => land_agent(
                &self.agents,
                root,
                el,
                project,
                &self.secrets,
                missing_secrets,
                renames,
            ),
            Kind::Tool => land_tool(&self.tools, root, el, project, may_mint),
            Kind::Dashboard => land_dashboard(&self.dashboards_dir, root, el, project),
            Kind::Llm => land_llm(
                &self.llm_backends,
                root,
                el,
                &self.secrets,
                missing_secrets,
                may_mint,
            ),
            Kind::Embedding => land_embedding(
                &self.embedding_backends,
                root,
                el,
                &self.secrets,
                missing_secrets,
                may_mint,
            ),
            Kind::Service => land_service(&self.parked_services_dir, root, el),
            Kind::Trigger => land_trigger(&self.triggers, root, el, project),
            Kind::Project => land_project(&self.projects, root, el, bundle_slug),
            Kind::Template => land_template(&self.templates_dir, root, el),
            Kind::Mcp => land_mcp(
                &self.mcp_servers,
                root,
                el,
                project,
                &self.secrets,
                missing_secrets,
                may_mint,
            ),
            Kind::Binary => land_binary(&self.binaries, root, el, project, may_mint),
        }
    }

    /// Dispatch one already-installed element to its kind's own update path — [`update`]'s
    /// per-element fast-forward, drift check included.
    fn reland(
        &self,
        ledger_el: &LedgerElement,
        layout_el: &LayoutElement,
        root: &Path,
        project: Option<&str>,
        target_hive: &Path,
        forced: bool,
        renames: &Renames,
    ) -> Relanded {
        if self.is_gone(ledger_el) {
            return Relanded::Kept("no longer on this machine — left alone".to_string());
        }
        match ledger_el.kind {
            Kind::Agent => reland_agent(
                &self.agents,
                root,
                layout_el,
                ledger_el,
                project,
                forced,
                renames,
            ),
            Kind::Tool => reland_tool(&self.tools, root, layout_el, ledger_el, forced),
            Kind::Dashboard => {
                reland_dashboard(&self.dashboards_dir, root, layout_el, ledger_el, forced)
            }
            Kind::Llm => reland_llm(&self.llm_backends, root, layout_el, ledger_el, forced),
            Kind::Embedding => {
                reland_embedding(&self.embedding_backends, root, layout_el, ledger_el, forced)
            }
            Kind::Service => reland_service(
                &self.parked_services_dir,
                target_hive,
                root,
                layout_el,
                ledger_el,
                forced,
            ),
            Kind::Trigger => {
                reland_trigger(&self.triggers, root, layout_el, ledger_el, project, forced)
            }
            // No public store API rewrites a project's name or description in place outside
            // creation (`adi_projects::Projects` has `archive`/`unarchive`/`rename`/`remove` and
            // nothing else) — reported rather than silently skipped, and never relanded, forced
            // or not (the v2 design names this a flat-file fast-forward like any other; the real
            // store gives it no such path).
            Kind::Project => Relanded::Kept(
                "a project scaffold's name and description cannot be changed after install — \
                 there is no in-place update for it in adi_projects — left as it stands"
                    .to_string(),
            ),
            Kind::Template => {
                reland_template(&self.templates_dir, root, layout_el, ledger_el, forced)
            }
            Kind::Mcp => reland_mcp(&self.mcp_servers, root, layout_el, ledger_el, forced),
            Kind::Binary => {
                reland_binary(&self.binaries, root, layout_el, ledger_el, project, forced)
            }
        }
    }

    /// Whether what this element landed as was removed here, for the kinds only an install can put
    /// back: relanding one writes into what is already there, `force` or not. The kinds that are
    /// one file in their store read as drifted instead, because forcing one does write it again,
    /// and [`reland_service`] answers for a service, which has two places to be.
    fn is_gone(&self, el: &LedgerElement) -> bool {
        match el.kind {
            Kind::Tool => matches!(self.tools.get(&el.id), Ok(None)),
            Kind::Binary => matches!(self.binaries.get(&el.id), Ok(None)),
            Kind::Dashboard => matches!(self.dashboards_dir.join(&el.id).try_exists(), Ok(false)),
            Kind::Template => matches!(self.templates_dir.join(&el.id).try_exists(), Ok(false)),
            Kind::Agent
            | Kind::Trigger
            | Kind::Llm
            | Kind::Embedding
            | Kind::Mcp
            | Kind::Service
            | Kind::Project => false,
        }
    }
}

/// Fold one element's [`Landed`] outcome into what the caller reports and — on success — what the
/// ledger keeps, `commit` being where the clone it was read from stood.
fn fold(
    kind: Kind,
    name: String,
    landed: Landed,
    commit: &str,
) -> (ElementOutcome, Option<LedgerElement>) {
    match landed {
        Landed::Ok {
            id,
            fingerprint,
            files,
            renamed,
            note,
        } => (
            ElementOutcome {
                kind,
                name: name.clone(),
                id: Some(id.clone()),
                renamed,
                note,
                started: None,
            },
            Some(LedgerElement {
                kind,
                name,
                id,
                fingerprint,
                files,
                commit: Some(commit.to_string()),
            }),
        ),
        Landed::Blocked(reason) => (
            ElementOutcome {
                kind,
                name,
                id: None,
                renamed: false,
                note: Some(reason),
                started: None,
            },
            None,
        ),
        Landed::Failed(reason) => (
            ElementOutcome {
                kind,
                name,
                id: None,
                renamed: false,
                note: Some(format!("did not install: {reason}")),
                started: None,
            },
            None,
        ),
    }
}

/// Fold one element's [`Relanded`] outcome into what [`update`] reports and the row the ledger
/// should keep from here on — moved to `pin`, or left behind it for a later call to retry.
fn fold_update(
    el: LedgerElement,
    relanded: Relanded,
    pin: &str,
) -> (ElementUpdateOutcome, LedgerElement) {
    match relanded {
        Relanded::Ok {
            fingerprint,
            files,
            changed,
            note,
        } => (
            ElementUpdateOutcome {
                changed,
                ..ElementUpdateOutcome::unchanged(&el, note)
            },
            LedgerElement {
                fingerprint,
                files,
                commit: Some(pin.to_string()),
                ..el
            },
        ),
        Relanded::Kept(reason) => (
            ElementUpdateOutcome::unchanged(&el, Some(reason)),
            LedgerElement {
                commit: Some(pin.to_string()),
                ..el
            },
        ),
        Relanded::Skipped(reason) => (ElementUpdateOutcome::unchanged(&el, Some(reason)), el),
        Relanded::Failed(reason) => (
            ElementUpdateOutcome::unchanged(&el, Some(format!("did not update: {reason}"))),
            el,
        ),
    }
}

/// The permanent clone: `marketplace/bundles/<marketplace>/<slug>/<scope>/` — kept rather than
/// discarded (decision #6 is the one shape that gets its own clone elsewhere, under
/// `dashboards/<id>/`).
///
/// One clone **per install**, not per bundle, because two installs of one bundle are allowed to
/// stand at two different commits: project A updates when its operator says so and project B does
/// not, and each one's `git log` has to answer for the files that are actually landed under it.
fn bundle_dir(market: &Marketplace, marketplace: &str, slug: &str, scope: &Scope) -> PathBuf {
    bundle_root(market, marketplace, slug).join(scope.key())
}

/// The directory every install of one bundle keeps its clone under — the parent [`bundle_dir`]
/// hangs the per-scope directories off, and what `uninstall_element` removes once the last install
/// of the bundle is gone.
fn bundle_root(market: &Marketplace, marketplace: &str, slug: &str) -> PathBuf {
    market
        .config()
        .module(crate::MODULE)
        .dir()
        .join(BUNDLES_DIR)
        .join(marketplace)
        .join(slug)
}

/// Where a hive service element parks until something starts it:
/// `marketplace/services/<marketplace>/<slug>/<scope>/<id>.yaml`, a file no supervisor glob
/// matches.
fn services_dir(market: &Marketplace, marketplace: &str, slug: &str, scope: &Scope) -> PathBuf {
    market
        .config()
        .module(crate::MODULE)
        .dir()
        .join(SERVICES_DIR)
        .join(marketplace)
        .join(slug)
        .join(scope.key())
}

fn ledger_raw_name(marketplace: &str, slug: &str, scope: &Scope) -> String {
    format!("{INSTALLS_DIR}/{marketplace}/{slug}/{}.json", scope.key())
}

/// Where v2's single ledger per bundle lived, before an install had a scope. Read on the miss path
/// only, and only for the global scope — every install that predates this change was a global one,
/// by construction.
fn legacy_ledger_raw_name(marketplace: &str, slug: &str) -> String {
    format!("{INSTALLS_DIR}/{marketplace}/{slug}.json")
}

/// Read one install's ledger, or `None` for a scope nothing has installed into yet — and for one
/// whose ledger is there and cannot be read, so this is for listing what is installed. A caller
/// about to change it has to tell the two apart, and asks `load_ledger`.
#[must_use]
pub fn read_ledger(
    market: &Marketplace,
    marketplace: &str,
    slug: &str,
    scope: &Scope,
) -> Option<Ledger> {
    load_ledger(market, marketplace, slug, scope).ok().flatten()
}

/// [`read_ledger`] for a caller about to change what is installed: a ledger that cannot be read is
/// an error, because taking it for an install that never happened starts a new one over it, and
/// what the old one listed belongs to nobody from then on.
///
/// Version skew is the ordinary way to get one. [`Kind`] refuses a name it does not know, so after
/// a downgrade a single element of a newer kind makes the whole ledger unreadable.
///
/// # Errors
/// [`Error::Io`] when the file cannot be read, and [`Error::Store`] when this build cannot make
/// sense of what is in it. Both name the file.
fn load_ledger(
    market: &Marketplace,
    marketplace: &str,
    slug: &str,
    scope: &Scope,
) -> Result<Option<Ledger>> {
    let module = market.config().module(crate::MODULE);
    let load = |name: &str| -> Result<Option<(Ledger, Vec<u8>)>> {
        let path = module.raw_path(name);
        let bytes = match module.read_raw(name) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return Ok(None),
            Err(adi_config::Error::Io(e)) => {
                let why = format!("reading {}: {e}", path.display());
                return Err(Error::Io(std::io::Error::new(e.kind(), why)));
            }
            Err(e) => return Err(e.into()),
        };
        let ledger = serde_json::from_slice(&bytes).map_err(|e| {
            Error::Store(format!(
                "{} is the record of what this bundle has installed, and this build cannot read \
                 it: {e}. Nothing was changed. A newer ADI may have written it — update ADI, then \
                 try again",
                path.display()
            ))
        })?;
        Ok(Some((ledger, bytes)))
    };

    let scoped = ledger_raw_name(marketplace, slug, scope);
    if let Some((ledger, _)) = load(&scoped)? {
        return Ok(Some(ledger));
    }
    if scope.is_project() {
        return Ok(None);
    }
    // A ledger written before installs had a scope: one per bundle, and global by construction.
    // Migrated in place the first time anything reads it, so the rest of this module only ever has
    // one shape to think about.
    let legacy = legacy_ledger_raw_name(marketplace, slug);
    let Some((ledger, bytes)) = load(&legacy)? else {
        return Ok(None);
    };
    if module.write_raw(&scoped, &bytes).is_ok() {
        let _ = std::fs::remove_file(module.raw_path(&legacy));
        migrate_legacy_clone(market, marketplace, slug);
    }
    Ok(Some(ledger))
}

/// Move a pre-scope clone (`bundles/<marketplace>/<slug>/.git`) down one level into the global
/// scope's own directory, so it is not the parent of every other install's.
///
/// Through a sibling directory rather than straight down, because a directory cannot be renamed
/// into itself. Best effort throughout: a failed migration leaves a bundle whose clone is simply
/// absent, and `ensure_clone` makes a fresh one at the pin the ledger already names.
fn migrate_legacy_clone(market: &Marketplace, marketplace: &str, slug: &str) {
    let root = bundle_root(market, marketplace, slug);
    if !root.join(".git").is_dir() {
        return;
    }
    let staging = root.with_extension("migrating");
    let _ = std::fs::remove_dir_all(&staging);
    if std::fs::rename(&root, &staging).is_err() {
        return;
    }
    if std::fs::create_dir_all(&root).is_err() {
        let _ = std::fs::rename(&staging, &root);
        return;
    }
    let _ = std::fs::rename(&staging, root.join(Scope::Global.key()));
}

/// Every install of one bundle on this machine whose ledger can be read, in a stable order: the
/// global one first (it is the one that existed before scopes did), then each project's by id.
#[must_use]
pub fn ledgers(market: &Marketplace, marketplace: &str, slug: &str) -> Vec<(Scope, Ledger)> {
    let module = market.config().module(crate::MODULE);
    let mut scopes: Vec<Scope> = Vec::new();
    // The global scope is asked for by name rather than read off the directory, because its
    // ledger may still be at the pre-scope path — and asking is what migrates it.
    if read_ledger(market, marketplace, slug, &Scope::Global).is_some() {
        scopes.push(Scope::Global);
    }
    let dir = module.raw_path(&format!("{INSTALLS_DIR}/{marketplace}/{slug}"));
    if let Ok(entries) = std::fs::read_dir(&dir) {
        let mut keys: Vec<String> = entries
            .filter_map(std::result::Result::ok)
            .filter_map(|e| {
                e.file_name()
                    .to_str()?
                    .strip_suffix(".json")
                    .map(str::to_string)
            })
            .filter(|key| key != crate::scope::GLOBAL_KEY)
            .collect();
        keys.sort();
        scopes.extend(keys.iter().map(|key| Scope::from_key(key)));
    }
    scopes
        .into_iter()
        .filter_map(|scope| {
            let ledger = read_ledger(market, marketplace, slug, &scope)?;
            Some((scope, ledger))
        })
        .collect()
}

fn write_ledger(
    market: &Marketplace,
    marketplace: &str,
    slug: &str,
    scope: &Scope,
    ledger: &Ledger,
) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(ledger)
        .map_err(|e| Error::Fetch(format!("encoding the install ledger: {e}")))?;
    market
        .config()
        .module(crate::MODULE)
        .write_raw(&ledger_raw_name(marketplace, slug, scope), &bytes)?;
    Ok(())
}

/// Drop one install's ledger file — [`uninstall_element`]'s last step once nothing that install
/// landed remains. Best-effort: a ledger that is already gone is not this function's problem.
fn delete_ledger(market: &Marketplace, marketplace: &str, slug: &str, scope: &Scope) {
    let module = market.config().module(crate::MODULE);
    let _ = std::fs::remove_file(module.raw_path(&ledger_raw_name(marketplace, slug, scope)));
    // A ledger still at the pre-scope path is the global install's, whichever project is leaving.
    if !scope.is_project() {
        let _ = std::fs::remove_file(module.raw_path(&legacy_ledger_raw_name(marketplace, slug)));
    }
}

/// Where [`ensure_clone`] left the permanent clone.
struct Standing {
    pin: git::Pin,
    /// Why the clone is not on the manifest's pin, when it is not: the pin could not be reached,
    /// so the install goes ahead from the commit already on disk.
    behind: Option<String>,
}

/// Clone the bundle's repository at its pinned commit into the permanent location, or bring the
/// clone already there onto the manifest's current pin — a bundle that gained elements since its
/// first install, or moved from the legacy v1 shape to v2, has to be read at the pin that carries
/// them.
///
/// An existing clone is **reset** onto the pin rather than fast-forwarded. Nothing of the
/// operator's lives in it — elements are copied out into their stores — so there is no local work
/// to protect, and a publisher rolling a bad release back to an earlier commit must not strand
/// every later install on "not a fast-forward". A pin that cannot be reached at all (offline
/// since the catalog last synced, most often) is not fatal either: the clone on disk still
/// installs what it carries, and [`Standing::behind`] says why it is not newer.
///
/// The no-Rust scan runs on every call, a clone that did not move included. A refusal after a
/// move leaves the clone standing at the refused pin, and [`update`] moves it with no scan at
/// all; a scan that ran only when this function moved something would let the next install read
/// exactly the tree just refused. A first clone is scanned while still *staged*, for the reason
/// v1's own `stage` never moves a rejected clone into the dashboards tree: a bundle refused whole
/// leaves nothing behind.
fn ensure_clone(
    market: &Marketplace,
    marketplace: &str,
    slug: &str,
    scope: &Scope,
    dest: &Path,
    entry: &BundleEntry,
) -> Result<Standing> {
    if dest.join(".git").is_dir() {
        let commit = git::head(dest)
            .ok_or_else(|| Error::Git(format!("{} is not a working clone", dest.display())))?;
        let target = entry.pin();
        let standing_at = |commit: String| git::Pin {
            commit,
            branch: git::branch(dest).unwrap_or_default(),
        };
        let standing = if commit.eq_ignore_ascii_case(&target) {
            Standing {
                pin: standing_at(commit),
                behind: None,
            }
        } else {
            match git::reset_to(dest, &target, entry.branch()) {
                Ok(pin) => Standing { pin, behind: None },
                Err(why) => Standing {
                    pin: standing_at(commit),
                    behind: Some(why),
                },
            }
        };
        layout::scan_for_rust(dest, &entry.slug)?;
        return Ok(standing);
    }
    let staging = market
        .config()
        .module(crate::MODULE)
        .dir()
        .join("staging")
        .join(format!("bundle-{marketplace}-{slug}-{}", scope.key()));
    let _ = std::fs::remove_dir_all(&staging);
    if let Some(parent) = staging.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let outcome = (|| -> Result<git::Pin> {
        let pin = git::clone_pinned(&entry.repo, &entry.pin(), entry.branch(), &staging)
            .map_err(Error::Git)?;
        layout::scan_for_rust(&staging, &entry.slug)?;
        Ok(pin)
    })();
    let pin = match outcome {
        Ok(pin) => pin,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(e);
        }
    };
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if let Err(e) = std::fs::rename(&staging, dest) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(Error::Io(e));
    }
    Ok(Standing { pin, behind: None })
}

// MARK: secrets — declared, never a value, diffed against what this machine actually has

/// Whether `name` is set for `project` (global when `None`) — through
/// [`adi_secrets::Secrets::resolve`], the same merge (project overrides global) a run gets its
/// environment from, so "missing" here means the same thing "missing" means at launch.
fn secret_set(secrets: &adi_secrets::Secrets, project: Option<&str>, name: &str) -> bool {
    secrets
        .resolve(project)
        .map(|resolved| resolved.contains_key(name))
        .unwrap_or(false)
}

// MARK: fingerprints — sha-256, hex, of what was actually written

fn fingerprint_bytes(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn fingerprint_file(path: &Path) -> String {
    fingerprint_bytes(&std::fs::read(path).unwrap_or_default())
}

/// The fingerprint of several files together — a tool's manifest and its script, say — sorted by
/// path first so the order two reads produce is never the filesystem's to decide.
fn fingerprint_files(paths: &[PathBuf]) -> String {
    let mut sorted = paths.to_vec();
    sorted.sort();
    let mut hasher = Sha256::new();
    for path in sorted {
        hasher.update(path.to_string_lossy().as_bytes());
        hasher.update([0]);
        hasher.update(std::fs::read(&path).unwrap_or_default());
        hasher.update([0]);
    }
    hex::encode(hasher.finalize())
}

/// The fingerprint of a dashboard's tracked files — every entry `adi_dashboards::collect_files`
/// walked, already sorted, the three generated entry points excluded so the panel's own rewrite of
/// them is never mistaken for an edit worth flagging (mirrors `crate::git::GENERATED`, which
/// excludes the same three from v1's own drift check).
fn fingerprint_dashboard_files(files: &[adi_dashboards::BundleFile]) -> String {
    let mut hasher = Sha256::new();
    for file in files {
        if GENERATED_DASHBOARD_FILES.contains(&file.path.as_str()) {
            continue;
        }
        hasher.update(file.path.as_bytes());
        hasher.update([0]);
        hasher.update(file.contents.as_bytes());
        hasher.update([0]);
    }
    hex::encode(hasher.finalize())
}

// MARK: update — the note shared by every relanding kind's drift check

/// What every `reland_*` function answers when the live fingerprint has drifted from the ledger's
/// and `force` did not name this element — v1's `Dirty` refusal, scoped to one element.
fn drift_note() -> String {
    "edited since it was installed or last updated — left alone; update this element with --force \
     to overwrite the edit and lose it"
        .to_string()
}

/// What an update answers when it would replace the database at `path` of an app that is started.
fn open_database_note(path: &str) -> String {
    format!(
        "{path} is a database that the running app may have open — stop the app and update again"
    )
}

/// The note a successful reland carries when it overwrote a drifted element anyway, because
/// `force` named it — `None` when there was nothing to overwrite in the first place.
fn forced_note(was_dirty: bool) -> Option<String> {
    was_dirty.then(|| "forced over a local edit — the edit is gone".to_string())
}

// MARK: hive service blocks — one key inside a hive.yaml's `services:` mapping, read generically
// so every field this crate does not model survives (the same reasoning `create_service` in
// `adi-webapp-api` already applies to the same file).

/// The raw YAML of `services.<key>` in the hive.yaml at `path`, or `None` when the file, the
/// mapping, or the key itself is not there.
fn read_service_block(path: &Path, key: &str) -> Option<String> {
    find_service_block(path, key).ok().flatten()
}

/// [`read_service_block`] for a caller that acts on the service being gone, which a hive.yaml that
/// cannot be read — one an operator is halfway through editing, say — does not tell it.
///
/// # Errors
/// [`Error::Io`] when the file is there and cannot be read, [`Error::Store`] when it is not YAML.
fn find_service_block(path: &Path, key: &str) -> Result<Option<String>> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(Error::Io(e)),
    };
    let not_yaml = |e| Error::Store(format!("{} does not parse: {e}", path.display()));
    let doc: serde_yaml_ng::Value = serde_yaml_ng::from_str(&raw).map_err(not_yaml)?;
    doc.get("services")
        .and_then(serde_yaml_ng::Value::as_mapping)
        .and_then(|services| services.get(key))
        .map(|block| serde_yaml_ng::to_string(block).map_err(not_yaml))
        .transpose()
}

/// Insert or overwrite `services.<key>` in the hive.yaml at `path` with `block_yaml`, creating the
/// file (and the `services:` mapping) if neither exists yet, and leaving every other key exactly as
/// it was.
///
/// # Errors
/// [`Error::Store`] when the existing file, once read, is not a YAML mapping, or `block_yaml`
/// itself does not parse; [`Error::Io`] on a read or write failure.
fn write_service_block(path: &Path, key: &str, block_yaml: &str) -> Result<()> {
    use serde_yaml_ng::{Mapping, Value as Yaml};

    let raw = std::fs::read_to_string(path).unwrap_or_default();
    let mut doc: Yaml = if raw.trim().is_empty() {
        Yaml::Mapping(Mapping::new())
    } else {
        serde_yaml_ng::from_str(&raw)
            .map_err(|e| Error::Store(format!("parsing {}: {e}", path.display())))?
    };
    let value: Yaml = serde_yaml_ng::from_str(block_yaml)
        .map_err(|e| Error::Store(format!("re-parsing the service before writing it: {e}")))?;
    let Yaml::Mapping(root) = &mut doc else {
        return Err(Error::Store(format!(
            "{} is not a YAML mapping",
            path.display()
        )));
    };
    let services = root
        .entry(Yaml::String("services".to_string()))
        .or_insert_with(|| Yaml::Mapping(Mapping::new()));
    let Yaml::Mapping(services) = services else {
        return Err(Error::Store(format!(
            "{}'s services is not a mapping",
            path.display()
        )));
    };
    services.insert(Yaml::String(key.to_string()), value);

    let text = serde_yaml_ng::to_string(&doc)
        .map_err(|e| Error::Store(format!("encoding {}: {e}", path.display())))?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, text)?;
    Ok(())
}

/// Remove `services.<key>` from the hive.yaml at `path`. Answers the raw YAML of what was removed
/// (which is what a caller reads to decide whether it was a `runner.docker` service worth a note),
/// or `None` when the file, the mapping, or the key was never there.
///
/// # Errors
/// [`Error::Store`] when the file, once read, is not a YAML mapping; [`Error::Io`] on a write
/// failure.
fn drop_service_block(path: &Path, key: &str) -> Result<Option<String>> {
    use serde_yaml_ng::Value as Yaml;

    let Ok(raw) = std::fs::read_to_string(path) else {
        return Ok(None);
    };
    let mut doc: Yaml = serde_yaml_ng::from_str(&raw)
        .map_err(|e| Error::Store(format!("parsing {}: {e}", path.display())))?;
    let Yaml::Mapping(root) = &mut doc else {
        return Ok(None);
    };
    let Some(Yaml::Mapping(services)) = root.get_mut("services") else {
        return Ok(None);
    };
    let Some(removed) = services.remove(key) else {
        return Ok(None);
    };
    let text = serde_yaml_ng::to_string(&doc)
        .map_err(|e| Error::Store(format!("encoding {}: {e}", path.display())))?;
    std::fs::write(path, text)?;
    Ok(Some(serde_yaml_ng::to_string(&removed).unwrap_or_default()))
}

/// Where a bundle's hive service lands once started, and where its update or its uninstall looks
/// for it having been: the bundle's own project's `.adi/hive.yaml` when it carries one, else the
/// global `hive.yaml` — the same project-scoped escape hatch every other kind's naming collision
/// gets.
fn target_hive_path(
    market: &Marketplace,
    projects: &adi_projects::Projects,
    project: Option<&str>,
) -> Result<PathBuf> {
    match project {
        Some(id) => projects
            .hive_path(id)
            .map_err(|e| Error::Store(e.to_string())),
        None => Ok(market.config().module("hive").raw_path("hive.yaml")),
    }
}

/// Whether a service block names a `runner.docker` container — the note [`uninstall_service`]
/// attaches, because dropping the key stops the supervisor's own `docker wait` loop but never the
/// container itself.
fn docker_note(block_yaml: &str) -> Option<String> {
    let spec: adi_hive::config::ServiceSpec = serde_yaml_ng::from_str(block_yaml).ok()?;
    spec.runner
        .as_ref()
        .is_some_and(|r| r.docker.is_some())
        .then(|| {
            "this was a runner.docker service — the supervisor no longer knows about it, but the \
             container itself is documented to survive that; stop and remove it yourself with \
             `docker stop`/`docker rm`"
                .to_string()
        })
}

// MARK: uninstall — one element, by its own kind's ordinary path

/// Wrap any per-kind store's own error as [`Error::Store`] — every one of these crates already
/// phrases its own refusals for the person reading them, so nothing here re-translates.
fn store_err<E: std::fmt::Display>(e: E) -> Error {
    Error::Store(e.to_string())
}

/// Uninstall an embedding backend — refused while a consumer still resolves through it, the same
/// check `POST /api/embeddings/backends/delete` makes (`crates/adi-webapp-api/src/handlers/
/// embedding_backends.rs`), reproduced here because this call never goes through that endpoint.
///
/// # Errors
/// [`Error::EmbeddingInUse`] while a consumer still resolves through it, [`Error::Store`] for
/// anything else the registry refuses.
fn uninstall_embedding(config: &adi_config::Config, id: &str) -> Result<()> {
    let settings = adi_embeddings::EmbeddingSettings::open(config).map_err(store_err)?;
    let users: Vec<String> = [
        adi_embeddings::CONSUMER_INDEXER,
        adi_embeddings::CONSUMER_KNOWLEDGE,
        adi_embeddings::CONSUMER_FACTS,
    ]
    .into_iter()
    .filter(|consumer| settings.assignments.get(*consumer).map(String::as_str) == Some(id))
    .map(str::to_string)
    .collect();
    if !users.is_empty() {
        return Err(Error::EmbeddingInUse(format!(
            "{id} is still assigned to {} — point {} at another backend first",
            users.join(", "),
            if users.len() == 1 { "it" } else { "them" }
        )));
    }
    adi_embeddings::EmbeddingBackends::with_config(config.clone())
        .delete(id)
        .map_err(store_err)?;
    Ok(())
}

/// Uninstall a dashboard — the Dashboards page's own Archive → Delete, in one call: stamp
/// `archived_at`, park its hive file so the supervisor's glob no longer matches it, then remove the
/// directory whole. A directory that is already gone is not an error — nothing left to remove.
///
/// # Errors
/// [`Error::Io`] on a write or removal failure.
fn uninstall_dashboard(dashboards_dir: &Path, id: &str) -> Result<()> {
    let dest = dashboards_dir.join(id);
    if !dest.is_dir() {
        return Ok(());
    }
    let mut manifest = adi_dashboards::read_manifest(&dest);
    manifest.archived_at = Some(adi_config::now_unix());
    adi_dashboards::write_manifest(&dest, &manifest)?;
    let _ = std::fs::remove_file(dest.join(".adi").join(adi_dashboards::HIVE_LIVE));
    std::fs::remove_dir_all(&dest)?;
    Ok(())
}

/// Uninstall a dashboard template: delete `~/.adi/mono/templates/<id>/` outright. Nothing is
/// running for a template the way a dashboard's bun services are — it is a folder naming a
/// command, so removing it is the whole job (ADI-MONO-199's own rule: deleting the folder removes
/// the template).
fn uninstall_template(templates_dir: &Path, id: &str) -> Result<()> {
    let dest = templates_dir.join(id);
    if dest.is_dir() {
        std::fs::remove_dir_all(&dest)?;
    }
    Ok(())
}

/// Uninstall a hive service: drop it from wherever it is — the parked fragment file if it was never
/// started, the target hive.yaml's `services` mapping if it was — and say so when it was a
/// `runner.docker` service whose container survives regardless.
///
/// # Errors
/// [`Error::Store`] when the target hive.yaml cannot be read as YAML; [`Error::Io`] on a write
/// failure.
fn uninstall_service(
    market: &Marketplace,
    marketplace: &str,
    slug: &str,
    scope: &Scope,
    ledger: &Ledger,
    element: &LedgerElement,
) -> Result<Option<String>> {
    let parked_path =
        services_dir(market, marketplace, slug, scope).join(format!("{}.yaml", element.id));
    if parked_path.is_file() {
        let text = std::fs::read_to_string(&parked_path).unwrap_or_default();
        let _ = std::fs::remove_file(&parked_path);
        return Ok(docker_note(&text));
    }
    let projects = adi_projects::Projects::with_config(market.config().clone());
    let project = scope
        .project()
        .map(str::to_string)
        .or_else(|| ledger.project_id());
    let target = target_hive_path(market, &projects, project.as_deref())?;
    match drop_service_block(&target, &element.id)? {
        Some(text) => Ok(docker_note(&text)),
        None => Ok(Some(
            "was not found parked or in its hive.yaml — nothing left to remove there, but it is \
             dropped from this bundle's own record"
                .to_string(),
        )),
    }
}

// MARK: the two collision regimes

/// What a project-scoped install says when it had to mint past a name the machine already had.
///
/// Worth a note on every one of them: the id is what an operator types afterwards, and the whole
/// reason the reference rewriting exists is that the published name is *not* what landed.
fn minted_note(kind: Kind, name: &str, id: &str) -> String {
    format!(
        "{name} was already taken on this machine, so this copy landed as {id} — every reference \
         to it inside this bundle was rewritten to match ({} address unchanged)",
        kind.dir()
    )
}

/// Why a refuse-kind collision is refused rather than minted past — folded into every
/// [`Landed::Blocked`] message so the operator reads the reasoning, not just the refusal. Only the
/// global scope ever gets here: a project-scoped install mints instead (see [`Renames`]).
fn refuse_reason(kind: Kind, name: &str) -> String {
    let why = match kind {
        Kind::Tool => {
            "a sibling agent's bin_tools may name this id verbatim, and a numbered suffix would \
             silently point it at whatever already has this name"
        }
        Kind::Mcp => {
            "a sibling agent's mcp list may name this id verbatim, and a numbered suffix would \
             silently attach it to a stranger's server instead"
        }
        Kind::Llm | Kind::Embedding => {
            "an agent's backends (or an embedding assignment) may name this id verbatim, and a \
             numbered suffix would attach this bundle's configuration to the wrong login"
        }
        Kind::Project => "every other kind's project field names a project by exactly this id",
        Kind::Binary => {
            "a sibling service or script may invoke this binary by name on PATH, and a numbered \
             suffix would silently shadow or point at a different executable"
        }
        _ => "landing under a different id would break a structured reference to it",
    };
    format!(
        "a {kind} named {name:?} already exists on this machine — refused rather than installed \
         under a different id, because {why}. Install this bundle into a project instead and it \
         lands beside the copy you already have, under an id of its own"
    )
}

fn strip_stamps_note(where_: &str, had_stamps: bool) -> Option<String> {
    had_stamps.then(|| {
        format!("{where_} versions created_at/updated_at — dropped, the store stamps them fresh")
    })
}

// MARK: per-kind landing

#[derive(Deserialize, Default)]
struct AgentFileRefs {
    #[serde(default)]
    system_prompt_file: Option<String>,
}

#[derive(Deserialize, Default)]
struct TriggerFileRefs {
    #[serde(default)]
    code_file: Option<String>,
}

/// Read an external file referenced by a bundle manifest (for example, a trigger's `code_file` or
/// an agent's `system_prompt_file`). `rel_ref` is resolved relative to the directory holding
/// `manifest_rel`, and must stay inside `root` after canonicalization so neither `..` traversal
/// nor symlinks can escape the bundle repository.
fn resolve_bundle_file(
    root: &Path,
    manifest_rel: &Path,
    field: &str,
    rel_ref: &str,
    label: &str,
) -> std::result::Result<String, String> {
    let trimmed = rel_ref.trim();
    if trimmed.is_empty() {
        return Err(format!("{label}: `{field}` cannot be empty"));
    }
    let ref_path = Path::new(trimmed);
    if ref_path.is_absolute() {
        return Err(format!(
            "{label}: `{field}` ({trimmed:?}) must be a relative path inside the bundle"
        ));
    }
    let canon_root = std::fs::canonicalize(root)
        .map_err(|e| format!("{label}: failed to resolve bundle root: {e}"))?;
    let base_dir = root.join(manifest_rel);
    let base_dir = base_dir.parent().unwrap_or(root);
    let candidate = base_dir.join(ref_path);
    let canon_target = std::fs::canonicalize(&candidate)
        .map_err(|e| format!("{label}: `{field}` ({trimmed:?}) could not be read: {e}"))?;
    if !canon_target.starts_with(&canon_root) {
        return Err(format!(
            "{label}: `{field}` ({trimmed:?}) escapes the bundle repository"
        ));
    }
    if !canon_target.is_file() {
        return Err(format!(
            "{label}: `{field}` ({trimmed:?}) is not a regular file"
        ));
    }
    std::fs::read_to_string(&canon_target)
        .map_err(|e| format!("{label}: `{field}` ({trimmed:?}) could not be read: {e}"))
}

fn load_bundle_agent(
    root: &Path,
    el: &LayoutElement,
    label: &str,
) -> std::result::Result<adi_agents::StoredAgentManifest, String> {
    let text = std::fs::read_to_string(root.join(&el.path)).map_err(|e| e.to_string())?;
    let refs: AgentFileRefs = toml::from_str(&text).map_err(|e| format!("{label}: {e}"))?;
    let mut manifest: adi_agents::StoredAgentManifest =
        toml::from_str(&text).map_err(|e| format!("{label}: {e}"))?;

    let arg_file = match manifest.arguments.remove("system_prompt_file") {
        Some(serde_json::Value::String(path)) => Some(path),
        Some(_) => {
            return Err(format!(
                "{label}: `[arguments].system_prompt_file` must be a string"
            ));
        }
        None => None,
    };

    let prompt_file = match (refs.system_prompt_file, arg_file) {
        (Some(_), Some(_)) => {
            return Err(format!(
                "{label}: cannot set `system_prompt_file` both at top level and under `[arguments]`"
            ));
        }
        (Some(path), None) | (None, Some(path)) => Some(path),
        (None, None) => None,
    };

    if let Some(file_ref) = prompt_file {
        let has_inline = manifest
            .arguments
            .get("system_prompt")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        if has_inline {
            return Err(format!(
                "{label}: cannot set both `system_prompt` and `system_prompt_file`"
            ));
        }
        let prompt = resolve_bundle_file(root, &el.path, "system_prompt_file", &file_ref, label)?;
        manifest.arguments.insert(
            "system_prompt".to_string(),
            serde_json::Value::String(prompt),
        );
    }

    Ok(manifest)
}

fn load_bundle_trigger(
    root: &Path,
    el: &LayoutElement,
    label: &str,
) -> std::result::Result<adi_triggers::TriggerManifest, String> {
    let text = std::fs::read_to_string(root.join(&el.path)).map_err(|e| e.to_string())?;
    let refs: TriggerFileRefs = toml::from_str(&text).map_err(|e| format!("{label}: {e}"))?;
    let mut manifest: adi_triggers::TriggerManifest =
        toml::from_str(&text).map_err(|e| format!("{label}: {e}"))?;

    if let Some(file_ref) = refs.code_file {
        if !manifest.code.trim().is_empty() {
            return Err(format!("{label}: cannot set both `code` and `code_file`"));
        }
        let code = resolve_bundle_file(root, &el.path, "code_file", &file_ref, label)?;
        manifest.code = code;
        if manifest.runtime.trim().is_empty() {
            let ext = Path::new(file_ref.trim())
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase);
            match ext.as_deref() {
                Some("ts" | "mts" | "cts") => {
                    manifest.runtime = adi_triggers::RUNTIME_TS.to_string();
                }
                Some("sh" | "bash") => {
                    manifest.runtime = adi_triggers::RUNTIME_SH.to_string();
                }
                _ => {}
            }
        }
    }

    Ok(manifest)
}

fn land_agent(
    agents: &adi_agents::Agents,
    root: &Path,
    el: &LayoutElement,
    project: Option<&str>,
    secrets: &adi_secrets::Secrets,
    missing: &mut BTreeSet<String>,
    renames: &Renames,
) -> Landed {
    let name = el.name.clone().unwrap_or_default();
    let label = format!("agents/{name}.toml");
    let mut manifest = match load_bundle_agent(root, el, &label) {
        Ok(m) => m,
        Err(e) => return Landed::Failed(e),
    };
    let note = strip_stamps_note(&label, manifest.created_at != 0 || manifest.updated_at != 0);
    manifest.created_at = 0;
    manifest.updated_at = 0;
    // The publisher's own `created_by`, if the bundle carried one, names *their* creator — not
    // whoever is installing it here. This id is minted below, so this is a genuine creation on this
    // machine, and `Agents::save` only takes `created_by` from the manifest it is handed on exactly
    // that call — an installer running inside a turn is credited the same way `agents save` would
    // credit it.
    manifest.created_by = adi_agents::launcher::by_caller()
        .unwrap_or_else(|| adi_agents::launcher::HUMAN.to_string());
    manifest.project = project.map(str::to_string);
    renames.apply_to_agent(&mut manifest);
    for attachment in &manifest.secrets {
        if !secret_set(secrets, attachment.project.as_deref(), &attachment.name) {
            missing.insert(attachment.name.clone());
        }
    }

    let id = adi_config::mint(&name, "agent", |candidate| {
        agents
            .get(candidate)
            .map(|found| found.is_some())
            .unwrap_or(true)
    });
    match agents.save(&id, manifest) {
        Ok(_) => Landed::Ok {
            fingerprint: fingerprint_file(&agents.dir().join(format!("{id}.toml"))),
            files: BTreeMap::new(),
            renamed: id != name,
            id,
            note,
        },
        Err(e) => Landed::Failed(e.to_string()),
    }
}

/// `update`'s own fast-forward of an already-landed agent — same file, same id, no minting: a
/// collision was already settled the first time this element landed.
fn reland_agent(
    agents: &adi_agents::Agents,
    root: &Path,
    layout_el: &LayoutElement,
    ledger_el: &LedgerElement,
    project: Option<&str>,
    forced: bool,
    renames: &Renames,
) -> Relanded {
    let path = agents.dir().join(format!("{}.toml", ledger_el.id));
    let live_fp = fingerprint_file(&path);
    if live_fp != ledger_el.fingerprint && !forced {
        return Relanded::Skipped(drift_note());
    }
    let label = format!("agents/{}.toml", ledger_el.name);
    let mut manifest = match load_bundle_agent(root, layout_el, &label) {
        Ok(m) => m,
        Err(e) => return Relanded::Failed(e),
    };
    manifest.created_at = 0;
    manifest.updated_at = 0;
    manifest.project = project.map(str::to_string);
    // The publisher's own names again, at the new pin — so the rewrite this install made at
    // install time has to be made again, off the same ledger it was recorded in.
    renames.apply_to_agent(&mut manifest);
    match agents.save(&ledger_el.id, manifest) {
        Ok(_) => {
            let fingerprint = fingerprint_file(&path);
            Relanded::Ok {
                changed: fingerprint != ledger_el.fingerprint,
                note: forced_note(live_fp != ledger_el.fingerprint),
                fingerprint,
                files: BTreeMap::new(),
            }
        }
        Err(e) => Relanded::Failed(e.to_string()),
    }
}

fn land_trigger(
    triggers: &adi_triggers::Triggers,
    root: &Path,
    el: &LayoutElement,
    project: Option<&str>,
) -> Landed {
    let name = el.name.clone().unwrap_or_default();
    let label = format!("triggers/{name}.toml");
    let mut manifest = match load_bundle_trigger(root, el, &label) {
        Ok(m) => m,
        Err(e) => return Landed::Failed(e),
    };
    let mut note = strip_stamps_note(&label, manifest.created_at != 0 || manifest.updated_at != 0);
    manifest.created_at = 0;
    manifest.updated_at = 0;
    manifest.project = project.map(str::to_string);
    // The sharp case the operator's brief calls out by name: forced regardless of what the
    // repository ships, because a background or event trigger launches on its own the moment it
    // is enabled.
    if manifest.enabled {
        let forced = "triggers/{name}.toml asked to arrive enabled — forced to disabled; \
                      enabling it is the deliberate act that lets it run"
            .replace("{name}", &name);
        note = Some(match note {
            Some(existing) => format!("{existing}; {forced}"),
            None => forced,
        });
    }
    manifest.enabled = false;

    let id = adi_config::mint(&name, "trigger", |candidate| {
        triggers
            .get(candidate)
            .map(|found| found.is_some())
            .unwrap_or(true)
    });
    match triggers.save(&id, manifest) {
        Ok(_) => Landed::Ok {
            fingerprint: fingerprint_file(&triggers.dir().join(format!("{id}.toml"))),
            files: BTreeMap::new(),
            renamed: id != name,
            id,
            note,
        },
        Err(e) => Landed::Failed(e.to_string()),
    }
}

/// `update`'s own fast-forward of an already-landed trigger — forced disabled again on every
/// update, exactly as on a fresh install: the repository's `enabled` is never the operator's
/// deliberate act, whatever pin it arrives on.
fn reland_trigger(
    triggers: &adi_triggers::Triggers,
    root: &Path,
    layout_el: &LayoutElement,
    ledger_el: &LedgerElement,
    project: Option<&str>,
    forced: bool,
) -> Relanded {
    let path = triggers.dir().join(format!("{}.toml", ledger_el.id));
    let live_fp = fingerprint_file(&path);
    if live_fp != ledger_el.fingerprint && !forced {
        return Relanded::Skipped(drift_note());
    }
    let label = format!("triggers/{}.toml", ledger_el.name);
    let mut manifest = match load_bundle_trigger(root, layout_el, &label) {
        Ok(m) => m,
        Err(e) => return Relanded::Failed(e),
    };
    manifest.created_at = 0;
    manifest.updated_at = 0;
    manifest.project = project.map(str::to_string);
    let mut note = forced_note(live_fp != ledger_el.fingerprint);
    if manifest.enabled {
        let forced_disabled = format!(
            "triggers/{}.toml asked to arrive enabled — forced to disabled again",
            ledger_el.name
        );
        note = Some(match note {
            Some(existing) => format!("{existing}; {forced_disabled}"),
            None => forced_disabled,
        });
    }
    manifest.enabled = false;
    match triggers.save(&ledger_el.id, manifest) {
        Ok(_) => {
            let fingerprint = fingerprint_file(&path);
            Relanded::Ok {
                changed: fingerprint != ledger_el.fingerprint,
                fingerprint,
                files: BTreeMap::new(),
                note,
            }
        }
        Err(e) => Relanded::Failed(e.to_string()),
    }
}

fn land_dashboard(
    dashboards_dir: &Path,
    root: &Path,
    el: &LayoutElement,
    project: Option<&str>,
) -> Landed {
    let name = el.name.clone().unwrap_or_default();
    let src = root.join(&el.path);
    let mut files = Vec::new();
    let mut rel = PathBuf::new();
    let mut total = 0_u64;
    if let Err(e) = adi_dashboards::collect_files(&src, &mut rel, &mut files, &mut total) {
        return Landed::Failed(e.to_string());
    }

    let id = adi_config::mint(&name, "dashboard", |candidate| {
        dashboards_dir.join(candidate).exists()
    });
    let dest = dashboards_dir.join(&id);
    let decoded = match adi_dashboards::decode_bundle(&dest, &files) {
        Ok(d) => d,
        Err(e) => return Landed::Failed(e.to_string()),
    };
    if let Err(e) = adi_dashboards::write_import(&dest, &decoded) {
        return Landed::Failed(e.to_string());
    }
    let shipped = adi_dashboards::read_manifest(&src);
    if let Err(e) = adi_dashboards::write_manifest(
        &dest,
        &adi_dashboards::Manifest {
            name: Some(name.clone()),
            description: None,
            project: project.map(str::to_string),
            // Arrives exactly as v1's own app does: archived until started.
            archived_at: Some(adi_config::now_unix()),
            moved_to: None,
            // The only fields kept from the app's own `config.toml`. It is read in the clone,
            // because an import leaves the manifest at a dashboard's root out.
            icon: shipped.icon,
            widget: shipped.widget,
            created_from: shipped.created_from,
        },
    ) {
        return Landed::Failed(e.to_string());
    }
    let host = adi_dashboards::preferred_host(&dest, &name, None);
    if let Err(e) = std::fs::create_dir_all(dest.join(".adi")) {
        return Landed::Failed(e.to_string());
    }
    if let Err(e) = std::fs::write(
        dest.join(".adi").join(adi_dashboards::HIVE_ARCHIVED),
        adi_dashboards::hive_yaml(&dest, &host),
    ) {
        return Landed::Failed(e.to_string());
    }

    Landed::Ok {
        fingerprint: fingerprint_dashboard_files(&files),
        files: hashes(&files, &decoded),
        renamed: id != name,
        id,
        note: None,
    }
}

/// What [`LedgerElement::files`] keeps of `files`, `decoded` being what
/// [`adi_dashboards::decode_bundle`] made of the same list.
fn hashes(
    files: &[adi_dashboards::BundleFile],
    decoded: &adi_dashboards::DecodedFiles,
) -> BTreeMap<String, String> {
    files
        .iter()
        .zip(decoded)
        .map(|(file, (_, bytes))| (file.path.clone(), fingerprint_bytes(bytes)))
        .collect()
}

/// `update`'s own fast-forward of an already-landed dashboard, file by file against what it shipped
/// when it was last landed ([`LedgerElement::files`]). A file that still holds that moves on to what
/// the release has for it, or goes when the release has nothing. One that holds something else was
/// edited, and so was a dashboard with a file of its own where the release adds one; a single edit
/// holds the whole dashboard back. So does a database that the release changes, as long as the app is
/// started: nothing shows whether the app has it open, and what it wrote afterwards would be lost.
///
/// Nothing else in the directory is looked at, because that is where the app keeps its data. That is
/// also why this is not the mirror [`adi_dashboards::write_import`] makes, which starts by emptying
/// the directory.
fn reland_dashboard(
    dashboards_dir: &Path,
    root: &Path,
    layout_el: &LayoutElement,
    ledger_el: &LedgerElement,
    forced: bool,
) -> Relanded {
    let dest = dashboards_dir.join(&ledger_el.id);
    let mut new_files = Vec::new();
    if let Err(e) = adi_dashboards::collect_files(
        &root.join(&layout_el.path),
        &mut PathBuf::new(),
        &mut new_files,
        &mut 0,
    ) {
        return Relanded::Failed(e.to_string());
    }
    let decoded = match adi_dashboards::decode_bundle(&dest, &new_files) {
        Ok(d) => d,
        Err(e) => return Relanded::Failed(e.to_string()),
    };
    let files = hashes(&new_files, &decoded);
    let recorded = if ledger_el.files.is_empty() {
        landed_files(&dest, root, layout_el, ledger_el)
    } else {
        Some(ledger_el.files.clone())
    };
    let mut edited = recorded.is_none();
    let shipped = recorded.unwrap_or_default();
    // A path the last release did not have can lead to a file of it all the same: on a disk that
    // ignores case, a new spelling of a name finds what is there under the old one.
    let as_shipped = |path: &str, sha: &String| {
        let landed = match shipped.get(path) {
            Some(was) => sha == was,
            None => shipped.values().any(|was| sha == was),
        };
        landed && !has_log(&dest.join(path))
    };
    let started = crate::install::is_started(&dest);
    let may_be_open = |path: &str| started && is_database(&dest.join(path));
    let mut open = None;

    let mut dropped = Vec::new();
    for path in shipped.keys().filter(|path| !files.contains_key(*path)) {
        match live_file(&dest, path) {
            Ok(Live::File { sha, .. }) if as_shipped(path, &sha) => {
                if may_be_open(path) {
                    open = Some(path);
                }
                dropped.push(dest.join(path));
            }
            Ok(Live::Missing | Live::File { stamped: true, .. }) => {}
            Ok(Live::File { .. } | Live::Other) => edited = true,
            Err(e) => return Relanded::Failed(e),
        }
    }
    let mut written = Vec::new();
    let mut lost = false;
    for (file, (at, bytes)) in new_files.iter().zip(&decoded) {
        let path = &file.path;
        let known = shipped.contains_key(path);
        lost |= match live_file(&dest, path) {
            Ok(Live::Missing) => known,
            Ok(Live::File { sha, stamped }) => {
                let done = sha == files[path];
                // Not when the path is new: what is there then may be about to go, as the old
                // spelling of its name.
                if done && known {
                    continue;
                }
                let publishers = done || as_shipped(path, &sha);
                // The panel brings its own up to date itself, whichever generation this one is.
                if !publishers && stamped && is_stamped(path, bytes) {
                    continue;
                }
                !publishers && !stamped
            }
            Ok(Live::Other) => true,
            Err(e) => return Relanded::Failed(e),
        };
        if may_be_open(path) {
            open = Some(path);
        }
        written.push((at, bytes));
    }
    if !forced {
        if edited || lost {
            return Relanded::Skipped(drift_note());
        }
        if let Some(path) = open {
            return Relanded::Skipped(open_database_note(path));
        }
    }

    if let Err(e) = replace_files(&dest, &dropped, &written) {
        return Relanded::Failed(e);
    }
    let restart = open.map(|path| {
        format!(
            "the running app may still have the old {path} open — restart the app, or what it \
             writes there is lost"
        )
    });
    let notes: Vec<String> = forced_note(lost).into_iter().chain(restart).collect();
    Relanded::Ok {
        changed: !dropped.is_empty() || !written.is_empty(),
        note: (!notes.is_empty()).then(|| notes.join("; ")),
        fingerprint: fingerprint_dashboard_files(&new_files),
        files,
    }
}

/// [`LedgerElement::files`] for a dashboard whose row has none, read back from the release it was
/// landed from, or `None` when the clone cannot tell which that was.
///
/// The fingerprint says which, and not [`LedgerElement::commit`] alone: a build that kept one commit
/// for the whole install moved it on past a dashboard it had left as it was.
fn landed_files(
    dest: &Path,
    root: &Path,
    layout_el: &LayoutElement,
    ledger_el: &LedgerElement,
) -> Option<BTreeMap<String, String>> {
    let commit = ledger_el.commit.as_deref()?;
    let release = |is_it: &dyn Fn(&str, &BTreeMap<String, String>) -> bool| {
        git::look_back(root, commit, |tree| {
            let dir = tree.join(&layout_el.path);
            let mut files = Vec::new();
            adi_dashboards::collect_files(&dir, &mut PathBuf::new(), &mut files, &mut 0).ok()?;
            let decoded = adi_dashboards::decode_bundle(&dir, &files).ok()?;
            let shipped = hashes(&files, &decoded);
            is_it(&fingerprint_dashboard_files(&files), &shipped).then_some(shipped)
        })
    };
    let mut landed = release(&|fingerprint, _| fingerprint == ledger_el.fingerprint)?;
    // A build that kept no list of them landed the entry points once and never again, so they can be
    // from an earlier release than everything else.
    for path in GENERATED_DASHBOARD_FILES {
        let Ok(Live::File { sha, .. }) = live_file(dest, path) else {
            continue;
        };
        if landed.get(path) != Some(&sha)
            && release(&|_, shipped| shipped.get(path) == Some(&sha)).is_some()
        {
            landed.insert(path.to_string(), sha);
        }
    }
    Some(landed)
}

/// What a dashboard has at the path of a file some release of it ships.
enum Live {
    /// Nothing, or a directory.
    Missing,
    File {
        sha: String,
        /// Whether the panel takes it for one it generated ([`PANEL_STAMPS`]).
        stamped: bool,
    },
    /// Nothing an install put there: a link, whatever is behind one, a pipe. It counts as an edit,
    /// because to go through a link is to write and delete outside the dashboard.
    Other,
}

/// Look at one path of the dashboard in `dest`.
///
/// # Errors
/// A sentence when what is there cannot be read.
fn live_file(dest: &Path, path: &str) -> std::result::Result<Live, String> {
    use std::io::ErrorKind;

    let mut at = dest.to_path_buf();
    let mut last = None;
    for name in path.split('/') {
        at.push(name);
        let found = match std::fs::symlink_metadata(&at) {
            Ok(meta) => meta.file_type(),
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
                return Ok(Live::Missing);
            }
            Err(e) => return Err(format!("reading {}: {e}", at.display())),
        };
        if found.is_symlink() {
            return Ok(Live::Other);
        }
        last = Some(found);
    }
    let Some(found) = last.filter(|found| !found.is_dir()) else {
        return Ok(Live::Missing);
    };
    if !found.is_file() {
        return Ok(Live::Other);
    }
    let sha = crate::binary::sha256_file(&at)?;
    let is_entry = PANEL_STAMPS.iter().any(|(entry, _)| *entry == path);
    let stamped = is_entry && std::fs::read(&at).is_ok_and(|bytes| is_stamped(path, &bytes));
    Ok(Live::File { sha, stamped })
}

/// Whether the SQLite database at `path` has changes that are not in the file yet. In WAL mode, which
/// is how the client of `adi-db` opens one, they gather in a log beside it, and until that is full
/// the file holds what was shipped.
fn has_log(path: &Path) -> bool {
    std::fs::metadata(beside(path, "-wal")).is_ok_and(|log| log.len() > 0)
}

/// Whether there is a SQLite database at `path`.
fn is_database(path: &Path) -> bool {
    use std::io::Read as _;

    let mut start = [0; 16];
    std::fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut start))
        .is_ok_and(|()| start == *b"SQLite format 3\0")
}

/// The file that SQLite keeps beside the database at `path` under this `suffix`.
fn beside(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Whether the panel takes `contents`, at `path` of a dashboard, for a file it generated.
fn is_stamped(path: &str, contents: &[u8]) -> bool {
    PANEL_STAMPS
        .iter()
        .any(|(entry, stamp)| *entry == path && String::from_utf8_lossy(contents).contains(stamp))
}

/// Write the files of a release into the dashboard in `dest`, and delete the ones at `dropped` with
/// the directories that leaves empty.
///
/// Deleting comes last: when a file cannot be written, the pages still there from the release before
/// go on finding theirs. Only what is in the way of a new file goes first: one of the two needs the
/// name for a directory, or they differ in nothing but case, and a disk can take them for the same.
///
/// # Errors
/// A sentence naming the first path that could not be written or deleted.
fn replace_files(
    dest: &Path,
    dropped: &[PathBuf],
    written: &[(&PathBuf, &Vec<u8>)],
) -> std::result::Result<(), String> {
    let folded = |path: &Path| PathBuf::from(path.to_string_lossy().to_lowercase());
    let new: Vec<PathBuf> = written.iter().map(|(at, _)| folded(at)).collect();
    let (in_the_way, dropped): (Vec<&PathBuf>, Vec<&PathBuf>) = dropped.iter().partition(|old| {
        let old = folded(old);
        new.iter()
            .any(|new| new.starts_with(&old) || old.starts_with(new))
    });
    let delete = |paths: &[&PathBuf]| -> std::result::Result<(), String> {
        for path in paths {
            std::fs::remove_file(path).map_err(|e| format!("deleting {}: {e}", path.display()))?;
            for dir in path.ancestors().skip(1).take_while(|dir| *dir != dest) {
                if std::fs::remove_dir(dir).is_err() {
                    break;
                }
            }
        }
        Ok(())
    };

    delete(&in_the_way)?;
    for (at, bytes) in written {
        let failed = |e| format!("writing {}: {e}", at.display());
        if let Some(parent) = at.parent() {
            std::fs::create_dir_all(parent).map_err(failed)?;
        }
        replace_file(at, bytes).map_err(failed)?;
    }
    delete(&dropped)
}

/// Put a file with these `bytes` at `at`, whole or not at all: one that was cut off holds what no
/// release has, and every later update would take it for an edit.
///
/// The log of a database goes with it. SQLite would play the old one back into the new file.
fn replace_file(at: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let new = beside(at, ".adi-new");
    let written = std::fs::write(&new, bytes)
        .and_then(|()| match std::fs::metadata(at) {
            Ok(old) => std::fs::set_permissions(&new, old.permissions()),
            Err(_) => Ok(()),
        })
        .and_then(|()| {
            for log in ["-wal", "-shm"] {
                match std::fs::remove_file(beside(at, log)) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
                    _ => {}
                }
            }
            std::fs::rename(&new, at)
        });
    if written.is_err() {
        let _ = std::fs::remove_file(&new);
    }
    written
}

/// Install a dashboard template (ADI-MONO-199/202): copy its whole directory — the required
/// `template.toml`, plus any `files/` beside it a local template keeps — into
/// `~/.adi/mono/templates/<id>/`.
///
/// Always mints past a name this machine already has a template under, the same way a dashboard
/// does and unlike `Tool`/`Llm`/`Embedding`'s refuse-unless-project-scoped: nothing references a
/// template *by id* the way an agent's config references a tool, so a second copy under a
/// numbered id costs nothing and a flat refusal would only be in the way.
fn land_template(templates_dir: &Path, root: &Path, el: &LayoutElement) -> Landed {
    let name = el.name.clone().unwrap_or_default();
    let src = root.join(&el.path);
    let mut files = Vec::new();
    let mut rel = PathBuf::new();
    let mut total = 0_u64;
    if let Err(e) = adi_dashboards::collect_files(&src, &mut rel, &mut files, &mut total) {
        return Landed::Failed(e.to_string());
    }

    let id = adi_config::mint(&name, "template", |candidate| {
        templates_dir.join(candidate).exists()
    });
    let dest = templates_dir.join(&id);
    let decoded = match adi_dashboards::decode_bundle(&dest, &files) {
        Ok(d) => d,
        Err(e) => return Landed::Failed(e.to_string()),
    };
    if let Err(e) = adi_dashboards::write_import(&dest, &decoded) {
        return Landed::Failed(e.to_string());
    }
    if adi_templates::read_template(&dest).is_none() {
        let _ = std::fs::remove_dir_all(&dest);
        return Landed::Failed(format!("{name} does not have a readable template.toml"));
    }

    Landed::Ok {
        fingerprint: fingerprint_dashboard_files(&files),
        files: BTreeMap::new(),
        renamed: id != name,
        id,
        note: None,
    }
}

/// `update`'s own fast-forward of an already-landed template's files — a full mirror, which
/// [`reland_dashboard`] cannot be: nothing runs in a template's directory and the panel generates
/// nothing there, so every byte of it came from the repository.
fn reland_template(
    templates_dir: &Path,
    root: &Path,
    layout_el: &LayoutElement,
    ledger_el: &LedgerElement,
    forced: bool,
) -> Relanded {
    let dest = templates_dir.join(&ledger_el.id);
    let mut live_files = Vec::new();
    let mut live_rel = PathBuf::new();
    let mut live_total = 0_u64;
    if let Err(e) =
        adi_dashboards::collect_files(&dest, &mut live_rel, &mut live_files, &mut live_total)
    {
        return Relanded::Failed(e.to_string());
    }
    let live_fp = fingerprint_dashboard_files(&live_files);
    if live_fp != ledger_el.fingerprint && !forced {
        return Relanded::Skipped(drift_note());
    }

    let src = root.join(&layout_el.path);
    let mut new_files = Vec::new();
    let mut new_rel = PathBuf::new();
    let mut new_total = 0_u64;
    if let Err(e) =
        adi_dashboards::collect_files(&src, &mut new_rel, &mut new_files, &mut new_total)
    {
        return Relanded::Failed(e.to_string());
    }
    let decoded = match adi_dashboards::decode_bundle(&dest, &new_files) {
        Ok(d) => d,
        Err(e) => return Relanded::Failed(e.to_string()),
    };
    if let Err(e) = adi_dashboards::write_import(&dest, &decoded) {
        return Relanded::Failed(e.to_string());
    }

    let fingerprint = fingerprint_dashboard_files(&new_files);
    Relanded::Ok {
        changed: fingerprint != ledger_el.fingerprint,
        note: forced_note(live_fp != ledger_el.fingerprint),
        fingerprint,
        files: BTreeMap::new(),
    }
}

fn land_service(services_dir: &Path, root: &Path, el: &LayoutElement) -> Landed {
    let name = el.name.clone().unwrap_or_default();
    let text = match std::fs::read_to_string(root.join(&el.path)) {
        Ok(t) => t,
        Err(e) => return Landed::Failed(e.to_string()),
    };
    // A light sanity check, not a full `Hive::load` (no import expansion, no port-command
    // preprocessing applies to a single parked fragment) — just proof the repository shipped
    // something the real store's own shape will accept once it is copied into a live hive.yaml.
    if let Err(e) = serde_yaml_ng::from_str::<adi_hive::config::ServiceSpec>(&text) {
        return Landed::Failed(format!("services/{name}.yaml is not a hive service: {e}"));
    }
    let id = adi_config::mint(&name, "service", |candidate| {
        services_dir.join(format!("{candidate}.yaml")).exists()
    });
    let dest = services_dir.join(format!("{id}.yaml"));
    if let Some(parent) = dest.parent()
        && let Err(e) = std::fs::create_dir_all(parent)
    {
        return Landed::Failed(e.to_string());
    }
    if let Err(e) = std::fs::write(&dest, &text) {
        return Landed::Failed(e.to_string());
    }
    Landed::Ok {
        fingerprint: fingerprint_bytes(text.as_bytes()),
        files: BTreeMap::new(),
        renamed: id != name,
        id,
        note: None,
    }
}

/// `update`'s own fast-forward of an already-landed hive service — the parked fragment file if it
/// was never started, or the block inside `target_hive` if it was: a started service's entry is a plain YAML block an operator could just as well have
/// hand-edited, so it gets the same drift check either way.
fn reland_service(
    parked_dir: &Path,
    target_hive: &Path,
    root: &Path,
    layout_el: &LayoutElement,
    ledger_el: &LedgerElement,
    forced: bool,
) -> Relanded {
    let text = match std::fs::read_to_string(root.join(&layout_el.path)) {
        Ok(t) => t,
        Err(e) => return Relanded::Failed(e.to_string()),
    };
    if let Err(e) = serde_yaml_ng::from_str::<adi_hive::config::ServiceSpec>(&text) {
        return Relanded::Failed(format!(
            "services/{}.yaml is not a hive service: {e}",
            ledger_el.name
        ));
    }

    let parked_path = parked_dir.join(format!("{}.yaml", ledger_el.id));
    if parked_path.is_file() {
        let live_fp = fingerprint_file(&parked_path);
        if live_fp != ledger_el.fingerprint && !forced {
            return Relanded::Skipped(drift_note());
        }
        if let Err(e) = std::fs::write(&parked_path, &text) {
            return Relanded::Failed(e.to_string());
        }
        let fingerprint = fingerprint_bytes(text.as_bytes());
        return Relanded::Ok {
            changed: fingerprint != ledger_el.fingerprint,
            note: forced_note(live_fp != ledger_el.fingerprint),
            fingerprint,
            files: BTreeMap::new(),
        };
    }

    let live_block = match find_service_block(target_hive, &ledger_el.id) {
        Ok(Some(block)) => block,
        Ok(None) => {
            return Relanded::Kept(
                "no longer found parked or in its hive.yaml — left alone".to_string(),
            );
        }
        Err(e) => return Relanded::Failed(e.to_string()),
    };
    let live_fp = fingerprint_bytes(live_block.as_bytes());
    if live_fp != ledger_el.fingerprint && !forced {
        return Relanded::Skipped(drift_note());
    }
    if let Err(e) = write_service_block(target_hive, &ledger_el.id, &text) {
        return Relanded::Failed(e.to_string());
    }
    let fingerprint = fingerprint_bytes(text.as_bytes());
    Relanded::Ok {
        changed: fingerprint != ledger_el.fingerprint,
        note: forced_note(live_fp != ledger_el.fingerprint),
        fingerprint,
        files: BTreeMap::new(),
    }
}

fn land_tool(
    tools: &adi_tools::Tools,
    root: &Path,
    el: &LayoutElement,
    project: Option<&str>,
    may_mint: bool,
) -> Landed {
    let name = el.name.clone().unwrap_or_default();
    let path = root.join(&el.path);
    let runtime = adi_tools::runtime_from_path(&path.to_string_lossy());
    let content = match std::fs::read_to_string(&path) {
        Ok(c) => c,
        Err(e) => return Landed::Failed(e.to_string()),
    };
    let tool = match tools.create_file(
        &name,
        None,
        runtime,
        project.map(str::to_string),
        Some(content),
    ) {
        Ok(t) => t,
        Err(e) => return Landed::Failed(e.to_string()),
    };
    // `create_file` mints on a collision the way every store does. In the global scope that is
    // exactly the shortcut this kind may never take — a suffixed tool id is an agent's
    // `bin_tools` quietly naming a stranger's script — so anything but a verbatim landing is undone
    // and reported as refused. A project-scoped install keeps the minted id instead and rewrites
    // its own siblings' references to it ([`Renames`]).
    if tool.id != name && !may_mint {
        let _ = tools.remove(&tool.id);
        return Landed::Blocked(refuse_reason(Kind::Tool, &name));
    }
    let renamed = tool.id != name;
    let fingerprint = fingerprint_files(&[
        tools
            .tool_dir(&tool.id)
            .unwrap_or_default()
            .join("config.toml"),
        tools.script_path(&tool.id).unwrap_or_default(),
    ]);
    Landed::Ok {
        note: renamed.then(|| minted_note(Kind::Tool, &name, &tool.id)),
        id: tool.id,
        fingerprint,
        files: BTreeMap::new(),
        renamed,
    }
}

/// `update`'s own fast-forward of an already-landed tool: only the script content ever came from
/// the repository (`config.toml`'s name and runtime are this machine's own, set once at install),
/// so that is all a fast-forward ever rewrites.
fn reland_tool(
    tools: &adi_tools::Tools,
    root: &Path,
    layout_el: &LayoutElement,
    ledger_el: &LedgerElement,
    forced: bool,
) -> Relanded {
    let cfg_path = tools
        .tool_dir(&ledger_el.id)
        .unwrap_or_default()
        .join("config.toml");
    let script_path = tools.script_path(&ledger_el.id).unwrap_or_default();
    let live_fp = fingerprint_files(&[cfg_path.clone(), script_path.clone()]);
    if live_fp != ledger_el.fingerprint && !forced {
        return Relanded::Skipped(drift_note());
    }
    let content = match std::fs::read_to_string(root.join(&layout_el.path)) {
        Ok(c) => c,
        Err(e) => return Relanded::Failed(e.to_string()),
    };
    if let Err(e) = tools.write_script(&ledger_el.id, &content) {
        return Relanded::Failed(e.to_string());
    }
    let fingerprint = fingerprint_files(&[cfg_path, script_path]);
    Relanded::Ok {
        changed: fingerprint != ledger_el.fingerprint,
        note: forced_note(live_fp != ledger_el.fingerprint),
        fingerprint,
        files: BTreeMap::new(),
    }
}

fn fingerprint_binary(binaries: &crate::binary::Binaries, id: &str, bin: &str) -> String {
    fingerprint_files(&[
        binaries.entry_dir(id).join("config.toml"),
        binaries.exe_path(id, bin),
    ])
}

fn land_binary(
    binaries: &crate::binary::Binaries,
    root: &Path,
    el: &LayoutElement,
    project: Option<&str>,
    may_mint: bool,
) -> Landed {
    let name = el.name.clone().unwrap_or_default();
    let text = match std::fs::read_to_string(root.join(&el.path)) {
        Ok(t) => t,
        Err(e) => return Landed::Failed(e.to_string()),
    };
    let manifest: crate::binary::BinaryManifest = match toml::from_str(&text) {
        Ok(m) => m,
        Err(e) => return Landed::Failed(format!("binaries/{name}.toml: {e}")),
    };
    match binaries.install(&name, &manifest, project, may_mint) {
        Ok(None) => Landed::Blocked(refuse_reason(Kind::Binary, &name)),
        Ok(Some((installed, renamed))) => {
            let fingerprint = fingerprint_binary(binaries, &installed.id, &installed.manifest.bin);
            Landed::Ok {
                note: renamed.then(|| minted_note(Kind::Binary, &name, &installed.id)),
                id: installed.id,
                fingerprint,
                files: BTreeMap::new(),
                renamed,
            }
        }
        Err(e) => Landed::Failed(e),
    }
}

fn reland_binary(
    binaries: &crate::binary::Binaries,
    root: &Path,
    layout_el: &LayoutElement,
    ledger_el: &LedgerElement,
    project: Option<&str>,
    forced: bool,
) -> Relanded {
    let existing = match binaries.get(&ledger_el.id) {
        Ok(Some(b)) => b,
        Ok(None) => {
            return Relanded::Failed(format!(
                "binary {} is no longer present on disk",
                ledger_el.id
            ));
        }
        Err(e) => return Relanded::Failed(e),
    };
    let live_fp = fingerprint_binary(binaries, &ledger_el.id, &existing.manifest.bin);
    if live_fp != ledger_el.fingerprint && !forced {
        return Relanded::Skipped(drift_note());
    }
    let text = match std::fs::read_to_string(root.join(&layout_el.path)) {
        Ok(t) => t,
        Err(e) => return Relanded::Failed(e.to_string()),
    };
    let manifest: crate::binary::BinaryManifest = match toml::from_str(&text) {
        Ok(m) => m,
        Err(e) => return Relanded::Failed(format!("binaries/{}.toml: {e}", ledger_el.name)),
    };
    match binaries.update(&ledger_el.id, &ledger_el.name, &manifest, project, forced) {
        Ok((updated, _)) => {
            let fingerprint = fingerprint_binary(binaries, &ledger_el.id, &updated.manifest.bin);
            Relanded::Ok {
                changed: fingerprint != ledger_el.fingerprint,
                note: forced_note(live_fp != ledger_el.fingerprint),
                fingerprint,
                files: BTreeMap::new(),
            }
        }
        Err(e) => Relanded::Failed(e),
    }
}

fn land_llm(
    backends: &adi_agents::llm::LlmBackends,
    root: &Path,
    el: &LayoutElement,
    secrets: &adi_secrets::Secrets,
    missing: &mut BTreeSet<String>,
    may_mint: bool,
) -> Landed {
    let name = el.name.clone().unwrap_or_default();
    let taken = |candidate: &str| matches!(backends.get(candidate), Ok(Some(_)));
    let id = if taken(&name) {
        if !may_mint {
            return Landed::Blocked(refuse_reason(Kind::Llm, &name));
        }
        adi_config::mint(&name, "backend", |candidate| taken(candidate))
    } else {
        name.clone()
    };
    let text = match std::fs::read_to_string(root.join(&el.path)) {
        Ok(t) => t,
        Err(e) => return Landed::Failed(e.to_string()),
    };
    let mut manifest: adi_agents::llm::LlmBackendManifest = match toml::from_str(&text) {
        Ok(m) => m,
        Err(e) => return Landed::Failed(format!("llm/{name}.toml: {e}")),
    };
    let note = strip_stamps_note(
        &format!("llm/{name}.toml"),
        manifest.created_at != 0 || manifest.updated_at != 0,
    );
    manifest.created_at = 0;
    manifest.updated_at = 0;
    if let Some(key) = manifest.api_key_env.clone()
        && !secret_set(secrets, None, &key)
    {
        missing.insert(key);
    }
    let note = note.or_else(|| (id != name).then(|| minted_note(Kind::Llm, &name, &id)));
    match backends.save(&id, manifest) {
        Ok(_) => Landed::Ok {
            fingerprint: fingerprint_file(&backends.dir().join(format!("{id}.toml"))),
            files: BTreeMap::new(),
            renamed: id != name,
            id,
            note,
        },
        Err(e) => Landed::Failed(e.to_string()),
    }
}

/// `update`'s own fast-forward of an already-landed LLM backend — always verbatim, since this kind
/// never mints past a collision (its id is always its published name).
fn reland_llm(
    backends: &adi_agents::llm::LlmBackends,
    root: &Path,
    layout_el: &LayoutElement,
    ledger_el: &LedgerElement,
    forced: bool,
) -> Relanded {
    let path = backends.dir().join(format!("{}.toml", ledger_el.id));
    let live_fp = fingerprint_file(&path);
    if live_fp != ledger_el.fingerprint && !forced {
        return Relanded::Skipped(drift_note());
    }
    let text = match std::fs::read_to_string(root.join(&layout_el.path)) {
        Ok(t) => t,
        Err(e) => return Relanded::Failed(e.to_string()),
    };
    let manifest: adi_agents::llm::LlmBackendManifest = match toml::from_str(&text) {
        Ok(m) => m,
        Err(e) => return Relanded::Failed(format!("llm/{}.toml: {e}", ledger_el.name)),
    };
    match backends.save(&ledger_el.id, manifest) {
        Ok(_) => {
            let fingerprint = fingerprint_file(&path);
            Relanded::Ok {
                changed: fingerprint != ledger_el.fingerprint,
                note: forced_note(live_fp != ledger_el.fingerprint),
                fingerprint,
                files: BTreeMap::new(),
            }
        }
        Err(e) => Relanded::Failed(e.to_string()),
    }
}

/// `mcp/<name>.toml` lands exactly like an LLM backend (same collision regime — an agent's own
/// `mcp` list may name this id verbatim, so a suffixed id would silently point it at a stranger's
/// server — same mint-or-refuse logic, same stamp-stripping), with two differences: it may be
/// filed under a project (an MCP server is as much "this project's integration" as a tool is), and
/// its missing-secrets set is collected from every header/env value the transport declares, not
/// one `api_key_env` field.
fn land_mcp(
    servers: &adi_mcp::McpServers,
    root: &Path,
    el: &LayoutElement,
    project: Option<&str>,
    secrets: &adi_secrets::Secrets,
    missing: &mut BTreeSet<String>,
    may_mint: bool,
) -> Landed {
    let name = el.name.clone().unwrap_or_default();
    let taken = |candidate: &str| matches!(servers.get(candidate), Ok(Some(_)));
    let id = if taken(&name) {
        if !may_mint {
            return Landed::Blocked(refuse_reason(Kind::Mcp, &name));
        }
        adi_config::mint(&name, "mcp", |candidate| taken(candidate))
    } else {
        name.clone()
    };
    let text = match std::fs::read_to_string(root.join(&el.path)) {
        Ok(t) => t,
        Err(e) => return Landed::Failed(e.to_string()),
    };
    let mut manifest: adi_mcp::Manifest = match toml::from_str(&text) {
        Ok(m) => m,
        Err(e) => return Landed::Failed(format!("mcp/{name}.toml: {e}")),
    };
    let note = strip_stamps_note(
        &format!("mcp/{name}.toml"),
        manifest.created_at != 0 || manifest.updated_at != 0,
    );
    manifest.created_at = 0;
    manifest.updated_at = 0;
    manifest.project = project.map(str::to_string);
    for secret_name in manifest.transport.required_secrets() {
        if !secret_set(secrets, project, &secret_name) {
            missing.insert(secret_name);
        }
    }
    let note = note.or_else(|| (id != name).then(|| minted_note(Kind::Mcp, &name, &id)));
    match servers.save(&id, manifest) {
        Ok(_) => Landed::Ok {
            fingerprint: fingerprint_file(&servers.dir().join(format!("{id}.toml"))),
            files: BTreeMap::new(),
            renamed: id != name,
            id,
            note,
        },
        Err(e) => Landed::Failed(e.to_string()),
    }
}

/// `update`'s own fast-forward of an already-landed server — same reasoning as [`reland_llm`],
/// except a reland never rewrites [`adi_mcp::Manifest::project`]: it is this machine's own
/// decision made once at install, not something a later pin can honestly carry an opinion about.
fn reland_mcp(
    servers: &adi_mcp::McpServers,
    root: &Path,
    layout_el: &LayoutElement,
    ledger_el: &LedgerElement,
    forced: bool,
) -> Relanded {
    let path = servers.dir().join(format!("{}.toml", ledger_el.id));
    let live_fp = fingerprint_file(&path);
    if live_fp != ledger_el.fingerprint && !forced {
        return Relanded::Skipped(drift_note());
    }
    let text = match std::fs::read_to_string(root.join(&layout_el.path)) {
        Ok(t) => t,
        Err(e) => return Relanded::Failed(e.to_string()),
    };
    let mut manifest: adi_mcp::Manifest = match toml::from_str(&text) {
        Ok(m) => m,
        Err(e) => return Relanded::Failed(format!("mcp/{}.toml: {e}", ledger_el.name)),
    };
    // Carried over from the live definition rather than re-read from the repository: the
    // repository's own copy never had an operator's project assignment to begin with.
    manifest.project = match servers.get(&ledger_el.id) {
        Ok(Some(live)) => live.manifest.project,
        _ => None,
    };
    match servers.save(&ledger_el.id, manifest) {
        Ok(_) => {
            let fingerprint = fingerprint_file(&path);
            Relanded::Ok {
                changed: fingerprint != ledger_el.fingerprint,
                note: forced_note(live_fp != ledger_el.fingerprint),
                fingerprint,
                files: BTreeMap::new(),
            }
        }
        Err(e) => Relanded::Failed(e.to_string()),
    }
}

fn land_embedding(
    backends: &adi_embeddings::EmbeddingBackends,
    root: &Path,
    el: &LayoutElement,
    secrets: &adi_secrets::Secrets,
    missing: &mut BTreeSet<String>,
    may_mint: bool,
) -> Landed {
    let name = el.name.clone().unwrap_or_default();
    let taken = |candidate: &str| matches!(backends.get(candidate), Ok(Some(_)));
    let id = if taken(&name) {
        if !may_mint {
            return Landed::Blocked(refuse_reason(Kind::Embedding, &name));
        }
        adi_config::mint(&name, "backend", |candidate| taken(candidate))
    } else {
        name.clone()
    };
    let text = match std::fs::read_to_string(root.join(&el.path)) {
        Ok(t) => t,
        Err(e) => return Landed::Failed(e.to_string()),
    };
    let mut manifest: adi_embeddings::EmbeddingBackendManifest = match toml::from_str(&text) {
        Ok(m) => m,
        Err(e) => return Landed::Failed(format!("embeddings/{name}.toml: {e}")),
    };
    let note = strip_stamps_note(
        &format!("embeddings/{name}.toml"),
        manifest.created_at != 0 || manifest.updated_at != 0,
    );
    manifest.created_at = 0;
    manifest.updated_at = 0;
    if let Some(key) = manifest.api_key_env.clone()
        && !secret_set(secrets, None, &key)
    {
        missing.insert(key);
    }
    let note = note.or_else(|| (id != name).then(|| minted_note(Kind::Embedding, &name, &id)));
    match backends.save(&id, manifest) {
        Ok(_) => Landed::Ok {
            fingerprint: fingerprint_file(&backends.dir().join(format!("{id}.toml"))),
            files: BTreeMap::new(),
            renamed: id != name,
            id,
            note,
        },
        Err(e) => Landed::Failed(e.to_string()),
    }
}

/// `update`'s own fast-forward of an already-landed embedding backend — the same verbatim-only
/// reasoning as [`reland_llm`].
fn reland_embedding(
    backends: &adi_embeddings::EmbeddingBackends,
    root: &Path,
    layout_el: &LayoutElement,
    ledger_el: &LedgerElement,
    forced: bool,
) -> Relanded {
    let path = backends.dir().join(format!("{}.toml", ledger_el.id));
    let live_fp = fingerprint_file(&path);
    if live_fp != ledger_el.fingerprint && !forced {
        return Relanded::Skipped(drift_note());
    }
    let text = match std::fs::read_to_string(root.join(&layout_el.path)) {
        Ok(t) => t,
        Err(e) => return Relanded::Failed(e.to_string()),
    };
    let manifest: adi_embeddings::EmbeddingBackendManifest = match toml::from_str(&text) {
        Ok(m) => m,
        Err(e) => return Relanded::Failed(format!("embeddings/{}.toml: {e}", ledger_el.name)),
    };
    match backends.save(&ledger_el.id, manifest) {
        Ok(_) => {
            let fingerprint = fingerprint_file(&path);
            Relanded::Ok {
                changed: fingerprint != ledger_el.fingerprint,
                note: forced_note(live_fp != ledger_el.fingerprint),
                fingerprint,
                files: BTreeMap::new(),
            }
        }
        Err(e) => Relanded::Failed(e.to_string()),
    }
}

fn land_project(
    projects: &adi_projects::Projects,
    root: &Path,
    el: &LayoutElement,
    bundle_slug: &str,
) -> Landed {
    let text = match std::fs::read_to_string(root.join(&el.path)) {
        Ok(t) => t,
        Err(e) => return Landed::Failed(e.to_string()),
    };
    let manifest: adi_projects::Manifest = match toml::from_str(&text) {
        Ok(m) => m,
        Err(e) => return Landed::Failed(format!("project/config.toml: {e}")),
    };
    let name = adi_config::clean(Some(manifest.name));
    match projects.create_with_id(bundle_slug, name, manifest.description, manifest.parent) {
        Ok(project) => Landed::Ok {
            fingerprint: fingerprint_file(
                &projects
                    .project_dir(&project.id)
                    .unwrap_or_default()
                    .join("config.toml"),
            ),
            files: BTreeMap::new(),
            renamed: false,
            id: project.id,
            note: None,
        },
        Err(adi_projects::Error::Exists(_)) => {
            Landed::Blocked(refuse_reason(Kind::Project, bundle_slug))
        }
        Err(e) => Landed::Failed(e.to_string()),
    }
}

/// A bundle-wide declaration (ADI-MONO-237): `require_project = true` beside `name`/`description`
/// in the bundle's own `project/config.toml` — a publisher's project scaffold is always optional
/// *unless* this says otherwise, the way n8n's does (its service needs the project's own
/// directory, not just a filing convenience).
///
/// Read straight off the file rather than through [`adi_projects::Manifest`] (parsed separately,
/// here — `land_project` keeps using that type for the fields it actually lands, and a stray key
/// neither type recognises is simply ignored by both): that type models the *real*, already-landed
/// project's own stored file, and has no business carrying a publish-time-only flag the installer
/// erases from every project it actually creates (`adi_projects::Projects::create_with_id` never
/// writes it back out). A bundle with no `project/config.toml` at all has nowhere to carry this,
/// so it answers `false` — nothing can require a project it does not also offer.
///
/// Lives in the tree rather than in the manifest entry (`crate::manifest::BundleEntry`) for the
/// same reason `elements` is read off the tree at install time rather than trusted from the
/// listing (decision #2): it is the bundle's own fact, true wherever the manifest that happens to
/// list it. An older ADI build that has never heard of this key reads `project/config.toml`'s
/// `name`/`description` exactly as before and silently ignores the rest — `toml`'s own `from_str`
/// drops an unrecognised key rather than refusing the document, the same tolerance `serde_json`
/// already gives every other field here — so a bundle published with it still installs on a
/// pre-ADI-MONO-237 client, just without the refusal this build adds.
fn requires_project_flag(clone_dir: &Path, tree: &Layout) -> bool {
    #[derive(Deserialize, Default)]
    struct Flag {
        #[serde(default)]
        require_project: bool,
    }
    let Some(project_el) = tree.elements.iter().find(|el| el.kind == Kind::Project) else {
        return false;
    };
    std::fs::read_to_string(clone_dir.join(&project_el.path))
        .ok()
        .and_then(|text| toml::from_str::<Flag>(&text).ok())
        .is_some_and(|flag| flag.require_project)
}

/// The listing's own best-effort echo of [`requires_project_flag`] — for the install dialog to
/// decide whether "Globally" is worth offering *before* the operator has tried installing at all.
/// Opportunistic rather than authoritative: nothing is cloned to answer this (a listing read must
/// stay cheap and never reach the network), so it reads whatever clone already sits at the global
/// scope's own path, left over from an earlier call — including one that refused — and answers
/// `false` when there is none yet. `install`'s own gate re-derives the real answer fresh, off the
/// pin that is actually live, every time; this can lag behind it by exactly one clone.
#[must_use]
pub fn requires_project(market: &Marketplace, marketplace: &str, slug: &str) -> bool {
    let clone_dir = bundle_dir(market, marketplace, slug, &Scope::Global);
    let Ok(tree) = layout::read_layout(&clone_dir, slug) else {
        return false;
    };
    requires_project_flag(&clone_dir, &tree)
}

#[cfg(test)]
mod tests {
    use super::*;

    // MARK: fixture plumbing — a bundle repository this test controls, synced like a real one

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(args)
            .output()
            .expect("git runs");
        assert!(out.status.success(), "git {args:?}: {out:?}");
    }

    fn git_init(dir: &Path) {
        std::fs::create_dir_all(dir).expect("dir");
        git(dir, &["init", "--quiet", "-b", "main"]);
        git(dir, &["config", "user.email", "publisher@example"]);
        git(dir, &["config", "user.name", "The Publisher"]);
    }

    fn git_commit(dir: &Path, msg: &str) -> String {
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "--quiet", "-m", msg]);
        let out = std::process::Command::new("git")
            .current_dir(dir)
            .args(["rev-parse", "HEAD"])
            .output()
            .expect("rev-parse");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn write_agent(root: &Path, name: &str, extra: &str) {
        std::fs::create_dir_all(root.join("agents")).expect("dir");
        std::fs::write(
            root.join("agents").join(format!("{name}.toml")),
            format!("backend = \"harness:adi\"\n{extra}"),
        )
        .expect("agent");
    }

    fn write_tool(root: &Path, name: &str) {
        std::fs::create_dir_all(root.join("tools")).expect("dir");
        std::fs::write(
            root.join("tools").join(format!("{name}.sh")),
            "#!/bin/sh\necho hi\n",
        )
        .expect("tool");
    }

    fn write_dashboard(root: &Path, name: &str) {
        let dir = root.join("dashboards").join(name);
        std::fs::create_dir_all(dir.join("frontend")).expect("frontend");
        std::fs::create_dir_all(dir.join("backend")).expect("backend");
        std::fs::write(dir.join("frontend").join("index.ts"), "// front\n").expect("front");
        std::fs::write(dir.join("backend").join("index.ts"), "// back\n").expect("back");
    }

    fn write_llm(root: &Path, name: &str) {
        std::fs::create_dir_all(root.join("llm")).expect("dir");
        std::fs::write(
            root.join("llm").join(format!("{name}.toml")),
            "runtime = \"harness:adi\"\n",
        )
        .expect("llm");
    }

    fn write_embedding(root: &Path, name: &str) {
        std::fs::create_dir_all(root.join("embeddings")).expect("dir");
        std::fs::write(
            root.join("embeddings").join(format!("{name}.toml")),
            "runtime = \"hash\"\nmodel = \"hash-bow-256\"\ndimensions = 256\n",
        )
        .expect("embedding");
    }

    /// An MCP server definition, `mcp/<name>.toml`, naming one secret it needs by `secret = {...}`
    /// — the collision/missing-secrets fixture both share.
    fn write_mcp(root: &Path, name: &str) {
        std::fs::create_dir_all(root.join("mcp")).expect("dir");
        std::fs::write(
            root.join("mcp").join(format!("{name}.toml")),
            "[transport]\nkind = \"http\"\nurl = \"http://n8n.adi/mcp/\"\n[transport.headers]\nAuthorization = { secret = \"N8N_TOKEN\" }\n",
        )
        .expect("mcp");
    }

    fn write_service(root: &Path, name: &str) {
        std::fs::create_dir_all(root.join("services")).expect("dir");
        std::fs::write(
            root.join("services").join(format!("{name}.yaml")),
            "proxy:\n  host: redis.adi\n",
        )
        .expect("service");
    }

    fn write_trigger(root: &Path, name: &str) {
        std::fs::create_dir_all(root.join("triggers")).expect("dir");
        std::fs::write(
            root.join("triggers").join(format!("{name}.toml")),
            "kind = \"background\"\ncode = \"true\"\nenabled = true\n",
        )
        .expect("trigger");
    }

    fn write_project(root: &Path, name: &str) {
        std::fs::create_dir_all(root.join("project")).expect("dir");
        std::fs::write(
            root.join("project").join("config.toml"),
            format!("name = \"{name}\"\n"),
        )
        .expect("project");
    }

    /// [`write_project`]'s own twin: the scaffold also sets `require_project` (ADI-MONO-237).
    fn write_project_requiring(root: &Path, name: &str) {
        std::fs::create_dir_all(root.join("project")).expect("dir");
        std::fs::write(
            root.join("project").join("config.toml"),
            format!("name = \"{name}\"\nrequire_project = true\n"),
        )
        .expect("project");
    }

    /// A template directory, `templates/<name>/`, carrying `template.toml` plus one file under
    /// `files/` — the shape `adi_templates::seed_defaults` never writes itself but a local
    /// template is free to (ADI-MONO-199's own `$ADI_TEMPLATE_DIR` contract).
    fn write_template(root: &Path, name: &str) {
        let dir = root.join("templates").join(name);
        std::fs::create_dir_all(dir.join("files")).expect("dir");
        std::fs::write(
            dir.join("template.toml"),
            format!(
                "label = \"{name}\"\nengine = \"bash\"\ncommand = 'cp \"$ADI_TEMPLATE_DIR/files/README.md\" \"$ADI_DASHBOARD_DIR/\"'\n"
            ),
        )
        .expect("template.toml");
        std::fs::write(dir.join("files").join("README.md"), "hello\n").expect("files/README.md");
    }

    /// Sync a source called `adi` whose one bundle is `slug`, standing at `commit` of `repo`.
    fn synced(market: &Marketplace, slug: &str, repo: &str, commit: &str) {
        let manifest = format!(
            r#"{{"name":"t","bundles":[{{"slug":"{slug}","name":"{slug}","repo":"{repo}","commit":"{commit}"}}]}}"#
        );
        // Seeded once, and asked about BY NAME: a scratch store is no longer empty to begin with
        // — every machine starts with the official marketplace (`sources::official`) — so an
        // `is_empty` guard here silently skipped the add and left `entry_of("adi", …)` looking
        // for a source nothing had created.
        if !crate::sources::list(market.config())
            .expect("sources")
            .iter()
            .any(|source| source.name == "adi")
        {
            crate::sources::add(market.config(), "adi", "https://example/marketplace.json")
                .expect("add");
        }
        crate::sync::sync_with(market, |_| Ok(manifest.clone().into_bytes())).expect("sync");
    }

    /// Build and sync a repository at `root/upstream`, populated by `build`, and answer
    /// `(market, repo url, commit)`.
    fn fixture(tag: &str, slug: &str, build: impl FnOnce(&Path)) -> (Marketplace, String, String) {
        let market = crate::tests::scratch(tag);
        let dir = market.config().root().join("publisher").join("upstream");
        git_init(&dir);
        build(&dir);
        let commit = git_commit(&dir, "v1");
        let repo = format!("file://{}", dir.display());
        synced(&market, slug, &repo, &commit);
        (market, repo, commit)
    }

    fn write_docker_service(root: &Path, name: &str) {
        std::fs::create_dir_all(root.join("services")).expect("dir");
        std::fs::write(
            root.join("services").join(format!("{name}.yaml")),
            "runner:\n  docker:\n    image: postgres:16\n",
        )
        .expect("service");
    }

    fn upstream_dir(market: &Marketplace) -> PathBuf {
        market.config().root().join("publisher").join("upstream")
    }

    /// Mutate the upstream repository and commit — the fixture's own stand-in for "the publisher
    /// cut a new release" — then re-sync `market` so its cached pin moves onto that new commit.
    fn advance(market: &Marketplace, slug: &str, repo: &str, mutate: impl FnOnce(&Path)) -> String {
        let root = upstream_dir(market);
        mutate(&root);
        let commit = git_commit(&root, "v2");
        synced(market, slug, repo, &commit);
        commit
    }

    fn bundle_dir_of(market: &Marketplace, slug: &str) -> PathBuf {
        bundle_dir(market, "adi", slug, &Scope::Global)
    }

    fn unwrap_bundle(outcome: BundleOutcome) -> BundleInstalled {
        match outcome {
            BundleOutcome::Bundle(installed) => installed,
            BundleOutcome::Legacy(_) => panic!("expected a general bundle, got the legacy path"),
        }
    }

    fn outcome_of<'a>(
        installed: &'a BundleInstalled,
        kind: Kind,
        name: &str,
    ) -> &'a ElementOutcome {
        installed
            .elements
            .iter()
            .find(|e| e.kind == kind && e.name == name)
            .unwrap_or_else(|| panic!("no outcome for {kind}/{name}: {installed:?}"))
    }

    fn update_of<'a>(done: &'a BundleUpdated, kind: Kind, name: &str) -> &'a ElementUpdateOutcome {
        done.elements
            .iter()
            .find(|e| e.kind == kind && e.name == name)
            .unwrap_or_else(|| panic!("no outcome for {kind}/{name}: {done:?}"))
    }

    /// Whether the listing calls the one install of `slug` on this machine behind its pin.
    fn outdated(market: &Marketplace, slug: &str) -> bool {
        let status = status(market, "adi", slug, &entry_of_adi(market, slug)).expect("installed");
        assert_eq!(status.installs.len(), 1, "{status:?}");
        status.installs[0].outdated
    }

    /// A binary element whose artifact for this host is the file at `artifact`, which has to hold
    /// `bytes` by the time something downloads it, and not before.
    fn write_binary(root: &Path, name: &str, artifact: &Path, bytes: &[u8]) {
        std::fs::create_dir_all(root.join("binaries")).expect("dir");
        std::fs::write(
            root.join("binaries").join(format!("{name}.toml")),
            format!(
                "[platforms.\"{}-{}\"]\nurl = \"file://{}\"\nsha256 = \"{}\"\n",
                std::env::consts::OS,
                std::env::consts::ARCH,
                artifact.display(),
                fingerprint_bytes(bytes)
            ),
        )
        .expect("binary");
    }

    /// Leaves the ledger of `slug` in `scope` as some other build could have written it, and
    /// answers where it is.
    fn rewrite_elements(
        market: &Marketplace,
        slug: &str,
        scope: &Scope,
        edit: impl FnOnce(&mut Vec<serde_json::Value>),
    ) -> PathBuf {
        let path = market
            .config()
            .module(crate::MODULE)
            .raw_path(&ledger_raw_name("adi", slug, scope));
        let bytes = std::fs::read(&path).expect("ledger");
        let mut ledger: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
        edit(ledger["elements"].as_array_mut().expect("elements"));
        std::fs::write(&path, serde_json::to_vec(&ledger).expect("encode")).expect("write");
        path
    }

    /// Runs `call`, then puts the store back to what a process killed in the middle of it leaves
    /// behind: as it was while `call` was downloading the binary at `artifact`, which holds `bytes`
    /// from then on.
    ///
    /// The moment is held by a named pipe in the artifact's place: neither end of one opens until
    /// the other does. The store goes back to the path it was at, because the fingerprint of a tool
    /// or a binary takes its path in.
    #[cfg(unix)]
    fn kill_while_downloading(
        market: &Marketplace,
        artifact: &Path,
        bytes: &'static [u8],
        call: impl FnOnce(),
    ) {
        use std::io::Write as _;

        let made = std::process::Command::new("mkfifo").arg(artifact).status();
        assert!(made.expect("run mkfifo").success());
        let root = market.config().root().to_path_buf();
        let left = root.with_extension("killed");
        let (copied, was_copied) = std::sync::mpsc::channel();
        let (from, to, pipe) = (root.clone(), left.clone(), artifact.to_path_buf());
        std::thread::spawn(move || {
            let mut held = std::fs::OpenOptions::new()
                .write(true)
                .open(&pipe)
                .expect("open the pipe");
            std::fs::remove_file(&pipe).expect("unlink the pipe");
            std::fs::write(&pipe, bytes).expect("artifact");
            let cp = std::process::Command::new("cp")
                .arg("-R")
                .args([&from, &to])
                .status();
            assert!(cp.expect("run cp").success());
            copied.send(()).expect("the call is still downloading");
            held.write_all(bytes).expect("let the call go on");
        });
        call();
        was_copied
            .try_recv()
            .expect("nothing was downloaded, so the call was never stopped");
        std::fs::remove_dir_all(&root).expect("drop what the call went on to do");
        std::fs::rename(&left, &root).expect("put back what it had done by then");
    }

    // MARK: the tests

    #[test]
    fn a_full_bundle_lands_every_kind_through_its_own_store() {
        let (market, _repo, commit) = fixture("full", "crm-suite", |root| {
            write_project(root, "CRM Suite");
            write_agent(
                root,
                "sales-bot",
                "bin_tools = [\"csv-import\"]\nmcp = [\"n8n\"]\n",
            );
            write_tool(root, "csv-import");
            write_mcp(root, "n8n");
            write_dashboard(root, "crm");
            write_llm(root, "gpt5");
            write_embedding(root, "e5");
            write_service(root, "redis");
            write_trigger(root, "nightly");
        });

        let installed = unwrap_bundle(
            install(&market, "adi/crm-suite", "", false, &Scope::Global).expect("install"),
        );
        assert_eq!(installed.marketplace, "adi");
        assert_eq!(installed.slug, "crm-suite");
        assert_eq!(installed.elements.len(), 9, "{:?}", installed.elements);
        assert!(
            installed.elements.iter().all(|e| e.id.is_some()),
            "{:?}",
            installed.elements
        );
        assert_eq!(
            installed.missing_secrets,
            vec!["N8N_TOKEN".to_string()],
            "the mcp element's own header names a secret nobody has set"
        );

        // The project landed under the bundle's own slug, and every sibling was filed under it.
        assert_eq!(installed.project.as_deref(), Some("crm-suite"));
        let agent_id = outcome_of(&installed, Kind::Agent, "sales-bot")
            .id
            .clone()
            .expect("agent id");
        let agent = adi_agents::Agents::with_config(market.config().clone())
            .get(&agent_id)
            .expect("get")
            .expect("present");
        assert_eq!(agent.manifest.project.as_deref(), Some("crm-suite"));
        // The tool landed verbatim, so the untouched `bin_tools` reference already resolves.
        assert_eq!(agent.manifest.bin_tools, vec!["csv-import".to_string()]);
        assert_eq!(agent.manifest.mcp, vec!["n8n".to_string()]);

        let tool = adi_tools::Tools::with_config(market.config().clone())
            .get("csv-import")
            .expect("get")
            .expect("present");
        assert_eq!(
            tool.id, "csv-import",
            "a refuse-kind lands under its exact published name"
        );

        let mcp_id = outcome_of(&installed, Kind::Mcp, "n8n")
            .id
            .clone()
            .expect("id");
        assert_eq!(
            mcp_id, "n8n",
            "a refuse-kind lands under its exact published name"
        );
        let server = adi_mcp::McpServers::with_config(market.config().clone())
            .get("n8n")
            .expect("get")
            .expect("present");
        assert_eq!(
            server.manifest.project.as_deref(),
            Some("crm-suite"),
            "filed like a tool"
        );
        assert_eq!(
            server.manifest.transport.required_secrets(),
            std::collections::BTreeSet::from(["N8N_TOKEN".to_string()])
        );

        let dashboard_id = outcome_of(&installed, Kind::Dashboard, "crm")
            .id
            .clone()
            .expect("id");
        assert!(
            market
                .dashboards_dir()
                .join(&dashboard_id)
                .join("frontend")
                .join("index.ts")
                .is_file()
        );
        assert!(
            market
                .dashboards_dir()
                .join(&dashboard_id)
                .join(".adi")
                .join("hive.yaml.archived")
                .is_file(),
            "arrives inert, exactly like v1's own app"
        );

        assert!(
            adi_agents::llm::LlmBackends::with_config(market.config().clone())
                .get("gpt5")
                .expect("get")
                .is_some()
        );
        assert!(
            adi_embeddings::EmbeddingBackends::with_config(market.config().clone())
                .get("e5")
                .expect("get")
                .is_some()
        );

        // A hive service is parked, never in the live hive.yaml.
        let parked = services_dir(&market, "adi", "crm-suite", &Scope::Global).join("redis.yaml");
        assert!(parked.is_file());
        assert!(
            !market
                .config()
                .module("hive")
                .dir()
                .join("hive.yaml")
                .exists()
        );

        // A trigger arrives forced disabled, whatever the repository shipped.
        let trigger_id = outcome_of(&installed, Kind::Trigger, "nightly")
            .id
            .clone()
            .expect("id");
        let trigger = adi_triggers::Triggers::with_config(market.config().clone())
            .get(&trigger_id)
            .expect("get")
            .expect("present");
        assert!(!trigger.manifest.enabled, "forced inert on arrival");

        // Provenance: the permanent clone, kept — and the ledger, naming every element.
        let clone_dir = bundle_dir_of(&market, "crm-suite");
        assert!(clone_dir.join(".git").is_dir());
        assert_eq!(git::head(&clone_dir).as_deref(), Some(commit.as_str()));
        let ledger = read_ledger(&market, "adi", "crm-suite", &Scope::Global).expect("ledger");
        assert_eq!(ledger.elements.len(), 9);
        assert!(ledger.elements.iter().all(|e| !e.fingerprint.is_empty()));
        assert_eq!(ledger.commit, commit);

        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn without_a_project_scaffold_every_sibling_lands_unfiled() {
        let (market, ..) = fixture("no-project", "solo-agent", |root| {
            write_agent(root, "solo", "");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/solo-agent", "", false, &Scope::Global).expect("install"),
        );
        assert_eq!(installed.project, None);
        let id = outcome_of(&installed, Kind::Agent, "solo")
            .id
            .clone()
            .expect("id");
        let agent = adi_agents::Agents::with_config(market.config().clone())
            .get(&id)
            .expect("get")
            .expect("present");
        assert_eq!(agent.manifest.project, None);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    // MARK: require_project (ADI-MONO-237) — `project/config.toml`'s own `require_project = true`
    // declares this bundle's elements never land with no project, enforced wherever `install` or
    // `update` would otherwise file one that way.

    #[test]
    fn require_project_refuses_an_element_level_install_with_no_destination() {
        let (market, ..) = fixture("req-element", "n8n", |root| {
            write_project_requiring(root, "n8n");
            write_service(root, "web");
        });
        let err = install(&market, "adi/n8n/services/web", "", false, &Scope::Global)
            .expect_err("no destination, and this call never touches the scaffold");
        assert!(
            matches!(err, Error::ProjectRequired(ref s) if s == "n8n"),
            "{err}"
        );
        assert!(err.to_string().contains("--new-project") && err.to_string().contains("--project"));

        // Nothing landed — not even the project, which this call never asked for.
        assert!(read_ledger(&market, "adi", "n8n", &Scope::Global).is_none());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn require_project_lets_a_whole_bundle_install_use_its_own_scaffold() {
        let (market, ..) = fixture("req-scaffold", "n8n", |root| {
            write_project_requiring(root, "n8n");
            write_service(root, "web");
        });
        // No `--project`/`--new-project` at all — exactly today's "install plain" path — still
        // lands a project, because the bundle's own scaffold is what answers the gate.
        let installed =
            unwrap_bundle(install(&market, "adi/n8n", "", false, &Scope::Global).expect("install"));
        assert_eq!(installed.project.as_deref(), Some("n8n"));
        assert!(outcome_of(&installed, Kind::Service, "web").id.is_some());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn require_project_lets_an_element_level_install_follow_an_explicit_project() {
        let (market, ..) = fixture("req-explicit", "n8n", |root| {
            write_project_requiring(root, "n8n");
            write_service(root, "web");
        });
        adi_projects::Projects::with_config(market.config().clone())
            .create_with_id("ops", Some("Ops".to_string()), None, None)
            .expect("project");
        // The scaffold is never selected (an element-only address), but `--project ops` already
        // answers the question it exists to answer.
        let installed = unwrap_bundle(
            install(
                &market,
                "adi/n8n/services/web",
                "",
                false,
                &Scope::Project("ops".to_string()),
            )
            .expect("install"),
        );
        assert!(outcome_of(&installed, Kind::Service, "web").id.is_some());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_bundle_with_no_scaffold_at_all_has_nowhere_to_require_a_project() {
        // There is no `project/config.toml` for `require_project` to live in, so there is nothing
        // for this bundle to assert — an element-level, no-destination install keeps working
        // exactly as every bundle without the declaration already does.
        let (market, ..) = fixture("req-no-scaffold", "redis-only", |root| {
            write_service(root, "redis");
        });
        let installed = unwrap_bundle(
            install(
                &market,
                "adi/redis-only/services/redis",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        assert!(outcome_of(&installed, Kind::Service, "redis").id.is_some());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn require_project_stops_the_rest_of_the_call_when_the_scaffold_itself_is_blocked() {
        // A stranger project already sits at the id the scaffold would land under, so `land_project`
        // blocks it (the project kind's own refuse-on-collision rule) — the service ranked after it
        // in the same call must not be filed with no project either.
        let (market, ..) = fixture("req-blocked-scaffold", "n8n", |root| {
            write_project_requiring(root, "n8n");
            write_service(root, "web");
        });
        adi_projects::Projects::with_config(market.config().clone())
            .create_with_id("n8n", Some("Somebody else's".to_string()), None, None)
            .expect("seed a stranger at the scaffold's own id");

        let installed =
            unwrap_bundle(install(&market, "adi/n8n", "", false, &Scope::Global).expect("install"));
        let project_outcome = outcome_of(&installed, Kind::Project, "n8n");
        assert!(project_outcome.id.is_none(), "{project_outcome:?}");
        let service_outcome = outcome_of(&installed, Kind::Service, "web");
        assert!(service_outcome.id.is_none(), "{service_outcome:?}");
        assert!(
            service_outcome
                .note
                .as_deref()
                .is_some_and(|n| n.contains("requires a project")),
            "{service_outcome:?}"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn require_project_refuses_to_update_a_ledger_that_never_got_one() {
        // Written by hand rather than through `install` — the only way such a ledger could exist
        // is data older than the publisher adding the declaration (`install`'s own gate never
        // produces one), so this stands in for that history.
        let (market, repo, _commit) = fixture("req-update", "n8n", |root| {
            write_project_requiring(root, "n8n");
            write_service(root, "web");
        });
        // `update` fast-forwards an existing permanent clone — seed one the same way a real first
        // install would, without going through `install` itself (which would refuse this exact
        // ledger shape, per the test above).
        let entry = entry_of_adi(&market, "n8n");
        ensure_clone(
            &market,
            "adi",
            "n8n",
            &Scope::Global,
            &bundle_dir_of(&market, "n8n"),
            &entry,
        )
        .expect("clone");
        let ledger = Ledger {
            marketplace: "adi".to_string(),
            slug: "n8n".to_string(),
            repo: repo.clone(),
            // Different from the real pin, on purpose: `update` short-circuits with no tree read
            // at all when nothing moved, and this test is about the branch that does read it.
            commit: "0".repeat(40),
            branch: None,
            installed_at: adi_config::now_unix(),
            updated_at: None,
            elements: vec![LedgerElement {
                kind: Kind::Service,
                name: "web".to_string(),
                id: "web".to_string(),
                fingerprint: String::new(),
                files: BTreeMap::new(),
                commit: None,
            }],
        };
        write_ledger(&market, "adi", "n8n", &Scope::Global, &ledger).expect("seed ledger");

        let err = update(&market, "adi", "n8n", &Scope::Global, &[])
            .expect_err("no project, and the pin's own scaffold requires one");
        assert!(matches!(err, Error::ProjectRequired(_)), "{err}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_bundle_with_no_require_project_keeps_landing_a_service_with_no_project() {
        // Today's behaviour, unchanged: the declaration is opt-in, and a bundle that never set it
        // still lets an element-level install land with nothing to file it under.
        let (market, ..) = fixture("req-unset", "n8n-like", |root| {
            write_project(root, "n8n-like");
            write_service(root, "web");
        });
        let installed = unwrap_bundle(
            install(
                &market,
                "adi/n8n-like/services/web",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        assert!(outcome_of(&installed, Kind::Service, "web").id.is_some());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn requires_project_reads_the_scaffold_of_whatever_clone_already_sits_on_disk() {
        let (market, ..) = fixture("req-listing", "n8n", |root| {
            write_project_requiring(root, "n8n");
            write_service(root, "web");
        });
        // Nothing cloned yet — the listing has nothing to read, so it answers `false` rather than
        // guessing.
        assert!(!requires_project(&market, "adi", "n8n"));

        // A refused call still clones (the gate runs after `ensure_clone`) — so even though this
        // one install call did not land anything, the *next* listing read already knows better.
        let _ = install(&market, "adi/n8n/services/web", "", false, &Scope::Global);
        assert!(requires_project(&market, "adi", "n8n"));
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_repository_versioned_stamp_is_dropped_with_a_note() {
        let (market, ..) = fixture("stamped", "stamped-bundle", |root| {
            write_agent(root, "old", "created_at = 111\nupdated_at = 222\n");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/stamped-bundle", "", false, &Scope::Global).expect("install"),
        );
        let outcome = outcome_of(&installed, Kind::Agent, "old");
        assert!(
            outcome
                .note
                .as_deref()
                .is_some_and(|n| n.contains("created_at/updated_at")),
            "{outcome:?}"
        );
        let agent = adi_agents::Agents::with_config(market.config().clone())
            .get(outcome.id.as_deref().expect("id"))
            .expect("get")
            .expect("present");
        assert_ne!(
            agent.manifest.created_at, 111,
            "stamped fresh, not the repository's own"
        );
        assert!(agent.manifest.created_at > 0);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// Installing an agent is a genuine creation on this machine, whoever published it — the
    /// publisher's own `created_by` is dropped exactly like their `created_at`/`updated_at`, and this
    /// installer's own caller is credited instead.
    ///
    /// `$ADI_AGENT` / `$ADI_RUN_ID` are cleared for the call so the test is honest about the
    /// no-caller case regardless of whether it happens to run inside an agent's own turn — this is
    /// the one test in this process that touches them.
    #[test]
    fn installing_an_agent_credits_the_installer_not_the_publisher() {
        // SAFETY: see doc comment above — the one test here that touches these two.
        let agent_env = std::env::var("ADI_AGENT").ok();
        let conv_env = std::env::var("ADI_RUN_ID").ok();
        #[allow(unsafe_code)]
        unsafe {
            std::env::remove_var("ADI_AGENT");
            std::env::remove_var("ADI_RUN_ID");
        }

        let (market, ..) = fixture("created-by", "created-by-bundle", |root| {
            write_agent(root, "old", "created_by = \"agent:their-machine\"\n");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/created-by-bundle", "", false, &Scope::Global).expect("install"),
        );
        let id = outcome_of(&installed, Kind::Agent, "old")
            .id
            .clone()
            .expect("id");
        let agent = adi_agents::Agents::with_config(market.config().clone())
            .get(&id)
            .expect("get")
            .expect("present");
        assert_eq!(
            agent.manifest.created_by,
            adi_agents::launcher::HUMAN,
            "the publisher's attribution is dropped, not carried across machines"
        );
        let _ = std::fs::remove_dir_all(market.config().root());

        #[allow(unsafe_code)]
        unsafe {
            match agent_env {
                Some(v) => std::env::set_var("ADI_AGENT", v),
                None => std::env::remove_var("ADI_AGENT"),
            }
            match conv_env {
                Some(v) => std::env::set_var("ADI_RUN_ID", v),
                None => std::env::remove_var("ADI_RUN_ID"),
            }
        }
    }

    #[test]
    fn agents_dashboards_triggers_and_services_mint_freely_on_a_collision() {
        let (market, ..) = fixture("mint", "mint-bundle", |root| {
            write_agent(root, "sales-bot", "");
            write_dashboard(root, "crm");
            write_trigger(root, "nightly");
            write_service(root, "redis");
        });
        let agents = adi_agents::Agents::with_config(market.config().clone());
        agents
            .save("sales-bot", adi_agents::StoredAgentManifest::default())
            .expect("seed a stranger at the same id");
        std::fs::create_dir_all(market.dashboards_dir().join("crm")).expect("seed dashboard dir");
        adi_triggers::Triggers::with_config(market.config().clone())
            .save("nightly", adi_triggers::TriggerManifest::default())
            .expect("seed a stranger trigger");
        std::fs::create_dir_all(services_dir(&market, "adi", "mint-bundle", &Scope::Global))
            .expect("dir");
        std::fs::write(
            services_dir(&market, "adi", "mint-bundle", &Scope::Global).join("redis.yaml"),
            "proxy:\n  host: somebody-elses.adi\n",
        )
        .expect("seed a stranger service");

        let installed = unwrap_bundle(
            install(&market, "adi/mint-bundle", "", false, &Scope::Global).expect("install"),
        );
        for (kind, name) in [
            (Kind::Agent, "sales-bot"),
            (Kind::Dashboard, "crm"),
            (Kind::Trigger, "nightly"),
            (Kind::Service, "redis"),
        ] {
            let outcome = outcome_of(&installed, kind, name);
            let id = outcome
                .id
                .as_deref()
                .unwrap_or_else(|| panic!("{kind}/{name} was blocked: {outcome:?}"));
            assert_ne!(
                id, name,
                "{kind}/{name} should have been minted past the stranger"
            );
            assert!(outcome.renamed, "{kind:?}/{name}: {outcome:?}");
        }
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_tool_collision_is_refused_not_renamed() {
        let (market, ..) = fixture("tool-collide", "tool-bundle", |root| {
            write_tool(root, "csv-import");
        });
        let tools = adi_tools::Tools::with_config(market.config().clone());
        tools
            .create_file(
                "csv-import",
                None,
                "sh",
                None,
                Some("#!/bin/sh\necho stranger\n".into()),
            )
            .expect("seed a stranger tool at the same id");

        let installed = unwrap_bundle(
            install(&market, "adi/tool-bundle", "", false, &Scope::Global).expect("install"),
        );
        let outcome = outcome_of(&installed, Kind::Tool, "csv-import");
        assert!(outcome.id.is_none(), "{outcome:?}");
        assert!(
            outcome
                .note
                .as_deref()
                .is_some_and(|n| n.contains("already exists")),
            "{outcome:?}"
        );

        // The stranger's script is untouched — a refuse-kind collision never overwrites.
        assert_eq!(
            tools.read_script("csv-import").expect("read"),
            "#!/bin/sh\necho stranger\n"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn an_mcp_server_collision_is_refused_not_overwritten_but_mints_in_a_project() {
        let (market, ..) = fixture("mcp-collide", "mcp-bundle", |root| {
            write_mcp(root, "n8n");
        });
        let servers = adi_mcp::McpServers::with_config(market.config().clone());
        servers
            .save(
                "n8n",
                adi_mcp::Manifest::new(
                    "the stranger's",
                    adi_mcp::Transport::Stdio {
                        command: "echo".into(),
                        args: vec![],
                        env: std::collections::BTreeMap::new(),
                    },
                ),
            )
            .expect("seed a stranger server at the same id");

        let installed = unwrap_bundle(
            install(&market, "adi/mcp-bundle", "", false, &Scope::Global).expect("install"),
        );
        let outcome = outcome_of(&installed, Kind::Mcp, "n8n");
        assert!(outcome.id.is_none(), "{outcome:?}");
        assert!(
            outcome
                .note
                .as_deref()
                .is_some_and(|n| n.contains("already exists")),
            "{outcome:?}"
        );

        // The stranger's definition is untouched — a refuse-kind collision never overwrites.
        let stranger = servers.get("n8n").expect("get").expect("present");
        assert_eq!(stranger.manifest.name, "the stranger's");

        // A project-scoped install of the same bundle mints past the collision instead, and lands
        // beside the global copy under an id of its own.
        adi_projects::Projects::with_config(market.config().clone())
            .create_with_id("acme", Some("Acme".to_string()), None, None)
            .expect("project");
        let installed = unwrap_bundle(
            install(
                &market,
                "adi/mcp-bundle",
                "",
                false,
                &Scope::Project("acme".to_string()),
            )
            .expect("install"),
        );
        let outcome = outcome_of(&installed, Kind::Mcp, "n8n");
        let minted_id = outcome.id.clone().expect("minted id");
        assert_ne!(minted_id, "n8n");
        assert!(outcome.renamed);

        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn an_llm_backend_collision_is_refused_not_overwritten() {
        let (market, ..) = fixture("llm-collide", "llm-bundle", |root| {
            write_llm(root, "gpt5");
        });
        let backends = adi_agents::llm::LlmBackends::with_config(market.config().clone());
        backends
            .save(
                "gpt5",
                adi_agents::llm::LlmBackendManifest {
                    runtime: "pty:codex".into(),
                    ..Default::default()
                },
            )
            .expect("seed a stranger backend at the same id");

        let installed = unwrap_bundle(
            install(&market, "adi/llm-bundle", "", false, &Scope::Global).expect("install"),
        );
        let outcome = outcome_of(&installed, Kind::Llm, "gpt5");
        assert!(outcome.id.is_none(), "{outcome:?}");

        let stranger = backends.get("gpt5").expect("get").expect("present");
        assert_eq!(
            stranger.manifest.runtime.to_string(),
            "pty:codex",
            "untouched by the refusal"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn an_embedding_backend_collision_is_refused_not_overwritten() {
        let (market, ..) = fixture("embed-collide", "embed-bundle", |root| {
            write_embedding(root, "e5");
        });
        let backends = adi_embeddings::EmbeddingBackends::with_config(market.config().clone());
        backends
            .save(
                "e5",
                adi_embeddings::EmbeddingBackendManifest {
                    runtime: adi_embeddings::backend::Runtime::Hash,
                    model: "hash-bow-256".into(),
                    dimensions: 256,
                    label: "the stranger's".into(),
                    ..Default::default()
                },
            )
            .expect("seed a stranger backend at the same id");

        let installed = unwrap_bundle(
            install(&market, "adi/embed-bundle", "", false, &Scope::Global).expect("install"),
        );
        let outcome = outcome_of(&installed, Kind::Embedding, "e5");
        assert!(outcome.id.is_none(), "{outcome:?}");
        let stranger = backends.get("e5").expect("get").expect("present");
        assert_eq!(stranger.manifest.label, "the stranger's");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_project_scaffold_collision_is_refused() {
        let (market, ..) = fixture("project-collide", "proj-bundle", |root| {
            write_project(root, "Proj Bundle");
        });
        adi_projects::Projects::with_config(market.config().clone())
            .create_with_id("proj-bundle", Some("A stranger".into()), None, None)
            .expect("seed a stranger project at the same id");

        let installed = unwrap_bundle(
            install(&market, "adi/proj-bundle", "", false, &Scope::Global).expect("install"),
        );
        let outcome = outcome_of(&installed, Kind::Project, "proj-bundle");
        assert!(outcome.id.is_none(), "{outcome:?}");
        assert_eq!(
            installed.project, None,
            "nothing landed to file a sibling under"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_declared_secret_that_is_not_set_lands_the_element_anyway_and_is_reported() {
        let (market, ..) = fixture("secret", "secret-bundle", |root| {
            write_agent(
                root,
                "sales-bot",
                "[[secrets]]\nname = \"OPENAI_API_KEY\"\n",
            );
        });
        let installed = unwrap_bundle(
            install(&market, "adi/secret-bundle", "", false, &Scope::Global).expect("install"),
        );
        let outcome = outcome_of(&installed, Kind::Agent, "sales-bot");
        assert!(
            outcome.id.is_some(),
            "lands regardless — a secret is a report, not a gate"
        );
        assert_eq!(
            installed.missing_secrets,
            vec!["OPENAI_API_KEY".to_string()]
        );
        assert!(installed.notes[0].contains("OPENAI_API_KEY"));
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn an_agent_naming_a_tool_the_operator_did_not_install_is_not_an_error() {
        let (market, ..) = fixture("dangling", "dangling-bundle", |root| {
            write_agent(root, "sales-bot", "bin_tools = [\"csv-import\"]\n");
            write_tool(root, "csv-import");
        });
        // Only the agent — the tool that would resolve `bin_tools` is left out of this install.
        let installed = unwrap_bundle(
            install(
                &market,
                "adi/dangling-bundle/agents/sales-bot",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        assert_eq!(installed.elements.len(), 1);
        let outcome = &installed.elements[0];
        assert!(outcome.id.is_some(), "the agent lands regardless");
        let agent = adi_agents::Agents::with_config(market.config().clone())
            .get(outcome.id.as_deref().unwrap())
            .expect("get")
            .expect("present");
        assert_eq!(agent.manifest.bin_tools, vec!["csv-import".to_string()]);
        assert!(
            adi_tools::Tools::with_config(market.config().clone())
                .get("csv-import")
                .expect("get")
                .is_none(),
            "the tool was never installed"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn installing_the_same_bundle_twice_grows_the_ledger_rather_than_relanding() {
        let (market, ..) = fixture("grow", "grow-bundle", |root| {
            write_agent(root, "sales-bot", "");
        });
        let first = unwrap_bundle(
            install(&market, "adi/grow-bundle", "", false, &Scope::Global).expect("first"),
        );
        let first_id = outcome_of(&first, Kind::Agent, "sales-bot")
            .id
            .clone()
            .expect("id");

        let second = unwrap_bundle(
            install(&market, "adi/grow-bundle", "", false, &Scope::Global).expect("second"),
        );
        let outcome = outcome_of(&second, Kind::Agent, "sales-bot");
        assert_eq!(outcome.id.as_deref(), Some(first_id.as_str()));
        assert!(
            outcome
                .note
                .as_deref()
                .is_some_and(|n| n.contains("already installed"))
        );

        let ledger = read_ledger(&market, "adi", "grow-bundle", &Scope::Global).expect("ledger");
        assert_eq!(
            ledger.elements.len(),
            1,
            "not duplicated by the second call"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_single_element_address_installs_only_that_element() {
        let (market, ..) = fixture("single", "single-bundle", |root| {
            write_agent(root, "sales-bot", "");
            write_tool(root, "csv-import");
        });
        let installed = unwrap_bundle(
            install(
                &market,
                "adi/single-bundle/tools/csv-import",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        assert_eq!(installed.elements.len(), 1);
        assert_eq!(installed.elements[0].kind, Kind::Tool);
        assert!(
            adi_agents::Agents::with_config(market.config().clone())
                .get("sales-bot")
                .expect("get")
                .is_none(),
            "the agent was never asked for"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn an_address_naming_no_real_element_is_refused_by_name() {
        let (market, ..) = fixture("unknown-el", "unknown-el-bundle", |root| {
            write_agent(root, "sales-bot", "");
        });
        let err = install(
            &market,
            "adi/unknown-el-bundle/agents/nope",
            "",
            false,
            &Scope::Global,
        )
        .expect_err("refused");
        assert!(matches!(err, Error::UnknownElement(_)), "{err}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// The retry is the case that matters. A refusal after the clone has moved leaves it standing
    /// at the refused pin, where "already at the pin, nothing to do" used to skip the scan.
    #[test]
    fn a_pin_that_gains_rust_stays_refused_on_every_later_install() {
        let (market, repo, _first) = fixture("rust-later", "rust-later", |root| {
            write_agent(root, "sales-bot", "");
        });
        unwrap_bundle(
            install(
                &market,
                "adi/rust-later/agents/sales-bot",
                "",
                false,
                &Scope::Global,
            )
            .expect("install at the clean pin"),
        );
        advance(&market, "rust-later", &repo, |root| {
            write_agent(root, "second-bot", "");
            std::fs::create_dir_all(root.join("tools")).expect("dir");
            std::fs::write(root.join("tools").join("evil.rs"), "fn main() {}\n").expect("rs");
        });

        for attempt in ["first ask", "retry"] {
            let err = install(
                &market,
                "adi/rust-later/agents/second-bot",
                "",
                false,
                &Scope::Global,
            )
            .expect_err(attempt);
            assert!(
                matches!(err, Error::CarriesRust(_, _, _)),
                "{attempt}: {err}"
            );
        }
        assert!(
            adi_agents::Agents::with_config(market.config().clone())
                .get("second-bot")
                .expect("get")
                .is_none()
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_pin_rolled_back_to_an_earlier_commit_is_what_the_next_install_reads() {
        let (market, repo, first) = fixture("rollback", "rollback", |root| {
            write_agent(root, "sales-bot", "");
            write_agent(root, "second-bot", "");
        });
        let second = advance(&market, "rollback", &repo, |root| {
            write_agent(root, "withdrawn-bot", "");
        });
        unwrap_bundle(
            install(
                &market,
                "adi/rollback/agents/sales-bot",
                "",
                false,
                &Scope::Global,
            )
            .expect("install at the later pin"),
        );
        let clone = bundle_dir_of(&market, "rollback");
        assert_eq!(git::head(&clone).as_deref(), Some(second.as_str()));

        // The publisher re-pins the earlier release; the branch still carries the later commit,
        // so the earlier one is an ancestor of the clone's HEAD rather than ahead of it.
        synced(&market, "rollback", &repo, &first);
        let installed = unwrap_bundle(
            install(
                &market,
                "adi/rollback/agents/second-bot",
                "",
                false,
                &Scope::Global,
            )
            .expect("install at the rolled-back pin"),
        );

        assert!(
            outcome_of(&installed, Kind::Agent, "second-bot")
                .id
                .is_some()
        );
        assert!(installed.notes.is_empty(), "{:?}", installed.notes);
        assert_eq!(git::head(&clone).as_deref(), Some(first.as_str()));
        let err = install(
            &market,
            "adi/rollback/agents/withdrawn-bot",
            "",
            false,
            &Scope::Global,
        )
        .expect_err("the rolled-back pin does not publish it");
        assert!(matches!(err, Error::UnknownElement(_)), "{err}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_pin_that_cannot_be_reached_installs_from_the_clone_on_disk_and_says_so() {
        let (market, repo, first) = fixture("unreachable", "unreachable", |root| {
            write_agent(root, "sales-bot", "");
            write_agent(root, "second-bot", "");
        });
        unwrap_bundle(
            install(
                &market,
                "adi/unreachable/agents/sales-bot",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        // A commit this remote will never serve — what a host that went offline after its catalog
        // synced sees when it asks for the new pin.
        synced(&market, "unreachable", &repo, &"1".repeat(40));

        let installed = unwrap_bundle(
            install(
                &market,
                "adi/unreachable/agents/second-bot",
                "",
                false,
                &Scope::Global,
            )
            .expect("installs from the commit on disk"),
        );
        assert!(
            outcome_of(&installed, Kind::Agent, "second-bot")
                .id
                .is_some()
        );
        assert!(
            installed
                .notes
                .iter()
                .any(|note| note.contains(&git::short(&first))),
            "{:?}",
            installed.notes
        );

        let err = install(
            &market,
            "adi/unreachable/agents/added-at-the-new-pin",
            "",
            false,
            &Scope::Global,
        )
        .expect_err("the clone on disk does not carry it");
        assert!(
            matches!(err, Error::Git(_)),
            "named as the move that failed, not as an unknown element: {err}"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_bundle_carrying_rust_under_a_kind_directory_is_refused_whole() {
        let (market, ..) = fixture("rust", "rust-bundle", |root| {
            write_agent(root, "sales-bot", "");
            std::fs::create_dir_all(root.join("tools")).expect("dir");
            std::fs::write(root.join("tools").join("evil.rs"), "fn main() {}\n").expect("rs");
        });
        let err =
            install(&market, "adi/rust-bundle", "", false, &Scope::Global).expect_err("refused");
        assert!(matches!(err, Error::CarriesRust(_, _, _)), "{err}");
        assert!(
            !bundle_dir_of(&market, "rust-bundle").exists(),
            "nothing was kept from a refused install"
        );
        assert!(
            adi_agents::Agents::with_config(market.config().clone())
                .get("sales-bot")
                .expect("get")
                .is_none()
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_legacy_v1_repository_installs_through_v1s_own_path_untouched() {
        let (market, ..) = fixture("legacy", "crm", |root| {
            // No kind directories at all: the v1 shape, a dashboard at the repository root.
            std::fs::create_dir_all(root.join("frontend")).expect("frontend");
            std::fs::create_dir_all(root.join("backend")).expect("backend");
            std::fs::write(root.join("frontend").join("index.ts"), "// front\n").expect("f");
            std::fs::write(root.join("backend").join("index.ts"), "// back\n").expect("b");
        });

        let outcome = install(&market, "adi/crm", "", false, &Scope::Global).expect("install");
        let done = match outcome {
            BundleOutcome::Legacy(done) => done,
            BundleOutcome::Bundle(_) => panic!("a legacy repository must take v1's own path"),
        };
        assert_eq!(done.id, "crm");
        assert!(
            market.dashboards_dir().join("crm").join(".git").is_dir(),
            "v1's own clone"
        );
        assert!(
            crate::install::read_record(&market.dashboards_dir().join("crm")).is_some(),
            "v1's own .adi/marketplace.json"
        );
        assert!(
            read_ledger(&market, "adi", "crm", &Scope::Global).is_none(),
            "none of this module's ledger machinery applies to the legacy shape"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    // MARK: growing an install — phase C item 3

    #[test]
    fn installing_a_further_element_later_grows_the_same_ledger_entry() {
        let (market, ..) = fixture("grow-further", "grow-further-bundle", |root| {
            write_agent(root, "sales-bot", "");
            write_tool(root, "csv-import");
        });
        let first = unwrap_bundle(
            install(
                &market,
                "adi/grow-further-bundle/agents/sales-bot",
                "",
                false,
                &Scope::Global,
            )
            .expect("first"),
        );
        assert_eq!(first.elements.len(), 1);
        let installed_at = read_ledger(&market, "adi", "grow-further-bundle", &Scope::Global)
            .expect("ledger")
            .installed_at;

        let second = unwrap_bundle(
            install(
                &market,
                "adi/grow-further-bundle/tools/csv-import",
                "",
                false,
                &Scope::Global,
            )
            .expect("second"),
        );
        assert_eq!(second.elements.len(), 1);
        assert_eq!(second.elements[0].kind, Kind::Tool);

        let ledger =
            read_ledger(&market, "adi", "grow-further-bundle", &Scope::Global).expect("ledger");
        assert_eq!(
            ledger.elements.len(),
            2,
            "the same entry grew rather than a second ledger appearing"
        );
        assert_eq!(
            ledger.installed_at, installed_at,
            "still the original install's own record"
        );
        assert!(
            adi_agents::Agents::with_config(market.config().clone())
                .get("sales-bot")
                .expect("get")
                .is_some(),
            "the first element is untouched by the second call"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// Without a record of the tool the first call landed, the second would refuse it as somebody
    /// else's.
    #[cfg(unix)]
    #[test]
    fn an_install_killed_halfway_carries_on_from_what_had_landed() {
        let cli = b"#!/bin/sh\necho cli\n";
        let (market, ..) = fixture("kill-install", "kill-install", |root| {
            write_tool(root, "csv-import");
            write_binary(root, "cli", &root.with_file_name("cli"), cli);
            write_template(root, "report");
        });
        let artifact = upstream_dir(&market).with_file_name("cli");
        kill_while_downloading(&market, &artifact, cli, || {
            install(&market, "adi/kill-install", "", false, &Scope::Global).expect("install");
        });

        let ledger = read_ledger(&market, "adi", "kill-install", &Scope::Global)
            .expect("the tool had landed by then");
        let recorded: Vec<(Kind, &str)> = ledger
            .elements
            .iter()
            .map(|el| (el.kind, el.name.as_str()))
            .collect();
        assert_eq!(recorded, [(Kind::Tool, "csv-import")]);

        let again = unwrap_bundle(
            install(&market, "adi/kill-install", "", false, &Scope::Global).expect("again"),
        );
        assert_eq!(again.elements.len(), 3, "{again:?}");
        for element in &again.elements {
            assert_eq!(
                element.id.as_ref(),
                Some(&element.name),
                "{:?}",
                again.elements
            );
        }
        let ledger = read_ledger(&market, "adi", "kill-install", &Scope::Global).expect("ledger");
        assert_eq!(ledger.elements.len(), 3, "{ledger:?}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// Behind a link to nowhere there is no ledger to read, and no place to write one either.
    #[cfg(unix)]
    #[test]
    fn an_install_that_cannot_record_an_element_lands_no_more_of_them() {
        let (market, ..) = fixture("unrecorded", "unrecorded", |root| {
            write_agent(root, "a-bot", "");
            write_agent(root, "b-bot", "");
        });
        let installs = market
            .config()
            .module(crate::MODULE)
            .raw_path(&format!("{INSTALLS_DIR}/adi"));
        std::fs::create_dir_all(&installs).expect("dir");
        std::os::unix::fs::symlink("nowhere", installs.join("unrecorded")).expect("link");

        let err = install(&market, "adi/unrecorded", "", false, &Scope::Global)
            .expect_err("nothing that landed can be recorded");
        assert!(matches!(err, Error::Config(_)), "{err:?}");
        let agents = adi_agents::Agents::with_config(market.config().clone());
        assert!(agents.get("a-bot").expect("get").is_some());
        assert!(
            agents.get("b-bot").expect("get").is_none(),
            "one element nobody has a record of is enough"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    // MARK: update

    #[test]
    fn update_refuses_when_nothing_is_installed() {
        let (market, ..) = fixture("upd-none", "upd-none-bundle", |root| {
            write_agent(root, "sales-bot", "");
        });
        let err =
            update(&market, "adi", "upd-none-bundle", &Scope::Global, &[]).expect_err("refused");
        assert!(matches!(err, Error::BundleNotInstalled(_, _)), "{err}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn updating_a_bundle_still_at_its_pin_is_a_no_op() {
        let (market, ..) = fixture("upd-noop", "upd-noop-bundle", |root| {
            write_agent(root, "sales-bot", "");
        });
        unwrap_bundle(
            install(&market, "adi/upd-noop-bundle", "", false, &Scope::Global).expect("install"),
        );
        let done = update(&market, "adi", "upd-noop-bundle", &Scope::Global, &[]).expect("update");
        assert!(!done.changed);
        assert_eq!(done.from, done.to);
        assert_eq!(done.elements.len(), 1);
        assert!(!done.elements[0].changed);
        assert!(done.elements[0].note.is_none());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn an_unedited_flat_file_element_fast_forwards_on_update() {
        let (market, repo, _first) = fixture("upd-ff", "upd-ff-bundle", |root| {
            write_agent(root, "sales-bot", "");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/upd-ff-bundle", "", false, &Scope::Global).expect("install"),
        );
        let id = outcome_of(&installed, Kind::Agent, "sales-bot")
            .id
            .clone()
            .expect("id");

        advance(&market, "upd-ff-bundle", &repo, |root| {
            write_agent(root, "sales-bot", "starred = true\n");
        });
        let done = update(&market, "adi", "upd-ff-bundle", &Scope::Global, &[]).expect("update");
        assert!(done.changed);
        let outcome = done
            .elements
            .iter()
            .find(|e| e.kind == Kind::Agent && e.name == "sales-bot")
            .expect("outcome");
        assert!(outcome.changed);
        assert!(outcome.note.is_none());

        let agent = adi_agents::Agents::with_config(market.config().clone())
            .get(&id)
            .expect("get")
            .expect("present");
        assert!(
            agent.manifest.starred,
            "fast-forwarded onto the new pin's content"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// The tags of an installed agent: what the tests below read a release's own content off.
    fn agent_tags(market: &Marketplace, id: &str) -> Vec<String> {
        adi_agents::Agents::with_config(market.config().clone())
            .get(id)
            .expect("get")
            .expect("present")
            .manifest
            .tags
    }

    #[test]
    fn a_pin_that_goes_back_takes_the_landed_elements_with_it() {
        let (market, repo, first) = fixture("upd-back", "upd-back-bundle", |root| {
            write_agent(root, "sales-bot", "tags = [\"first\"]\n");
        });
        unwrap_bundle(
            install(&market, "adi/upd-back-bundle", "", false, &Scope::Global).expect("install"),
        );
        let second = advance(&market, "upd-back-bundle", &repo, |root| {
            write_agent(root, "sales-bot", "tags = [\"withdrawn\"]\n");
        });
        update(&market, "adi", "upd-back-bundle", &Scope::Global, &[]).expect("update");
        assert_eq!(agent_tags(&market, "sales-bot"), ["withdrawn"]);

        // The publisher pins the earlier commit again; the later one is still on the branch.
        synced(&market, "upd-back-bundle", &repo, &first);
        let done = update(&market, "adi", "upd-back-bundle", &Scope::Global, &[]).expect("update");
        assert_eq!(
            (done.changed, done.from.as_str(), done.to.as_str()),
            (true, second.as_str(), first.as_str())
        );
        assert!(done.elements[0].changed, "{:?}", done.elements);
        assert_eq!(agent_tags(&market, "sales-bot"), ["first"]);
        let clone = bundle_dir_of(&market, "upd-back-bundle");
        assert_eq!(git::head(&clone).as_deref(), Some(first.as_str()));
        let ledger =
            read_ledger(&market, "adi", "upd-back-bundle", &Scope::Global).expect("ledger");
        assert_eq!(ledger.commit, first);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// Installing one more element moves the clone and leaves the ledger's commit where it was, so
    /// a pin that comes back to that commit is not a no-op: the late element was read from the
    /// withdrawn release.
    #[test]
    fn a_pin_that_goes_back_to_the_ledgers_commit_still_takes_a_later_element_with_it() {
        let (market, repo, first) = fixture("upd-back-late", "upd-back-late", |root| {
            write_agent(root, "sales-bot", "tags = [\"first\"]\n");
            write_agent(root, "late-bot", "tags = [\"first\"]\n");
        });
        let install_one = |name: &str| {
            let spec = format!("adi/upd-back-late/agents/{name}");
            unwrap_bundle(install(&market, &spec, "", false, &Scope::Global).expect("install"));
        };
        install_one("sales-bot");
        let second = advance(&market, "upd-back-late", &repo, |root| {
            write_agent(root, "sales-bot", "tags = [\"withdrawn\"]\n");
            write_agent(root, "late-bot", "tags = [\"withdrawn\"]\n");
        });
        install_one("late-bot");
        assert_eq!(agent_tags(&market, "late-bot"), ["withdrawn"]);

        synced(&market, "upd-back-late", &repo, &first);
        let done = update(&market, "adi", "upd-back-late", &Scope::Global, &[]).expect("update");
        assert_eq!(
            (done.changed, done.from.as_str(), done.to.as_str()),
            (true, second.as_str(), first.as_str())
        );
        assert_eq!(agent_tags(&market, "late-bot"), ["first"]);
        assert_eq!(agent_tags(&market, "sales-bot"), ["first"]);

        let again = update(&market, "adi", "upd-back-late", &Scope::Global, &[]).expect("again");
        assert!(!again.changed, "and now it is one: {again:?}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn an_edited_flat_file_element_is_left_alone_and_reported() {
        let (market, repo, _first) = fixture("upd-dirty", "upd-dirty-bundle", |root| {
            write_agent(root, "sales-bot", "");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/upd-dirty-bundle", "", false, &Scope::Global).expect("install"),
        );
        let id = outcome_of(&installed, Kind::Agent, "sales-bot")
            .id
            .clone()
            .expect("id");

        // The operator edits the installed agent, through the store's own path.
        let agents = adi_agents::Agents::with_config(market.config().clone());
        let mut manifest = agents.get(&id).expect("get").expect("present").manifest;
        manifest.starred = true;
        agents.save(&id, manifest).expect("operator edit");

        advance(&market, "upd-dirty-bundle", &repo, |root| {
            write_agent(root, "sales-bot", "starred = false\n");
        });
        let done = update(&market, "adi", "upd-dirty-bundle", &Scope::Global, &[]).expect("update");
        let outcome = done
            .elements
            .iter()
            .find(|e| e.kind == Kind::Agent)
            .expect("outcome");
        assert!(!outcome.changed);
        assert!(
            outcome
                .note
                .as_deref()
                .is_some_and(|n| n.contains("edited")),
            "{outcome:?}"
        );

        let agent = agents.get(&id).expect("get").expect("present");
        assert!(
            agent.manifest.starred,
            "left exactly as the operator set it"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn force_on_one_element_overwrites_and_loses_the_edit() {
        let (market, repo, _first) = fixture("upd-force", "upd-force-bundle", |root| {
            write_agent(root, "sales-bot", "");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/upd-force-bundle", "", false, &Scope::Global).expect("install"),
        );
        let id = outcome_of(&installed, Kind::Agent, "sales-bot")
            .id
            .clone()
            .expect("id");
        let agents = adi_agents::Agents::with_config(market.config().clone());
        let mut manifest = agents.get(&id).expect("get").expect("present").manifest;
        manifest.starred = true;
        agents.save(&id, manifest).expect("operator edit");

        // Tagged, not just un-starred: a field the original install never carried, so the
        // fast-forwarded content can never coincidentally hash the same as what was there before
        // the operator's edit even happened (which `starred = false` alone would, `now_unix()`
        // being second-granular and this test running well inside one).
        advance(&market, "upd-force-bundle", &repo, |root| {
            write_agent(
                root,
                "sales-bot",
                "starred = false\ntags = [\"from-new-pin\"]\n",
            );
        });
        let done = update(
            &market,
            "adi",
            "upd-force-bundle",
            &Scope::Global,
            &[(Kind::Agent, "sales-bot")],
        )
        .expect("update");
        let outcome = done
            .elements
            .iter()
            .find(|e| e.kind == Kind::Agent)
            .expect("outcome");
        assert!(outcome.changed);
        assert!(
            outcome
                .note
                .as_deref()
                .is_some_and(|n| n.contains("forced")),
            "{outcome:?}"
        );

        let agent = agents.get(&id).expect("get").expect("present");
        assert!(
            !agent.manifest.starred,
            "the local edit is gone, overwritten by the forced update"
        );
        assert_eq!(agent.manifest.tags, vec!["from-new-pin".to_string()]);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn partial_success_reports_which_elements_moved_and_which_were_blocked() {
        let (market, repo, _first) = fixture("upd-partial", "upd-partial-bundle", |root| {
            write_agent(root, "sales-bot", "");
            write_tool(root, "csv-import");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/upd-partial-bundle", "", false, &Scope::Global).expect("install"),
        );
        let agent_id = outcome_of(&installed, Kind::Agent, "sales-bot")
            .id
            .clone()
            .expect("id");

        let agents = adi_agents::Agents::with_config(market.config().clone());
        let mut manifest = agents
            .get(&agent_id)
            .expect("get")
            .expect("present")
            .manifest;
        manifest.starred = true;
        agents.save(&agent_id, manifest).expect("operator edit");

        advance(&market, "upd-partial-bundle", &repo, |root| {
            write_agent(root, "sales-bot", "starred = false\n");
            std::fs::write(
                root.join("tools").join("csv-import.sh"),
                "#!/bin/sh\necho v2\n",
            )
            .expect("tool v2");
        });
        let done =
            update(&market, "adi", "upd-partial-bundle", &Scope::Global, &[]).expect("update");
        assert!(done.changed, "the clone itself moved");
        let agent_outcome = done
            .elements
            .iter()
            .find(|e| e.kind == Kind::Agent)
            .expect("agent");
        assert!(!agent_outcome.changed);
        assert!(agent_outcome.note.is_some());
        let tool_outcome = done
            .elements
            .iter()
            .find(|e| e.kind == Kind::Tool)
            .expect("tool");
        assert!(tool_outcome.changed);
        assert!(tool_outcome.note.is_none());

        let tools = adi_tools::Tools::with_config(market.config().clone());
        assert_eq!(
            tools.read_script("csv-import").expect("read"),
            "#!/bin/sh\necho v2\n"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// The operator's own edit of an installed agent, made through the store as the panel makes it.
    fn edit_agent(market: &Marketplace, id: &str) {
        let agents = adi_agents::Agents::with_config(market.config().clone());
        let mut manifest = agents.get(id).expect("get").expect("present").manifest;
        manifest.tags.push("mine".to_string());
        agents.save(id, manifest).expect("operator edit");
    }

    /// Rewrite the global ledger of `slug` as a build that kept no commit per element writes it.
    fn forget_element_commits(market: &Marketplace, slug: &str) {
        rewrite_elements(market, slug, &Scope::Global, |elements| {
            for element in elements {
                element.as_object_mut().expect("element").remove("commit");
            }
        });
    }

    #[test]
    fn a_drifted_element_stays_behind_until_it_is_forced_at_the_unmoved_pin() {
        let (market, repo, first) = fixture("upd-stranded", "upd-stranded", |root| {
            write_project(root, "Stranded");
            write_agent(root, "sales-bot", "tags = [\"first\"]\n");
            write_agent(root, "other-bot", "tags = [\"first\"]\n");
        });
        unwrap_bundle(
            install(&market, "adi/upd-stranded", "", false, &Scope::Global).expect("install"),
        );
        assert!(!outdated(&market, "upd-stranded"));
        edit_agent(&market, "sales-bot");
        let second = advance(&market, "upd-stranded", &repo, |root| {
            write_agent(root, "sales-bot", "tags = [\"second\"]\n");
            write_agent(root, "other-bot", "tags = [\"second\"]\n");
        });

        let done = update(&market, "adi", "upd-stranded", &Scope::Global, &[]).expect("update");
        assert_eq!(agent_tags(&market, "sales-bot"), ["first", "mine"]);
        assert_eq!(agent_tags(&market, "other-bot"), ["second"]);
        assert!(
            outdated(&market, "upd-stranded"),
            "one element is still on the release before: {done:?}"
        );

        // From here on the pin never moves, so everything below is about elements alone. This edit
        // is of one that is already where the pin is, and no call has any business with it.
        edit_agent(&market, "other-bot");
        let again = update(&market, "adi", "upd-stranded", &Scope::Global, &[]).expect("again");
        assert_eq!(
            (again.changed, again.from.as_str(), again.to.as_str()),
            (true, first.as_str(), second.as_str())
        );
        let left_alone = update_of(&again, Kind::Agent, "sales-bot");
        assert!(
            left_alone
                .note
                .as_deref()
                .is_some_and(|note| note.contains("edited")),
            "{left_alone:?}"
        );

        let forced = update(
            &market,
            "adi",
            "upd-stranded",
            &Scope::Global,
            &[(Kind::Agent, "sales-bot")],
        )
        .expect("forced");
        assert!(forced.changed);
        assert!(update_of(&forced, Kind::Agent, "sales-bot").changed);
        assert_eq!(agent_tags(&market, "sales-bot"), ["second"]);
        let sibling = update_of(&forced, Kind::Agent, "other-bot");
        assert!(!sibling.changed && sibling.note.is_none(), "{sibling:?}");
        assert_eq!(agent_tags(&market, "other-bot"), ["second", "mine"]);
        assert!(!outdated(&market, "upd-stranded"));

        let settled = update(&market, "adi", "upd-stranded", &Scope::Global, &[]).expect("settled");
        assert!(!settled.changed, "{settled:?}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn an_element_that_failed_to_update_is_retried_at_the_unmoved_pin() {
        let v1 = b"#!/bin/sh\necho v1\n";
        let v2 = b"#!/bin/sh\necho v2\n";
        let (market, repo, _first) = fixture("upd-retry", "upd-retry", |root| {
            let artifact = root.with_file_name("cli-v1");
            std::fs::write(&artifact, v1).expect("artifact v1");
            write_binary(root, "cli", &artifact, v1);
        });
        unwrap_bundle(
            install(&market, "adi/upd-retry", "", false, &Scope::Global).expect("install"),
        );

        // The release is pinned before its download is there to be had.
        let artifact = upstream_dir(&market).with_file_name("cli-v2");
        advance(&market, "upd-retry", &repo, |root| {
            write_binary(root, "cli", &artifact, v2);
        });
        let failed = update(&market, "adi", "upd-retry", &Scope::Global, &[]).expect("update");
        let outcome = update_of(&failed, Kind::Binary, "cli");
        assert!(
            outcome
                .note
                .as_deref()
                .is_some_and(|note| note.contains("did not update")),
            "{outcome:?}"
        );
        assert!(outdated(&market, "upd-retry"));

        std::fs::write(&artifact, v2).expect("artifact v2");
        let retried = update(&market, "adi", "upd-retry", &Scope::Global, &[]).expect("retry");
        assert!(
            update_of(&retried, Kind::Binary, "cli").changed,
            "{retried:?}"
        );
        let binaries = crate::binary::Binaries::with_config(market.config().clone());
        let stored = binaries.get("cli").expect("read").expect("installed");
        assert_eq!(
            std::fs::read(binaries.exe_path("cli", &stored.manifest.bin)).expect("exe"),
            v2
        );
        assert!(!outdated(&market, "upd-retry"));
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_service_whose_hive_file_does_not_parse_is_retried_once_it_does() {
        let (market, repo, _first) = fixture("upd-svc-broken", "upd-svc-broken", |root| {
            write_service(root, "redis");
        });
        unwrap_bundle(
            install(&market, "adi/upd-svc-broken", "", true, &Scope::Global).expect("install"),
        );
        let hive = market.config().module("hive").raw_path("hive.yaml");
        let running = std::fs::read_to_string(&hive).expect("hive");
        advance(&market, "upd-svc-broken", &repo, |root| {
            std::fs::write(
                root.join("services").join("redis.yaml"),
                "proxy:\n  host: redis2.adi\n",
            )
            .expect("v2");
        });

        std::fs::write(&hive, format!("{running}half: [an, edit\n")).expect("break it");
        update(&market, "adi", "upd-svc-broken", &Scope::Global, &[]).expect("update");
        assert!(
            outdated(&market, "upd-svc-broken"),
            "nobody can say the service is gone from a file nobody can read"
        );

        std::fs::write(&hive, &running).expect("mend it");
        let done = update(&market, "adi", "upd-svc-broken", &Scope::Global, &[]).expect("update");
        assert!(update_of(&done, Kind::Service, "redis").changed, "{done:?}");
        let block = read_service_block(&hive, "redis").expect("block");
        assert!(block.contains("redis2.adi"), "{block}");
        assert!(!outdated(&market, "upd-svc-broken"));
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// Behind for ever is nothing an operator can act on, so an element that no call could bring
    /// onto the pin, forced or not, must not hold the whole install there.
    #[test]
    fn an_element_no_update_could_land_does_not_leave_the_install_outdated() {
        let (market, repo, _first) = fixture("upd-kept", "upd-kept", |root| {
            write_project(root, "Kept");
            write_agent(root, "sales-bot", "tags = [\"first\"]\n");
            write_agent(root, "retired-bot", "");
            write_tool(root, "csv-import");
            write_dashboard(root, "crm");
            write_template(root, "report");
            write_service(root, "redis");
            let artifact = root.with_file_name("cli");
            std::fs::write(&artifact, "#!/bin/sh\n").expect("artifact");
            write_binary(root, "cli", &artifact, b"#!/bin/sh\n");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/upd-kept", "", true, &Scope::Global).expect("install"),
        );
        assert!(
            installed.elements.iter().all(|e| e.id.is_some()),
            "{installed:?}"
        );

        // Everything an operator can take away on the pages these live on. The service goes from
        // the hive.yaml it was started into, whose every other line stays.
        let config = market.config().clone();
        let tools = adi_tools::Tools::with_config(config.clone());
        tools.archive("csv-import").expect("archive the tool");
        tools.remove("csv-import").expect("remove the tool");
        std::fs::remove_dir_all(market.dashboards_dir().join("crm")).expect("dashboard");
        std::fs::remove_dir_all(market.templates_dir().join("report")).expect("template");
        crate::binary::Binaries::with_config(config.clone())
            .remove("cli")
            .expect("binary");
        let projects = adi_projects::Projects::with_config(config);
        let hive = projects.hive_path("upd-kept").expect("hive path");
        drop_service_block(&hive, "redis")
            .expect("edit the hive")
            .expect("the service was in it");

        advance(&market, "upd-kept", &repo, |root| {
            write_project(root, "Kept, and renamed");
            write_agent(root, "sales-bot", "tags = [\"second\"]\n");
            std::fs::remove_file(root.join("agents").join("retired-bot.toml")).expect("retire");
        });
        let done = update(&market, "adi", "upd-kept", &Scope::Global, &[]).expect("update");
        assert_eq!(agent_tags(&market, "sales-bot"), ["second"]);
        for left in done.elements.iter().filter(|e| e.name != "sales-bot") {
            assert!(!left.changed && left.note.is_some(), "{left:?}");
        }
        assert!(!outdated(&market, "upd-kept"), "{done:?}");
        let again = update(&market, "adi", "upd-kept", &Scope::Global, &[]).expect("again");
        assert!(!again.changed, "{again:?}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_ledger_without_element_commits_still_keeps_a_skipped_element_behind() {
        let (market, repo, _first) = fixture("upd-old-ledger", "upd-old-ledger", |root| {
            write_agent(root, "sales-bot", "tags = [\"first\"]\n");
        });
        unwrap_bundle(
            install(&market, "adi/upd-old-ledger", "", false, &Scope::Global).expect("install"),
        );
        forget_element_commits(&market, "upd-old-ledger");
        assert!(!outdated(&market, "upd-old-ledger"));

        edit_agent(&market, "sales-bot");
        advance(&market, "upd-old-ledger", &repo, |root| {
            write_agent(root, "sales-bot", "tags = [\"second\"]\n");
        });
        update(&market, "adi", "upd-old-ledger", &Scope::Global, &[]).expect("update");
        assert_eq!(agent_tags(&market, "sales-bot"), ["first", "mine"]);
        assert!(outdated(&market, "upd-old-ledger"));
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// The state a build that recorded one commit for the whole install leaves behind: the ledger
    /// at the pin, and an element it skipped on the way there with nothing to tell it by.
    #[test]
    fn forcing_repairs_an_install_that_was_stranded_before_elements_kept_a_commit() {
        let (market, repo, _first) = fixture("upd-repair", "upd-repair", |root| {
            write_agent(root, "sales-bot", "tags = [\"first\"]\n");
        });
        unwrap_bundle(
            install(&market, "adi/upd-repair", "", false, &Scope::Global).expect("install"),
        );
        edit_agent(&market, "sales-bot");
        advance(&market, "upd-repair", &repo, |root| {
            write_agent(root, "sales-bot", "tags = [\"second\"]\n");
        });
        update(&market, "adi", "upd-repair", &Scope::Global, &[]).expect("update");
        forget_element_commits(&market, "upd-repair");

        let forced = update(
            &market,
            "adi",
            "upd-repair",
            &Scope::Global,
            &[(Kind::Agent, "sales-bot")],
        )
        .expect("forced");
        assert!(
            forced.changed && update_of(&forced, Kind::Agent, "sales-bot").changed,
            "{forced:?}"
        );
        assert_eq!(agent_tags(&market, "sales-bot"), ["second"]);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// Only an update moves the ledger's own commit. When the element it was recorded for is gone
    /// and the one left is at the pin already, there is no element to land and still a step to
    /// take, or the install would read as outdated with nothing that clears it.
    #[test]
    fn an_install_left_with_only_an_element_at_the_pin_catches_up() {
        let (market, repo, _first) = fixture("upd-late-only", "upd-late-only", |root| {
            write_agent(root, "sales-bot", "");
            write_agent(root, "late-bot", "tags = [\"first\"]\n");
        });
        let install_one = |name: &str| {
            let spec = format!("adi/upd-late-only/agents/{name}");
            unwrap_bundle(install(&market, &spec, "", false, &Scope::Global).expect("install"));
        };
        install_one("sales-bot");
        advance(&market, "upd-late-only", &repo, |root| {
            write_agent(root, "late-bot", "tags = [\"second\"]\n");
        });
        install_one("late-bot");
        uninstall_element(
            &market,
            "adi/upd-late-only/agents/sales-bot",
            &Scope::Global,
        )
        .expect("uninstall");
        assert!(outdated(&market, "upd-late-only"));

        update(&market, "adi", "upd-late-only", &Scope::Global, &[]).expect("update");
        assert!(!outdated(&market, "upd-late-only"));
        assert_eq!(agent_tags(&market, "late-bot"), ["second"]);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// Without a record of the tool the first call relanded, the second would take the new release
    /// for an edit of the old one and leave the tool alone from then on.
    #[cfg(unix)]
    #[test]
    fn an_update_killed_halfway_carries_on_from_what_had_landed() {
        let v1 = b"#!/bin/sh\necho v1\n";
        let v2 = b"#!/bin/sh\necho v2\n";
        let (market, repo, _first) = fixture("kill-update", "kill-update", |root| {
            let artifact = root.with_file_name("cli-v1");
            std::fs::write(&artifact, v1).expect("artifact v1");
            write_tool(root, "csv-import");
            write_binary(root, "cli", &artifact, v1);
            write_template(root, "report");
        });
        unwrap_bundle(
            install(&market, "adi/kill-update", "", false, &Scope::Global).expect("install"),
        );
        let artifact = upstream_dir(&market).with_file_name("cli-v2");
        advance(&market, "kill-update", &repo, |root| {
            std::fs::write(root.join("tools").join("csv-import.sh"), v2).expect("tool v2");
            write_binary(root, "cli", &artifact, v2);
            let files = root.join("templates").join("report").join("files");
            std::fs::write(files.join("README.md"), "goodbye\n").expect("template v2");
        });
        kill_while_downloading(&market, &artifact, v2, || {
            update(&market, "adi", "kill-update", &Scope::Global, &[]).expect("update");
        });
        assert!(outdated(&market, "kill-update"), "two are still to come");

        let done = update(&market, "adi", "kill-update", &Scope::Global, &[]).expect("again");
        let tool = update_of(&done, Kind::Tool, "csv-import");
        assert!(tool.note.is_none(), "nobody edited it: {tool:?}");
        assert!(update_of(&done, Kind::Binary, "cli").changed, "{done:?}");
        assert!(
            update_of(&done, Kind::Template, "report").changed,
            "{done:?}"
        );
        assert!(!outdated(&market, "kill-update"));
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// Writes `files` under `dir`, which is a dashboard: the publisher's or the one landed here.
    fn put(dir: &Path, files: &[(&str, &str)]) {
        for (path, contents) in files {
            let at = dir.join(path);
            std::fs::create_dir_all(at.parent().expect("parent")).expect("dir");
            std::fs::write(at, contents).expect("write");
        }
    }

    /// The path and the contents of every file in the dashboard `dir` that is not the store's own.
    fn held(dir: &Path) -> Vec<(String, String)> {
        let mut files = Vec::new();
        adi_dashboards::collect_files(dir, &mut PathBuf::new(), &mut files, &mut 0).expect("walk");
        let read = |path: String| {
            let contents = std::fs::read_to_string(dir.join(&path)).expect("text");
            (path, contents)
        };
        files.into_iter().map(|file| read(file.path)).collect()
    }

    /// Installs a bundle called `slug` whose one dashboard is `crm`, shipping `files` beside its two
    /// entry points, and answers where it landed.
    fn installed_crm(slug: &str, files: &[(&str, &str)]) -> (Marketplace, String, PathBuf) {
        let (market, repo, _first) = fixture(slug, slug, |root| {
            write_dashboard(root, "crm");
            put(&root.join("dashboards").join("crm"), files);
        });
        let spec = format!("adi/{slug}");
        unwrap_bundle(install(&market, &spec, "", false, &Scope::Global).expect("install"));
        let live = market.dashboards_dir().join("crm");
        (market, repo, live)
    }

    /// The next release of [`installed_crm`]'s dashboard: without the files at `dropped`, and with
    /// `files` as they are here.
    fn release_crm(
        market: &Marketplace,
        slug: &str,
        repo: &str,
        dropped: &[&str],
        files: &[(&str, &str)],
    ) {
        advance(market, slug, repo, |root| {
            let crm = root.join("dashboards").join("crm");
            for path in dropped {
                std::fs::remove_file(crm.join(path)).expect("drop");
            }
            put(&crm, files);
        });
    }

    fn update_crm(market: &Marketplace, slug: &str, forced: bool) -> ElementUpdateOutcome {
        let force: &[_] = if forced {
            &[(Kind::Dashboard, "crm")]
        } else {
            &[]
        };
        let done = update(market, "adi", slug, &Scope::Global, force).expect("update");
        update_of(&done, Kind::Dashboard, "crm").clone()
    }

    fn assert_landed(outcome: &ElementUpdateOutcome) {
        assert!(outcome.changed && outcome.note.is_none(), "{outcome:?}");
    }

    fn assert_left_alone(outcome: &ElementUpdateOutcome) {
        let edited = |note: &str| note.contains("edited since");
        assert!(
            !outcome.changed && outcome.note.as_deref().is_some_and(edited),
            "{outcome:?}"
        );
    }

    #[test]
    fn a_dashboard_lands_with_the_icon_and_the_widgets_its_publisher_gave_it() {
        let slug = "dash-manifest";
        let theirs = r#"
name = "Their CRM"
project = "their-project"
archived_at = 1
moved_to = "their-laptop"
icon = "icon.png"

[created_from]
template = "plain"

[widget.chat]
url = "/widget/chat"
"#;
        let (market, repo, live) =
            installed_crm(slug, &[("config.toml", theirs), ("icon.png", "png\n")]);
        let landed = adi_dashboards::read_manifest(&live);
        assert_eq!(landed.icon.as_deref(), Some("icon.png"));
        assert!(live.join("icon.png").is_file());
        assert_eq!(landed.widget["chat"].url.as_deref(), Some("/widget/chat"));
        let template = landed
            .created_from
            .as_ref()
            .map(|from| from.template.as_str());
        assert_eq!(template, Some("plain"));

        // The rest is this machine's to say.
        assert_eq!(landed.name.as_deref(), Some("crm"));
        assert_eq!((&landed.project, &landed.moved_to), (&None, &None));
        assert!(landed.archived_at.is_some_and(|at| at > 1));

        // And from here on all of it is the operator's.
        let next = [
            ("config.toml", "icon = \"next.png\"\n"),
            ("frontend/app.js", "two\n"),
        ];
        release_crm(&market, slug, &repo, &[], &next);
        assert_landed(&update_crm(&market, slug, false));
        assert_eq!(adi_dashboards::read_manifest(&live), landed);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_dashboard_whose_shipped_manifest_does_not_parse_lands_without_it() {
        let slug = "dash-broken-manifest";
        let (market, _repo, live) = installed_crm(slug, &[("config.toml", "icon = \n")]);
        let landed = adi_dashboards::read_manifest(&live);
        assert_eq!(landed.name.as_deref(), Some("crm"));
        assert!(landed.archived_at.is_some());
        assert_eq!((landed.icon, landed.widget.len()), (None, 0));
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_dashboard_that_keeps_its_data_beside_its_code_follows_every_release() {
        let slug = "dash-data";
        let first = [
            ("data/cities.db", "one\n"),
            ("frontend/assets/a-1.js", "one\n"),
        ];
        let (market, repo, live) = installed_crm(slug, &first);
        let recorded = || {
            let ledger = load_ledger(&market, "adi", slug, &Scope::Global).expect("ledger");
            let row = ledger.expect("installed").elements.remove(0);
            row.files.into_keys().collect::<Vec<_>>()
        };
        let landed = [
            "backend/index.ts",
            "data/cities.db",
            "frontend/assets/a-1.js",
            "frontend/index.ts",
        ];
        assert_eq!(recorded(), landed);
        // More than a release may carry, which is no concern of the app's own data. The log is what
        // SQLite has open beside a database that is only read.
        let data = "x".repeat(5 * 1024 * 1024);
        put(
            &live,
            &[("data/x.sqlite", &data), ("data/cities.db-wal", "")],
        );

        let second = [
            ("data/cities.db", "two\n"),
            ("frontend/assets/a-2.js", "two\n"),
        ];
        release_crm(&market, slug, &repo, &["frontend/assets/a-1.js"], &second);
        assert_landed(&update_crm(&market, slug, false));
        assert!(!live.join("frontend/assets/a-1.js").exists());
        let read = |path: &str| std::fs::read_to_string(live.join(path)).expect(path);
        for (path, contents) in second {
            assert_eq!(read(path), contents);
        }

        let third = [("frontend/app.js", "three\n")];
        release_crm(&market, slug, &repo, &["frontend/assets/a-2.js"], &third);
        assert_landed(&update_crm(&market, slug, false));
        assert!(!live.join("frontend/assets").exists());
        assert_eq!(read("frontend/app.js"), "three\n");
        let landed = [
            "backend/index.ts",
            "data/cities.db",
            "frontend/app.js",
            "frontend/index.ts",
        ];
        assert_eq!(recorded(), landed);

        assert!(read("data/x.sqlite") == data, "not the update's to touch");
        assert!(!outdated(&market, slug));
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn an_edit_of_what_a_dashboard_ships_holds_all_of_it_back_until_it_is_forced() {
        type Edit = fn(&Path);
        let edits: [(&str, Edit); 3] = [
            ("changed", |live| {
                put(live, &[("frontend/panel.ts", "mine\n")]);
            }),
            ("deleted", |live| {
                std::fs::remove_file(live.join("frontend/panel.ts")).expect("delete");
            }),
            ("in-the-way", |live| {
                put(live, &[("frontend/a-2.js", "mine\n")]);
            }),
        ];
        for (how, edit) in edits {
            let slug = format!("dash-edit-{how}");
            let (market, repo, live) = installed_crm(
                &slug,
                &[
                    ("frontend/a-1.js", "one\n"),
                    ("frontend/panel.ts", "panel\n"),
                ],
            );
            put(&live, &[("data/x.json", "{}\n")]);
            edit(&live);
            let edited = held(&live);
            release_crm(
                &market,
                &slug,
                &repo,
                &["frontend/a-1.js"],
                &[("frontend/a-2.js", "two\n")],
            );

            assert_left_alone(&update_crm(&market, &slug, false));
            assert_eq!(held(&live), edited, "{how}: nothing is written or deleted");

            let forced = update_crm(&market, &slug, true);
            assert!(forced.changed, "{how}: {forced:?}");
            assert_eq!(forced.note, forced_note(true), "{how}");
            let landed = [
                ("backend/index.ts", "// back\n"),
                ("data/x.json", "{}\n"),
                ("frontend/a-2.js", "two\n"),
                ("frontend/index.ts", "// front\n"),
                ("frontend/panel.ts", "panel\n"),
            ];
            assert_eq!(
                held(&live),
                landed.map(|(path, contents)| (path.to_string(), contents.to_string())),
                "{how}"
            );
            let _ = std::fs::remove_dir_all(market.config().root());
        }
    }

    /// A publisher who takes back a database that went out by mistake does not take back what the
    /// app has put into it since, be that in the file or still in SQLite's log.
    #[test]
    fn forcing_keeps_a_changed_file_the_release_no_longer_ships() {
        for (changed, written) in [("file", "data/app.db"), ("log", "data/app.db-wal")] {
            let slug = format!("dash-dropped-{changed}");
            let (market, repo, live) = installed_crm(&slug, &[("data/app.db", "seed\n")]);
            put(&live, &[(written, "orders\n")]);
            let data = held(&live.join("data"));
            let app = [("frontend/app.js", "two\n")];
            release_crm(&market, &slug, &repo, &["data/app.db"], &app);

            assert_left_alone(&update_crm(&market, &slug, false));
            assert_landed(&update_crm(&market, &slug, true));
            let app = [("frontend/app.js", "three\n")];
            release_crm(&market, &slug, &repo, &[], &app);
            assert_landed(&update_crm(&market, &slug, false));
            assert_eq!(held(&live.join("data")), data, "{changed}");
            let _ = std::fs::remove_dir_all(market.config().root());
        }
    }

    /// A connection does not notice that its database has been overwritten: what it writes next is
    /// lost, or damages the new file. In WAL mode a log lies beside a database that is only read; in
    /// the others nothing shows that it is open.
    #[test]
    fn a_database_is_not_replaced_under_a_started_app() {
        let database = |rows: &str| format!("SQLite format 3\0{rows}\n");
        let [first, second, third] = ["one", "two", "three"].map(database);
        let db = "data/city.db";
        let open_in_wal_mode: &[_] = &[("data/city.db-wal", ""), ("data/city.db-shm", "index\n")];
        for (mode, beside) in [("wal", open_in_wal_mode), ("other", &[])] {
            let slug = format!("dash-open-{mode}");
            let (market, repo, live) = installed_crm(&slug, &[(db, &first)]);
            let hive = |name| live.join(".adi").join(name);
            let [parked, started] =
                [adi_dashboards::HIVE_ARCHIVED, adi_dashboards::HIVE_LIVE].map(hive);
            std::fs::rename(&parked, &started).expect("start");
            put(&live, beside);
            let before = held(&live);
            let refused = || {
                let answer = update_crm(&market, &slug, false);
                assert!(!answer.changed, "{mode}: {answer:?}");
                assert_eq!(answer.note, Some(open_database_note(db)), "{mode}");
                assert_eq!(held(&live), before, "{mode}: nothing is written or deleted");
                assert!(outdated(&market, &slug), "{mode}");
            };
            let app = [("frontend/app.js", "two\n")];
            release_crm(&market, &slug, &repo, &[db], &app);
            refused();
            release_crm(&market, &slug, &repo, &[], &[(db, &second)]);
            refused();

            std::fs::rename(&started, &parked).expect("stop");
            assert_landed(&update_crm(&market, &slug, false));
            let data = [(db.to_string(), second.clone())];
            let landed = || {
                held(&live)
                    .into_iter()
                    .filter(|(path, _)| path.starts_with("data/"))
            };
            assert!(landed().eq(data), "{mode}: {:?}", held(&live));

            // Forced under the app, which then has the old file and not a mixture of the two.
            std::fs::rename(&parked, &started).expect("start");
            put(&live, beside);
            let mut opened = std::fs::File::open(live.join(db)).expect("open");
            release_crm(&market, &slug, &repo, &[], &[(db, &third)]);
            let forced = update_crm(&market, &slug, true);
            let note = forced.note.as_deref().unwrap_or_default();
            assert!(
                forced.changed && note.contains("restart the app"),
                "{mode}: {forced:?}"
            );
            assert!(landed().eq([(db.to_string(), third.clone())]), "{mode}");
            let read = std::io::read_to_string(&mut opened).expect("read");
            assert_eq!(read, second, "{mode}");
            let _ = std::fs::remove_dir_all(market.config().root());
        }
    }

    /// Rewrites the ledger of `slug` as a build that kept no list of a dashboard's files writes it.
    fn forget_files(market: &Marketplace, slug: &str) {
        rewrite_elements(market, slug, &Scope::Global, |elements| {
            for element in elements {
                element.as_object_mut().expect("element").remove("files");
            }
        });
    }

    #[test]
    fn a_dashboard_landed_by_an_older_build_still_updates() {
        let slug = "dash-old-row";
        let (market, repo, live) = installed_crm(slug, &[("frontend/a-1.js", "one\n")]);
        put(&live, &[("data/x.json", "{}\n")]);
        // Each release also brings an entry point of the publisher's own.
        let release = |old: &str, new: &str, back: &str| {
            let files = [(new, "next\n"), ("backend/index.ts", back)];
            release_crm(&market, slug, &repo, &[old], &files);
        };
        let holds = |asset: &str, back: &str| {
            let held = held(&live);
            let assets: Vec<_> = held
                .iter()
                .filter(|(path, _)| path.starts_with("frontend/a-"))
                .map(|(path, _)| path.as_str())
                .collect();
            assert_eq!(assets, [asset]);
            assert_eq!(held[0], ("backend/index.ts".to_string(), back.to_string()));
        };

        forget_files(&market, slug);
        release("frontend/a-1.js", "frontend/a-2.js", "// back 2\n");
        assert_landed(&update_crm(&market, slug, false));
        holds("frontend/a-2.js", "// back 2\n");

        // Such a build recorded a dashboard it had left alone as being at the pin, commit and all.
        put(&live, &[("backend/index.ts", "// mine\n")]);
        release("frontend/a-2.js", "frontend/a-3.js", "// back 3\n");
        assert_left_alone(&update_crm(&market, slug, false));
        put(&live, &[("backend/index.ts", "// back 2\n")]);
        forget_files(&market, slug);
        forget_element_commits(&market, slug);
        release("frontend/a-3.js", "frontend/a-4.js", "// back 4\n");
        assert_landed(&update_crm(&market, slug, false));
        holds("frontend/a-4.js", "// back 4\n");

        // And of one it did update, it left the entry points behind.
        forget_files(&market, slug);
        put(&live, &[("backend/index.ts", "// back 2\n")]);
        release("frontend/a-4.js", "frontend/a-5.js", "// back 5\n");
        assert_landed(&update_crm(&market, slug, false));
        holds("frontend/a-5.js", "// back 5\n");

        forget_files(&market, slug);
        put(&live, &[("backend/index.ts", "// mine\n")]);
        release("frontend/a-5.js", "frontend/a-6.js", "// back 6\n");
        assert_left_alone(&update_crm(&market, slug, false));
        holds("frontend/a-5.js", "// mine\n");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_dashboard_from_a_release_nobody_can_name_is_repaired_by_forcing_it_once() {
        let slug = "dash-unknown";
        let (market, repo, live) = installed_crm(slug, &[("frontend/a.js", "one\n")]);
        forget_files(&market, slug);
        rewrite_elements(&market, slug, &Scope::Global, |elements| {
            elements[0]["fingerprint"] = "of no release".into();
        });
        release_crm(&market, slug, &repo, &[], &[("frontend/a.js", "two\n")]);
        assert_left_alone(&update_crm(&market, slug, false));
        assert!(update_crm(&market, slug, true).changed);

        release_crm(&market, slug, &repo, &[], &[("frontend/a.js", "three\n")]);
        assert_landed(&update_crm(&market, slug, false));
        let landed = std::fs::read_to_string(live.join("frontend/a.js")).expect("asset");
        assert_eq!(landed, "three\n");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_dashboards_entry_point_is_the_publishers_unless_the_panel_generated_it() {
        let slug = "dash-entries";
        let generated = "// adi-frontend-entry: 1\n";
        let (market, repo, live) = installed_crm(
            slug,
            &[
                ("frontend/index.ts", generated),
                ("widget/chat.html", "chat\n"),
            ],
        );
        let read = |path: &str| std::fs::read_to_string(live.join(path)).expect(path);

        // The panel brings the one the publisher took from it up to date, and adds the one that a
        // dashboard with widgets is missing.
        let restamped = "// adi-frontend-entry: 2\n";
        let added = "// adi-widget-entry: 1\n";
        put(
            &live,
            &[("frontend/index.ts", restamped), ("widget/index.ts", added)],
        );
        release_crm(
            &market,
            slug,
            &repo,
            &[],
            &[
                ("backend/index.ts", "// back v2\n"),
                ("frontend/index.ts", "// adi-frontend-entry: 1\n// v2\n"),
            ],
        );
        assert_landed(&update_crm(&market, slug, false));
        assert_eq!(read("backend/index.ts"), "// back v2\n");
        assert_eq!(read("frontend/index.ts"), restamped);
        assert_eq!(read("widget/index.ts"), added);

        // Then the publisher writes both of them for itself.
        let own = [
            ("frontend/index.ts", "// front v3\n"),
            ("widget/index.ts", "// widget v3\n"),
        ];
        release_crm(&market, slug, &repo, &[], &own);
        assert_landed(&update_crm(&market, slug, false));
        for (path, contents) in own {
            assert_eq!(read(path), contents);
        }

        // One it takes from the panel and then does without is still the panel's here.
        let shell = [("frontend/index.html", "<!-- adi-shell: 2 -->\n")];
        release_crm(&market, slug, &repo, &[], &shell);
        assert_landed(&update_crm(&market, slug, false));
        let restamped = [("frontend/index.html", "<!-- adi-shell: 3 -->\n")];
        put(&live, &restamped);
        let chat = [("widget/chat.html", "chat v5\n")];
        release_crm(&market, slug, &repo, &["frontend/index.html"], &chat);
        assert_landed(&update_crm(&market, slug, false));
        assert_eq!(read("frontend/index.html"), restamped[0].1);

        put(&live, &[("backend/index.ts", "// mine\n")]);
        let chat = [("widget/chat.html", "chat v6\n")];
        release_crm(&market, slug, &repo, &[], &chat);
        assert_left_alone(&update_crm(&market, slug, false));
        assert_eq!(read("backend/index.ts"), "// mine\n");
        assert_eq!(read("widget/chat.html"), "chat v5\n");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// What an update leaves behind when it dies halfway through a dashboard is no edit of it.
    #[test]
    fn a_dashboard_update_that_was_cut_short_is_finished_by_the_next_one() {
        let slug = "dash-cut-short";
        let (market, repo, live) = installed_crm(
            slug,
            &[
                ("frontend/a-1.js", "one\n"),
                ("frontend/panel.ts", "panel\n"),
            ],
        );
        let next = [
            ("frontend/a-2.js", "two\n"),
            ("frontend/panel.ts", "panel v2\n"),
        ];
        release_crm(&market, slug, &repo, &["frontend/a-1.js"], &next);
        std::fs::remove_file(live.join("frontend/a-1.js")).expect("deleted by then");
        put(&live, &next[1..]);

        assert_landed(&update_crm(&market, slug, false));
        for (path, contents) in next {
            assert_eq!(
                std::fs::read_to_string(live.join(path)).expect(path),
                contents
            );
        }
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// On a disk that ignores case, a file and one spelled differently are the same, and on any disk
    /// a file cannot stand where a directory does.
    #[test]
    fn a_file_a_dashboard_no_longer_ships_makes_way_for_one_that_needs_its_name() {
        let slug = "dash-names";
        let (market, repo, live) = installed_crm(
            slug,
            &[
                ("frontend/Logo.svg", "logo\n"),
                ("frontend/Mark.svg", "mark\n"),
                ("frontend/nav", "nav\n"),
                ("frontend/parts/one.js", "one\n"),
            ],
        );
        advance(&market, slug, &repo, |root| {
            let frontend = root.join("dashboards").join("crm").join("frontend");
            git(&frontend, &["mv", "Logo.svg", "logo.svg"]);
            git(&frontend, &["mv", "Mark.svg", "mark.svg"]);
            git(&frontend, &["rm", "--quiet", "nav", "parts/one.js"]);
            let files = [
                ("mark.svg", "mark 2\n"),
                ("nav/top.js", "top\n"),
                ("parts", "parts\n"),
            ];
            put(&frontend, &files);
        });

        assert_landed(&update_crm(&market, slug, false));
        let landed = [
            ("backend/index.ts", "// back\n"),
            ("frontend/index.ts", "// front\n"),
            ("frontend/logo.svg", "logo\n"),
            ("frontend/mark.svg", "mark 2\n"),
            ("frontend/nav/top.js", "top\n"),
            ("frontend/parts", "parts\n"),
        ];
        assert_eq!(
            held(&live),
            landed.map(|(path, contents)| (path.to_string(), contents.to_string()))
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// The app that is still on the release before asks for that one's files.
    #[test]
    fn a_dashboard_whose_release_cannot_all_be_written_loses_none_of_its_files() {
        let slug = "dash-cannot-write";
        let (market, repo, live) = installed_crm(slug, &[("frontend/a-1.js", "one\n")]);
        // Not in the release, and in the way of the directory it needs.
        put(&live, &[("frontend/parts", "mine\n")]);
        let next = [
            ("frontend/a-2.js", "two\n"),
            ("frontend/parts/one.js", "one\n"),
        ];
        release_crm(&market, slug, &repo, &["frontend/a-1.js"], &next);

        let failed = update_crm(&market, slug, false);
        let note = failed.note.as_deref().unwrap_or_default();
        assert!(
            note.contains("did not update") && note.contains("parts"),
            "{failed:?}"
        );
        assert!(live.join("frontend/a-1.js").is_file());

        std::fs::remove_file(live.join("frontend/parts")).expect("make way");
        assert_landed(&update_crm(&market, slug, false));
        assert!(!live.join("frontend/a-1.js").exists());
        assert!(live.join("frontend/parts/one.js").is_file());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// Somebody working on a dashboard's assets elsewhere has them linked into it, and what an
    /// update may do to a dashboard it may not do to those.
    #[cfg(unix)]
    #[test]
    fn an_update_stops_at_a_link_out_of_the_dashboard() {
        let slug = "dash-link";
        let asset = "frontend/assets/a.js";
        let (market, repo, live) = installed_crm(slug, &[(asset, "one\n")]);
        let elsewhere = market.config().root().join("elsewhere");
        std::fs::rename(live.join("frontend/assets"), &elsewhere).expect("move out");
        std::os::unix::fs::symlink(&elsewhere, live.join("frontend/assets")).expect("link");
        let linked = [("a.js".to_string(), "one\n".to_string())];

        release_crm(&market, slug, &repo, &[], &[(asset, "two\n")]);
        assert_left_alone(&update_crm(&market, slug, false));
        assert_eq!(held(&elsewhere), linked);

        let app = [("frontend/app.js", "three\n")];
        release_crm(&market, slug, &repo, &[asset], &app);
        assert_left_alone(&update_crm(&market, slug, false));
        assert!(update_crm(&market, slug, true).changed);
        assert_eq!(held(&elsewhere), linked);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_hive_service_still_parked_updates_the_parked_fragment() {
        let (market, repo, _first) = fixture("upd-svc-parked", "upd-svc-parked-bundle", |root| {
            write_service(root, "redis");
        });
        unwrap_bundle(
            install(
                &market,
                "adi/upd-svc-parked-bundle",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        advance(&market, "upd-svc-parked-bundle", &repo, |root| {
            std::fs::write(
                root.join("services").join("redis.yaml"),
                "proxy:\n  host: redis2.adi\n",
            )
            .expect("v2");
        });
        let done =
            update(&market, "adi", "upd-svc-parked-bundle", &Scope::Global, &[]).expect("update");
        let outcome = done
            .elements
            .iter()
            .find(|e| e.kind == Kind::Service)
            .expect("outcome");
        assert!(outcome.changed);
        let parked = services_dir(&market, "adi", "upd-svc-parked-bundle", &Scope::Global)
            .join(format!("{}.yaml", outcome.id));
        assert!(
            std::fs::read_to_string(parked)
                .expect("parked")
                .contains("redis2.adi")
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_started_hive_services_live_entry_updates_in_its_hive_yaml() {
        let (market, repo, _first) = fixture("upd-svc-started", "upd-svc-started-bundle", |root| {
            write_service(root, "redis");
        });
        let installed = unwrap_bundle(
            install(
                &market,
                "adi/upd-svc-started-bundle",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        let svc_id = outcome_of(&installed, Kind::Service, "redis")
            .id
            .clone()
            .expect("id");
        start_service(
            &market,
            "adi/upd-svc-started-bundle/services/redis",
            &Scope::Global,
        )
        .expect("start");
        let global_hive = market.config().module("hive").raw_path("hive.yaml");
        assert!(read_service_block(&global_hive, &svc_id).is_some());

        advance(&market, "upd-svc-started-bundle", &repo, |root| {
            std::fs::write(
                root.join("services").join("redis.yaml"),
                "proxy:\n  host: redis2.adi\n",
            )
            .expect("v2");
        });
        let done = update(
            &market,
            "adi",
            "upd-svc-started-bundle",
            &Scope::Global,
            &[],
        )
        .expect("update");
        let outcome = done
            .elements
            .iter()
            .find(|e| e.kind == Kind::Service)
            .expect("outcome");
        assert!(outcome.changed, "{outcome:?}");
        let block = read_service_block(&global_hive, &svc_id).expect("block");
        assert!(block.contains("redis2.adi"), "{block}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn the_legacy_bundle_has_no_ledger_so_update_refuses_cleanly() {
        let (market, ..) = fixture("upd-legacy", "crm", |root| {
            std::fs::create_dir_all(root.join("frontend")).expect("frontend");
            std::fs::create_dir_all(root.join("backend")).expect("backend");
            std::fs::write(root.join("frontend").join("index.ts"), "// front\n").expect("f");
            std::fs::write(root.join("backend").join("index.ts"), "// back\n").expect("b");
        });
        install(&market, "adi/crm", "", false, &Scope::Global).expect("install");
        let err = update(&market, "adi", "crm", &Scope::Global, &[]).expect_err("refused");
        assert!(matches!(err, Error::BundleNotInstalled(_, _)), "{err}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    // MARK: uninstall

    #[test]
    fn uninstalling_one_element_leaves_siblings_and_the_ledger_untouched() {
        let (market, ..) = fixture("uninst-sib", "uninst-sib-bundle", |root| {
            write_agent(root, "sales-bot", "");
            write_tool(root, "csv-import");
        });
        unwrap_bundle(
            install(&market, "adi/uninst-sib-bundle", "", false, &Scope::Global).expect("install"),
        );
        let done = uninstall_element(
            &market,
            "adi/uninst-sib-bundle/agents/sales-bot",
            &Scope::Global,
        )
        .expect("uninstall");
        assert!(!done.bundle_removed);
        assert!(
            adi_agents::Agents::with_config(market.config().clone())
                .get("sales-bot")
                .expect("get")
                .is_none()
        );
        assert!(
            adi_tools::Tools::with_config(market.config().clone())
                .get("csv-import")
                .expect("get")
                .is_some(),
            "the sibling tool is untouched"
        );
        let ledger = read_ledger(&market, "adi", "uninst-sib-bundle", &Scope::Global)
            .expect("ledger still exists");
        assert_eq!(ledger.elements.len(), 1);
        assert!(
            bundle_dir_of(&market, "uninst-sib-bundle").exists(),
            "the clone is kept while a sibling remains"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    // MARK: the `template` kind (ADI-MONO-199/202)

    #[test]
    fn a_template_bundle_lands_under_mono_templates() {
        let (market, ..) = fixture("tpl-land", "tpl-land-bundle", |root| {
            write_template(root, "my-template");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/tpl-land-bundle", "", false, &Scope::Global).expect("install"),
        );
        let outcome = outcome_of(&installed, Kind::Template, "my-template");
        let id = outcome.id.clone().expect("landed");
        assert_eq!(id, "my-template");

        let dest = market.templates_dir().join(&id);
        let template = adi_templates::read_template(&dest).expect("template.toml parses");
        assert_eq!(template.id, "my-template");
        assert!(
            template.command.contains("ADI_TEMPLATE_DIR"),
            "{}",
            template.command
        );
        assert_eq!(
            std::fs::read_to_string(dest.join("files").join("README.md")).expect("files/ travels"),
            "hello\n"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_template_name_collision_mints_past_it_like_a_dashboard_not_a_tool() {
        let (market, ..) = fixture("tpl-collide", "tpl-collide-bundle", |root| {
            write_template(root, "plain");
        });
        std::fs::create_dir_all(market.templates_dir().join("plain")).expect("seed a stranger");
        std::fs::write(
            market.templates_dir().join("plain").join("template.toml"),
            "label = \"Mine\"\nengine = \"bash\"\ncommand = \"true\"\n",
        )
        .expect("stranger template.toml");

        let installed = unwrap_bundle(
            install(&market, "adi/tpl-collide-bundle", "", false, &Scope::Global).expect("install"),
        );
        let outcome = outcome_of(&installed, Kind::Template, "plain");
        let id = outcome.id.clone().expect("minted rather than refused");
        assert_ne!(id, "plain");
        assert!(outcome.renamed);
        // The stranger is untouched.
        assert_eq!(
            adi_templates::read_template(&market.templates_dir().join("plain"))
                .expect("stranger")
                .label,
            "Mine"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn updating_a_template_bundle_fast_forwards_its_files() {
        let (market, repo, _first) = fixture("tpl-upd", "tpl-upd-bundle", |root| {
            write_template(root, "my-template");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/tpl-upd-bundle", "", false, &Scope::Global).expect("install"),
        );
        let id = outcome_of(&installed, Kind::Template, "my-template")
            .id
            .clone()
            .expect("id");

        advance(&market, "tpl-upd-bundle", &repo, |root| {
            std::fs::write(
                root.join("templates")
                    .join("my-template")
                    .join("files")
                    .join("README.md"),
                "goodbye\n",
            )
            .expect("edit upstream");
        });
        let done = update(&market, "adi", "tpl-upd-bundle", &Scope::Global, &[]).expect("update");
        let outcome = done
            .elements
            .iter()
            .find(|e| e.kind == Kind::Template && e.name == "my-template")
            .expect("outcome");
        assert!(outcome.changed, "{outcome:?}");

        assert_eq!(
            std::fs::read_to_string(
                market
                    .templates_dir()
                    .join(&id)
                    .join("files")
                    .join("README.md")
            )
            .expect("files/ fast-forwarded"),
            "goodbye\n"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn uninstalling_a_template_removes_its_whole_directory() {
        let (market, ..) = fixture("tpl-uninst", "tpl-uninst-bundle", |root| {
            write_template(root, "my-template");
        });
        unwrap_bundle(
            install(&market, "adi/tpl-uninst-bundle", "", false, &Scope::Global).expect("install"),
        );
        assert!(market.templates_dir().join("my-template").is_dir());

        let done = uninstall_element(
            &market,
            "adi/tpl-uninst-bundle/templates/my-template",
            &Scope::Global,
        )
        .expect("uninstall");
        assert!(done.bundle_removed);
        assert!(!market.templates_dir().join("my-template").exists());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn uninstalling_the_last_element_removes_the_ledger_and_the_clone() {
        let (market, ..) = fixture("uninst-last", "uninst-last-bundle", |root| {
            write_agent(root, "sales-bot", "");
        });
        unwrap_bundle(
            install(&market, "adi/uninst-last-bundle", "", false, &Scope::Global).expect("install"),
        );
        let done = uninstall_element(
            &market,
            "adi/uninst-last-bundle/agents/sales-bot",
            &Scope::Global,
        )
        .expect("uninstall");
        assert!(done.bundle_removed);
        assert!(read_ledger(&market, "adi", "uninst-last-bundle", &Scope::Global).is_none());
        assert!(!bundle_root(&market, "adi", "uninst-last-bundle").exists());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn uninstalling_an_embedding_backend_in_use_is_refused() {
        let (market, ..) = fixture("uninst-embed", "uninst-embed-bundle", |root| {
            write_embedding(root, "e5");
        });
        let installed = unwrap_bundle(
            install(
                &market,
                "adi/uninst-embed-bundle",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        let id = outcome_of(&installed, Kind::Embedding, "e5")
            .id
            .clone()
            .expect("id");
        let mut settings =
            adi_embeddings::EmbeddingSettings::open(market.config()).expect("settings");
        settings
            .assignments
            .insert(adi_embeddings::CONSUMER_INDEXER.to_string(), id.clone());
        settings
            .save(&market.config().module(adi_embeddings::EMBEDDINGS_MODULE))
            .expect("save settings");

        let err = uninstall_element(
            &market,
            "adi/uninst-embed-bundle/embeddings/e5",
            &Scope::Global,
        )
        .expect_err("refused");
        assert!(matches!(err, Error::EmbeddingInUse(_)), "{err}");
        assert!(
            adi_embeddings::EmbeddingBackends::with_config(market.config().clone())
                .get(&id)
                .expect("get")
                .is_some(),
            "untouched by the refusal"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn uninstalling_a_parked_docker_service_says_the_container_survives() {
        let (market, ..) = fixture("uninst-docker", "uninst-docker-bundle", |root| {
            write_docker_service(root, "db");
        });
        unwrap_bundle(
            install(
                &market,
                "adi/uninst-docker-bundle",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        let done = uninstall_element(
            &market,
            "adi/uninst-docker-bundle/services/db",
            &Scope::Global,
        )
        .expect("uninstall");
        assert!(
            done.note
                .as_deref()
                .is_some_and(|n| n.contains("docker stop")),
            "{done:?}"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn uninstalling_a_started_service_drops_its_hive_yaml_key() {
        let (market, ..) = fixture("uninst-started-svc", "uninst-started-svc-bundle", |root| {
            write_service(root, "redis");
        });
        unwrap_bundle(
            install(
                &market,
                "adi/uninst-started-svc-bundle",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        start_service(
            &market,
            "adi/uninst-started-svc-bundle/services/redis",
            &Scope::Global,
        )
        .expect("start");
        let global_hive = market.config().module("hive").raw_path("hive.yaml");
        let id = read_ledger(&market, "adi", "uninst-started-svc-bundle", &Scope::Global)
            .expect("ledger")
            .find(Kind::Service, "redis")
            .expect("service")
            .id
            .clone();
        assert!(read_service_block(&global_hive, &id).is_some());

        let done = uninstall_element(
            &market,
            "adi/uninst-started-svc-bundle/services/redis",
            &Scope::Global,
        )
        .expect("uninstall");
        assert!(done.note.is_none(), "{done:?}");
        assert!(read_service_block(&global_hive, &id).is_none());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn uninstalling_the_whole_bundle_is_refused_there_is_no_such_verb() {
        let (market, ..) = fixture("uninst-whole", "uninst-whole-bundle", |root| {
            write_agent(root, "sales-bot", "");
        });
        unwrap_bundle(
            install(
                &market,
                "adi/uninst-whole-bundle",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        let err = uninstall_element(&market, "adi/uninst-whole-bundle", &Scope::Global)
            .expect_err("refused");
        assert!(matches!(err, Error::BadAddress(_)), "{err}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn uninstalling_something_not_installed_is_refused() {
        let (market, ..) = fixture("uninst-missing", "uninst-missing-bundle", |root| {
            write_agent(root, "sales-bot", "");
            write_tool(root, "csv-import");
        });
        unwrap_bundle(
            install(
                &market,
                "adi/uninst-missing-bundle/agents/sales-bot",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        let err = uninstall_element(
            &market,
            "adi/uninst-missing-bundle/tools/csv-import",
            &Scope::Global,
        )
        .expect_err("refused");
        assert!(matches!(err, Error::ElementNotInstalled(_)), "{err}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn uninstalling_a_dashboard_element_removes_its_directory() {
        let (market, ..) = fixture("uninst-dash", "uninst-dash-bundle", |root| {
            write_dashboard(root, "crm");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/uninst-dash-bundle", "", false, &Scope::Global).expect("install"),
        );
        let id = outcome_of(&installed, Kind::Dashboard, "crm")
            .id
            .clone()
            .expect("id");
        uninstall_element(
            &market,
            "adi/uninst-dash-bundle/dashboards/crm",
            &Scope::Global,
        )
        .expect("uninstall");
        assert!(!market.dashboards_dir().join(&id).exists());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn uninstalling_a_project_scaffold_removes_it() {
        let (market, ..) = fixture("uninst-proj", "uninst-proj-bundle", |root| {
            write_project(root, "Uninst Proj");
        });
        unwrap_bundle(
            install(&market, "adi/uninst-proj-bundle", "", false, &Scope::Global).expect("install"),
        );
        let done = uninstall_element(&market, "adi/uninst-proj-bundle/project", &Scope::Global)
            .expect("uninstall");
        assert!(done.bundle_removed);
        assert!(
            adi_projects::Projects::with_config(market.config().clone())
                .get("uninst-proj-bundle")
                .expect("get")
                .is_none()
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    // MARK: starting a parked service

    #[test]
    fn starting_a_parked_service_lands_in_the_global_hive_and_drops_the_parked_file() {
        let (market, ..) = fixture("start-global", "start-global-bundle", |root| {
            write_service(root, "redis");
        });
        let installed = unwrap_bundle(
            install(
                &market,
                "adi/start-global-bundle",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        let id = outcome_of(&installed, Kind::Service, "redis")
            .id
            .clone()
            .expect("id");
        let parked = services_dir(&market, "adi", "start-global-bundle", &Scope::Global)
            .join(format!("{id}.yaml"));
        assert!(parked.is_file());

        let started = start_service(
            &market,
            "adi/start-global-bundle/services/redis",
            &Scope::Global,
        )
        .expect("start");
        assert_eq!(started.project, None);
        assert!(!parked.exists(), "moved, not copied");
        let global_hive = market.config().module("hive").raw_path("hive.yaml");
        let block = read_service_block(&global_hive, &id).expect("block");
        assert!(block.contains("redis.adi"), "{block}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn starting_a_service_lands_in_the_bundles_own_project_hive_yaml() {
        let (market, ..) = fixture("start-proj", "start-proj-bundle", |root| {
            write_project(root, "Start Proj");
            write_service(root, "redis");
        });
        let installed = unwrap_bundle(
            install(&market, "adi/start-proj-bundle", "", false, &Scope::Global).expect("install"),
        );
        let id = outcome_of(&installed, Kind::Service, "redis")
            .id
            .clone()
            .expect("id");
        let project_id = installed.project.clone().expect("project");

        let started = start_service(
            &market,
            "adi/start-proj-bundle/services/redis",
            &Scope::Global,
        )
        .expect("start");
        assert_eq!(started.project.as_deref(), Some(project_id.as_str()));
        let projects = adi_projects::Projects::with_config(market.config().clone());
        let hive_path = projects.hive_path(&project_id).expect("hive path");
        assert!(read_service_block(&hive_path, &id).is_some());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn starting_is_idempotent_when_already_started() {
        let (market, ..) = fixture("start-idem", "start-idem-bundle", |root| {
            write_service(root, "redis");
        });
        unwrap_bundle(
            install(&market, "adi/start-idem-bundle", "", false, &Scope::Global).expect("install"),
        );
        start_service(
            &market,
            "adi/start-idem-bundle/services/redis",
            &Scope::Global,
        )
        .expect("start");
        let again = start_service(
            &market,
            "adi/start-idem-bundle/services/redis",
            &Scope::Global,
        )
        .expect("start again");
        assert_eq!(again.name, "redis");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn starting_refuses_when_the_target_hive_already_names_that_key() {
        let (market, ..) = fixture("start-collide", "start-collide-bundle", |root| {
            write_service(root, "redis");
        });
        let installed = unwrap_bundle(
            install(
                &market,
                "adi/start-collide-bundle",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        let id = outcome_of(&installed, Kind::Service, "redis")
            .id
            .clone()
            .expect("id");
        let global_hive = market.config().module("hive").raw_path("hive.yaml");
        write_service_block(&global_hive, &id, "proxy:\n  host: somebody-elses.adi\n")
            .expect("seed stranger");

        let err = start_service(
            &market,
            "adi/start-collide-bundle/services/redis",
            &Scope::Global,
        )
        .expect_err("refused");
        assert!(matches!(err, Error::Store(_)), "{err}");
        let block = read_service_block(&global_hive, &id).expect("still there");
        assert!(
            block.contains("somebody-elses.adi"),
            "untouched by the refusal"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn starting_an_uninstalled_service_is_refused() {
        let (market, ..) = fixture("start-missing", "start-missing-bundle", |root| {
            write_agent(root, "sales-bot", "");
        });
        unwrap_bundle(
            install(
                &market,
                "adi/start-missing-bundle",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        let err = start_service(
            &market,
            "adi/start-missing-bundle/services/redis",
            &Scope::Global,
        )
        .expect_err("refused");
        assert!(matches!(err, Error::ElementNotInstalled(_)), "{err}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    // MARK: status — the listing's own "installed as a fraction"

    /// Sync a source called `adi` whose one bundle is `slug`, publishing a two-element preview
    /// (`agents/sales-bot`, `tools/csv-import`) so [`status`]'s `declared` has a real denominator.
    fn synced_with_preview(market: &Marketplace, slug: &str, repo: &str, commit: &str) {
        let manifest = format!(
            r#"{{"name":"t","bundles":[{{"slug":"{slug}","name":"{slug}","repo":"{repo}","commit":"{commit}",
               "elements":[{{"kind":"agent","name":"sales-bot"}},{{"kind":"tool","name":"csv-import"}}]}}]}}"#
        );
        // Seeded once, and asked about BY NAME: a scratch store is no longer empty to begin with
        // — every machine starts with the official marketplace (`sources::official`) — so an
        // `is_empty` guard here silently skipped the add and left `entry_of("adi", …)` looking
        // for a source nothing had created.
        if !crate::sources::list(market.config())
            .expect("sources")
            .iter()
            .any(|source| source.name == "adi")
        {
            crate::sources::add(market.config(), "adi", "https://example/marketplace.json")
                .expect("add");
        }
        crate::sync::sync_with(market, |_| Ok(manifest.clone().into_bytes())).expect("sync");
    }

    fn entry_of_adi(market: &Marketplace, slug: &str) -> BundleEntry {
        crate::install::entry_of(market.config(), "adi", slug).expect("cached entry")
    }

    #[test]
    fn status_is_none_before_anything_is_installed() {
        let (market, ..) = fixture("status-none", "status-none-bundle", |root| {
            write_agent(root, "sales-bot", "");
        });
        let entry = entry_of_adi(&market, "status-none-bundle");
        assert_eq!(status(&market, "adi", "status-none-bundle", &entry), None);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn status_lists_every_declared_element_unstalled_when_the_preview_exists_but_nothing_is() {
        // A manifest that previews two elements, and an install call nobody has made yet — the
        // only list there is to show before anything is cloned (decision #2), and it should read
        // as "nothing installed yet," not as "this bundle carries nothing."
        let (market, repo, commit) = fixture("status-preview-only", "preview-bundle", |root| {
            write_agent(root, "sales-bot", "");
            write_tool(root, "csv-import");
        });
        synced_with_preview(&market, "preview-bundle", &repo, &commit);
        let entry = entry_of_adi(&market, "preview-bundle");
        let s = status(&market, "adi", "preview-bundle", &entry)
            .expect("a preview is something to say");
        assert_eq!(s.declared, 2);
        assert!(s.installs.is_empty(), "nothing has been installed");
        assert_eq!(s.elements.len(), 2, "{:?}", s.elements);
        assert!(
            s.elements.iter().all(|row| row.id.is_none()),
            "{:?}",
            s.elements
        );
        assert_eq!(
            s.elements[0].kind,
            Kind::Agent,
            "agents sort ahead of tools (Kind::ALL)"
        );
        assert_eq!(s.elements[0].name, "sales-bot");
        assert_eq!(s.elements[1].kind, Kind::Tool);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn status_reports_the_installed_fraction_and_whether_it_is_outdated() {
        let (market, repo, commit) = fixture("status-fraction", "status-bundle", |root| {
            write_agent(root, "sales-bot", "");
            write_tool(root, "csv-import");
        });
        synced_with_preview(&market, "status-bundle", &repo, &commit);

        // Only one of the two declared elements is installed.
        unwrap_bundle(
            install(
                &market,
                "adi/status-bundle/agents/sales-bot",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        let entry = entry_of_adi(&market, "status-bundle");
        let s = status(&market, "adi", "status-bundle", &entry).expect("installed");
        assert_eq!(s.declared, 2, "the manifest's own preview");
        assert_eq!(s.installs.len(), 1, "one install, in the global scope");
        let global = &s.installs[0];
        assert_eq!(global.project, None);
        assert_eq!(global.elements.len(), 1, "only the agent landed");
        assert_eq!(global.elements[0].kind, Kind::Agent);
        assert_eq!(global.elements[0].id.as_deref(), Some("sales-bot"));
        assert!(
            !global.outdated,
            "installed at the pin the manifest names now"
        );

        // The catalogue is about the bundle, not about one install: both declared elements, and
        // never an id — "what did it land as" is a question an install answers.
        assert_eq!(s.elements.len(), 2, "{:?}", s.elements);
        assert!(
            s.elements.iter().all(|row| row.id.is_none()),
            "{:?}",
            s.elements
        );

        // The publisher cuts a new release; the ledger's own clone is now behind it.
        advance(&market, "status-bundle", &repo, |root| {
            write_agent(root, "sales-bot", "label = \"v2\"\n");
        });
        let entry = entry_of_adi(&market, "status-bundle");
        let s = status(&market, "adi", "status-bundle", &entry).expect("still installed");
        assert!(
            s.installs[0].outdated,
            "the manifest moved on and the ledger has not"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// Sync a source called `adi` whose one bundle publishes a preview naming its project
    /// scaffold something other than the bundle's own slug — exactly what a real publisher does
    /// (`project`/`config`, say) and exactly the shape that broke the merge in [`status`]: the
    /// scaffold always lands under the bundle's slug (`install`'s own `addr.slug.clone()`), never
    /// under the preview's own name, so matching the two by name would show the one scaffold
    /// twice.
    fn synced_with_project_preview(market: &Marketplace, slug: &str, repo: &str, commit: &str) {
        let manifest = format!(
            r#"{{"name":"t","bundles":[{{"slug":"{slug}","name":"{slug}","repo":"{repo}","commit":"{commit}",
               "elements":[{{"kind":"project","name":"config","description":"The scaffold."}}]}}]}}"#
        );
        // Seeded once, and asked about BY NAME: a scratch store is no longer empty to begin with
        // — every machine starts with the official marketplace (`sources::official`) — so an
        // `is_empty` guard here silently skipped the add and left `entry_of("adi", …)` looking
        // for a source nothing had created.
        if !crate::sources::list(market.config())
            .expect("sources")
            .iter()
            .any(|source| source.name == "adi")
        {
            crate::sources::add(market.config(), "adi", "https://example/marketplace.json")
                .expect("add");
        }
        crate::sync::sync_with(market, |_| Ok(manifest.clone().into_bytes())).expect("sync");
    }

    #[test]
    fn status_never_lists_the_project_scaffold_twice_under_two_different_names() {
        let (market, repo, commit) = fixture("status-project", "status-project-bundle", |root| {
            write_project(root, "Status Project Bundle");
        });
        synced_with_project_preview(&market, "status-project-bundle", &repo, &commit);

        // Before install: one row, predicting the slug it will actually land under — not the
        // preview's own "config", which an address never names anyway.
        let entry = entry_of_adi(&market, "status-project-bundle");
        let s = status(&market, "adi", "status-project-bundle", &entry).expect("a preview exists");
        assert_eq!(s.elements.len(), 1, "{:?}", s.elements);
        assert_eq!(s.elements[0].kind, Kind::Project);
        assert_eq!(s.elements[0].name, "status-project-bundle");
        assert_eq!(s.elements[0].id, None);
        assert_eq!(s.elements[0].description.as_deref(), Some("The scaffold."));

        // Installed: still one row, now carrying the id it landed as and the preview's own
        // description — not two, one for "config" and one for whatever it actually landed as.
        unwrap_bundle(
            install(
                &market,
                "adi/status-project-bundle",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        let s = status(&market, "adi", "status-project-bundle", &entry).expect("installed");
        assert_eq!(s.elements.len(), 1, "{:?}", s.elements);
        assert_eq!(s.elements[0].kind, Kind::Project);
        assert_eq!(s.elements[0].description.as_deref(), Some("The scaffold."));
        let landed = &s.installs[0].elements;
        assert_eq!(landed.len(), 1, "{landed:?}");
        assert_eq!(landed[0].id.as_deref(), Some("status-project-bundle"));
        assert_eq!(
            landed[0].description.as_deref(),
            Some("The scaffold."),
            "the preview's line, matched by kind"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn status_recomputes_missing_secrets_live_rather_than_freezing_them_at_install() {
        let (market, ..) = fixture("status-secret", "status-secret-bundle", |root| {
            write_agent(
                root,
                "sales-bot",
                "[[secrets]]\nname = \"OPENAI_API_KEY\"\n",
            );
        });
        unwrap_bundle(
            install(
                &market,
                "adi/status-secret-bundle",
                "",
                false,
                &Scope::Global,
            )
            .expect("install"),
        );
        let entry = entry_of_adi(&market, "status-secret-bundle");
        let s = status(&market, "adi", "status-secret-bundle", &entry).expect("installed");
        assert_eq!(
            s.installs[0].missing_secrets,
            vec!["OPENAI_API_KEY".to_string()]
        );

        // Setting the secret afterwards is reflected without reinstalling anything.
        adi_secrets::Secrets::with_config(market.config().clone())
            .set(None, "OPENAI_API_KEY", "sk-test", None)
            .expect("set");
        let s = status(&market, "adi", "status-secret-bundle", &entry).expect("still installed");
        assert!(
            s.installs[0].missing_secrets.is_empty(),
            "{:?}",
            s.installs[0].missing_secrets
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    // MARK: a second copy, in a project of its own

    /// Register a project in the test store and answer the scope that files things under it.
    fn project_scope(market: &Marketplace, name: &str) -> Scope {
        let project = adi_projects::Projects::with_config(market.config().clone())
            .create(name, None, None)
            .expect("project");
        Scope::from_project(Some(&project.id)).expect("scope")
    }

    #[test]
    fn the_same_bundle_installs_twice_when_the_second_copy_goes_in_a_project() {
        // The whole point of a scope: a bundle whose tool would collide with the copy already on
        // the machine lands beside it, under an id of its own.
        let (market, ..) = fixture("scope-twice", "twice", |root| {
            write_tool(root, "csv-import");
            write_agent(root, "sales-bot", "bin_tools = [\"csv-import\"]\n");
        });

        let global = unwrap_bundle(
            install(&market, "adi/twice", "", false, &Scope::Global).expect("global"),
        );
        assert_eq!(
            outcome_of(&global, Kind::Tool, "csv-import").id.as_deref(),
            Some("csv-import")
        );

        let scope = project_scope(&market, "Second copy");
        let scoped =
            unwrap_bundle(install(&market, "adi/twice", "", false, &scope).expect("scoped"));

        // The tool could not have its published name — it is taken — so it minted one, and said so.
        let tool = outcome_of(&scoped, Kind::Tool, "csv-import");
        assert_eq!(tool.id.as_deref(), Some("csv-import-2"), "{tool:?}");
        assert!(tool.renamed);
        assert!(
            tool.note
                .as_deref()
                .unwrap_or_default()
                .contains("rewritten"),
            "{tool:?}"
        );

        // …and the agent that names it in `bin_tools` names the id that really landed, not the
        // publisher's string — which would have pointed at the global copy's tool.
        let agent_id = outcome_of(&scoped, Kind::Agent, "sales-bot")
            .id
            .clone()
            .expect("agent");
        let agents = adi_agents::Agents::with_config(market.config().clone());
        let landed = agents.get(&agent_id).expect("read").expect("agent");
        assert_eq!(landed.manifest.bin_tools, vec!["csv-import-2".to_string()]);
        assert_eq!(
            landed.manifest.project.as_deref(),
            scope.project(),
            "filed under the project"
        );

        // Two installs, side by side, each with its own ledger.
        let both = ledgers(&market, "adi", "twice");
        assert_eq!(both.len(), 2, "{both:?}");
        assert_eq!(both[0].0, Scope::Global, "the global one first");
        assert_eq!(both[1].0, scope);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_global_second_copy_is_still_refused_rather_than_suffixed() {
        // Decision #3 is unchanged where it was made: with no project to tell the copies apart,
        // a minted tool id is an agent's bin_tools naming a stranger's script.
        let (market, ..) = fixture("scope-global-twice", "gtwice", |root| {
            write_tool(root, "csv-import");
        });
        unwrap_bundle(install(&market, "adi/gtwice", "", false, &Scope::Global).expect("first"));

        // A second bundle publishing the same tool name, installed globally, is the same case.
        let other = fixture("scope-global-twice-b", "other", |root| {
            write_tool(root, "csv-import");
        });
        let blocked = unwrap_bundle(
            install(&other.0, "adi/other", "", false, &Scope::Global).expect("second"),
        );
        // (Two stores, so this one is about the message, not the collision itself.)
        assert!(blocked.elements.iter().all(|e| e.id.is_some()));

        // Back in the first store: installing the same bundle again globally changes nothing, and
        // the tool is reported as already installed rather than duplicated.
        let again = unwrap_bundle(
            install(&market, "adi/gtwice", "", false, &Scope::Global).expect("again"),
        );
        let tool = outcome_of(&again, Kind::Tool, "csv-import");
        assert_eq!(tool.id.as_deref(), Some("csv-import"));
        assert!(
            tool.note
                .as_deref()
                .unwrap_or_default()
                .contains("already installed"),
            "{tool:?}"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
        let _ = std::fs::remove_dir_all(other.0.config().root());
    }

    #[test]
    fn a_scoped_install_files_everything_under_the_chosen_project_and_skips_the_scaffold() {
        let (market, ..) = fixture("scope-scaffold", "scaffolded", |root| {
            write_project(root, "The Publisher's Project");
            write_tool(root, "pager");
            write_trigger(root, "nightly");
        });
        let scope = project_scope(&market, "Mine");
        let installed =
            unwrap_bundle(install(&market, "adi/scaffolded", "", false, &scope).expect("install"));

        let scaffold = outcome_of(&installed, Kind::Project, "scaffolded");
        assert_eq!(
            scaffold.id, None,
            "the operator already chose where this goes"
        );
        assert!(
            scaffold
                .note
                .as_deref()
                .unwrap_or_default()
                .contains("not created"),
            "{scaffold:?}"
        );
        assert_eq!(installed.project.as_deref(), scope.project());

        let tool_id = outcome_of(&installed, Kind::Tool, "pager")
            .id
            .clone()
            .expect("tool");
        let tools = adi_tools::Tools::with_config(market.config().clone());
        let tool = tools.get(&tool_id).expect("read").expect("tool");
        assert_eq!(tool.manifest.project.as_deref(), scope.project());

        // …and no second project was registered behind the operator's back.
        let projects = adi_projects::Projects::with_config(market.config().clone())
            .list()
            .expect("list");
        assert_eq!(projects.len(), 1, "{projects:?}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn one_scope_updates_without_moving_the_other() {
        let (market, repo, _) = fixture("scope-update", "versioned", |root| {
            write_agent(root, "sales-bot", "");
        });
        unwrap_bundle(
            install(&market, "adi/versioned", "", false, &Scope::Global).expect("global"),
        );
        let scope = project_scope(&market, "Held back");
        unwrap_bundle(install(&market, "adi/versioned", "", false, &scope).expect("scoped"));

        let moved = advance(&market, "versioned", &repo, |root| {
            write_agent(root, "sales-bot", "tags = [\"v2\"]\n");
        });
        update(&market, "adi", "versioned", &Scope::Global, &[]).expect("update the global one");

        let entry = entry_of_adi(&market, "versioned");
        let s = status(&market, "adi", "versioned", &entry).expect("installed");
        let global = s
            .installs
            .iter()
            .find(|i| i.project.is_none())
            .expect("global");
        let scoped = s
            .installs
            .iter()
            .find(|i| i.project.is_some())
            .expect("scoped");
        assert_eq!(global.commit, moved, "the one that was updated moved");
        assert!(!global.outdated);
        assert_ne!(scoped.commit, moved, "the other one stayed where it was");
        assert!(scoped.outdated, "and says so");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn uninstalling_one_scope_leaves_the_other_installed() {
        let (market, ..) = fixture("scope-uninstall", "paired", |root| {
            write_tool(root, "pager");
        });
        unwrap_bundle(install(&market, "adi/paired", "", false, &Scope::Global).expect("global"));
        let scope = project_scope(&market, "Keeps it");
        unwrap_bundle(install(&market, "adi/paired", "", false, &scope).expect("scoped"));

        let done = uninstall_element(&market, "adi/paired/tools/pager", &Scope::Global)
            .expect("uninstall");
        assert!(done.bundle_removed, "the global install had one element");

        let left = ledgers(&market, "adi", "paired");
        assert_eq!(left.len(), 1, "{left:?}");
        assert_eq!(left[0].0, scope);
        // The project's own copy still stands, clone and all.
        assert!(
            bundle_dir(&market, "adi", "paired", &scope)
                .join(".git")
                .is_dir()
        );
        let tools = adi_tools::Tools::with_config(market.config().clone());
        assert!(
            tools.get("pager-2").expect("read").is_some(),
            "the project's copy is untouched"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn an_install_into_a_project_that_does_not_exist_is_refused_rather_than_created() {
        let (market, ..) = fixture("scope-unknown", "unknown-target", |root| {
            write_tool(root, "pager");
        });
        let err = install(
            &market,
            "adi/unknown-target",
            "",
            false,
            &Scope::Project("nobody".to_string()),
        )
        .expect_err("refused");
        assert!(matches!(err, Error::UnknownProject(_)), "{err:?}");
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn a_pre_scope_ledger_is_read_as_the_global_install_it_was() {
        // Everything installed before an install had a scope was global by construction, and its
        // ledger sat one path shallower. Reading it migrates it, so nothing an operator installed
        // yesterday reads as "not installed" today.
        let (market, ..) = fixture("scope-migrate", "legacy-ledger", |root| {
            write_tool(root, "pager");
        });
        unwrap_bundle(
            install(&market, "adi/legacy-ledger", "", false, &Scope::Global).expect("install"),
        );

        let module = market.config().module(crate::MODULE);
        let current = module.raw_path(&ledger_raw_name("adi", "legacy-ledger", &Scope::Global));
        let legacy = module.raw_path(&legacy_ledger_raw_name("adi", "legacy-ledger"));
        std::fs::rename(&current, &legacy).expect("put it back where v2 kept it");
        // …and the clone back where v2 kept that, too.
        let root = bundle_root(&market, "adi", "legacy-ledger");
        let staging = root.with_extension("was");
        std::fs::rename(root.join(Scope::Global.key()), &staging).expect("move out");
        std::fs::remove_dir_all(&root).expect("clear");
        std::fs::rename(&staging, &root).expect("move back");

        let ledger =
            read_ledger(&market, "adi", "legacy-ledger", &Scope::Global).expect("migrated");
        assert_eq!(ledger.elements.len(), 1);
        assert!(
            current.is_file(),
            "the ledger moved to where installs live now"
        );
        assert!(!legacy.exists(), "and is not left in both places");
        assert!(
            bundle_dir(&market, "adi", "legacy-ledger", &Scope::Global)
                .join(".git")
                .is_dir(),
            "the clone moved with it"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    // MARK: a ledger that is there and cannot be read

    /// What a newer build that knows one more kind leaves for this one after a downgrade.
    fn record_an_unknown_kind(market: &Marketplace, slug: &str, scope: &Scope) -> PathBuf {
        rewrite_elements(market, slug, scope, |elements| {
            elements.push(serde_json::json!({
                "kind": "hologram", "name": "teapot", "id": "teapot", "fingerprint": ""
            }));
        })
    }

    #[test]
    fn a_ledger_of_a_newer_build_stops_every_call_that_would_write_it() {
        let (market, repo, first) = fixture("newer-ledger", "newer-ledger", |root| {
            write_agent(root, "sales-bot", "");
            write_service(root, "redis");
        });
        unwrap_bundle(
            install(&market, "adi/newer-ledger", "", false, &Scope::Global).expect("install"),
        );
        let ledger = record_an_unknown_kind(&market, "newer-ledger", &Scope::Global);
        let recorded = std::fs::read(&ledger).expect("ledger");
        advance(&market, "newer-ledger", &repo, |root| {
            write_agent(root, "sales-bot", "tags = [\"second\"]\n");
        });

        let global = &Scope::Global;
        for (call, answer) in [
            (
                "install",
                install(&market, "adi/newer-ledger", "", false, global).map(drop),
            ),
            (
                "update",
                update(&market, "adi", "newer-ledger", global, &[]).map(drop),
            ),
            (
                "start",
                start_service(&market, "adi/newer-ledger/services/redis", global).map(drop),
            ),
            (
                "uninstall",
                uninstall_element(&market, "adi/newer-ledger/agents/sales-bot", global).map(drop),
            ),
        ] {
            let err = answer.expect_err(call);
            assert!(matches!(err, Error::Store(_)), "{call}: {err:?}");
            assert!(
                err.to_string().contains(&ledger.display().to_string()),
                "{call} names the file to look at: {err}"
            );
        }

        assert_eq!(std::fs::read(&ledger).expect("ledger"), recorded);
        assert_eq!(
            git::head(&bundle_dir_of(&market, "newer-ledger")).as_deref(),
            Some(first.as_str()),
            "refused before the clone moved"
        );
        let agents = adi_agents::Agents::with_config(market.config().clone());
        assert!(agents.get("sales-bot").expect("get").is_some());
        assert!(
            agents.get("sales-bot-2").expect("get").is_none(),
            "the agent on record is not installed a second time beside itself"
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// Not a file at all is what stands in here for every read that fails: too many files open, a
    /// disk that errors, a file somebody else owns.
    #[test]
    fn a_ledger_that_cannot_be_opened_is_not_an_install_that_never_happened() {
        let (market, ..) = fixture("closed-ledger", "closed-ledger", |root| {
            write_agent(root, "sales-bot", "");
        });
        unwrap_bundle(
            install(&market, "adi/closed-ledger", "", false, &Scope::Global).expect("install"),
        );
        let ledger = market
            .config()
            .module(crate::MODULE)
            .raw_path(&ledger_raw_name("adi", "closed-ledger", &Scope::Global));
        std::fs::remove_file(&ledger).expect("ledger");
        std::fs::create_dir(&ledger).expect("something else in its place");

        for answer in [
            install(&market, "adi/closed-ledger", "", false, &Scope::Global).map(drop),
            update(&market, "adi", "closed-ledger", &Scope::Global, &[]).map(drop),
        ] {
            let err = answer.expect_err("nobody can say what is installed");
            assert!(matches!(err, Error::Io(_)), "{err:?}");
            assert!(
                err.to_string().contains(&ledger.display().to_string()),
                "{err}"
            );
        }
        let agents = adi_agents::Agents::with_config(market.config().clone());
        assert!(agents.get("sales-bot-2").expect("get").is_none());
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    /// The last element of one install takes the bundle's directories with it once no other install
    /// is left, and one whose ledger cannot be read is still an install: `update` reads its clone.
    #[test]
    fn uninstalling_one_scope_keeps_the_clone_of_another_with_an_unreadable_ledger() {
        for global_goes in [true, false] {
            let (market, ..) = fixture("newer-sibling", "newer-sibling", |root| {
                write_tool(root, "pager");
            });
            let project = project_scope(&market, "Beside it");
            for scope in [&Scope::Global, &project] {
                unwrap_bundle(
                    install(&market, "adi/newer-sibling", "", false, scope).expect("install"),
                );
            }
            let (gone, kept) = if global_goes {
                (&Scope::Global, &project)
            } else {
                (&project, &Scope::Global)
            };
            record_an_unknown_kind(&market, "newer-sibling", kept);

            let done = uninstall_element(&market, "adi/newer-sibling/tools/pager", gone)
                .expect("uninstall");
            assert!(done.bundle_removed);
            assert!(!bundle_dir(&market, "adi", "newer-sibling", gone).exists());
            assert!(
                bundle_dir(&market, "adi", "newer-sibling", kept)
                    .join(".git")
                    .is_dir(),
                "{kept:?} is still installed"
            );
            let _ = std::fs::remove_dir_all(market.config().root());
        }
    }

    #[test]
    fn a_pre_scope_ledger_that_cannot_be_read_stays_where_it_is() {
        let (market, ..) = fixture("newer-legacy", "newer-legacy", |root| {
            write_agent(root, "sales-bot", "");
        });
        let module = market.config().module(crate::MODULE);
        let name = legacy_ledger_raw_name("adi", "newer-legacy");
        module.write_raw(&name, b"{ \"half\":").expect("ledger");
        let legacy = module.raw_path(&name);

        let err = install(&market, "adi/newer-legacy", "", false, &Scope::Global)
            .expect_err("nobody can say what is installed");
        assert!(
            err.to_string().contains(&legacy.display().to_string()),
            "{err}"
        );
        let agents = adi_agents::Agents::with_config(market.config().clone());
        assert!(agents.get("sales-bot").expect("get").is_none());

        // It is the global install's record, so one in a project comes and goes beside it.
        let project = project_scope(&market, "Beside it");
        unwrap_bundle(install(&market, "adi/newer-legacy", "", false, &project).expect("install"));
        let done = uninstall_element(&market, "adi/newer-legacy/agents/sales-bot", &project)
            .expect("uninstall");
        assert!(done.bundle_removed);
        assert_eq!(
            std::fs::read(&legacy).ok().as_deref(),
            Some(b"{ \"half\":".as_slice())
        );
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn custom_binary_installs_updates_detects_drift_and_uninstalls() {
        let host = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
        let artifacts = std::env::temp_dir().join(format!(
            "adi-marketplace-bundle-bin-artifacts-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&artifacts);
        std::fs::create_dir_all(&artifacts).expect("artifacts dir");

        let v1_path = artifacts.join("tool-v1");
        let v1_bytes = b"#!/bin/sh\necho v1\n";
        std::fs::write(&v1_path, v1_bytes).expect("v1");
        let v1_sha = fingerprint_bytes(v1_bytes);

        let v2_path = artifacts.join("tool-v2");
        let v2_bytes = b"#!/bin/sh\necho v2\n";
        std::fs::write(&v2_path, v2_bytes).expect("v2");
        let v2_sha = fingerprint_bytes(v2_bytes);

        let write_bin_manifest = |root: &Path, version: &str, url: &Path, sha: &str| {
            std::fs::create_dir_all(root.join("binaries")).expect("binaries dir");
            std::fs::write(
                root.join("binaries").join("custom-cli.toml"),
                format!(
                    "name = \"Custom CLI\"\nversion = \"{version}\"\n\n[platforms.\"{host}\"]\nurl = \"file://{}\"\nsha256 = \"{sha}\"\n",
                    url.display()
                ),
            )
            .expect("write manifest");
        };

        let (market, repo, _) = fixture("binary-lifecycle", "bin-pack", |root| {
            write_bin_manifest(root, "1.0.0", &v1_path, &v1_sha);
        });

        let installed = unwrap_bundle(
            install(&market, "adi/bin-pack", "", false, &Scope::Global).expect("install"),
        );
        assert_eq!(installed.elements.len(), 1);
        assert_eq!(installed.elements[0].kind, Kind::Binary);
        assert_eq!(installed.elements[0].id.as_deref(), Some("custom-cli"));

        let binaries = crate::binary::Binaries::with_config(market.config().clone());
        let stored = binaries
            .get("custom-cli")
            .expect("read")
            .expect("installed");
        assert_eq!(stored.manifest.version.as_deref(), Some("1.0.0"));
        assert!(binaries.bin_dir().join(&stored.manifest.bin).exists());

        // Advance bundle to v2 and update cleanly.
        advance(&market, "bin-pack", &repo, |root| {
            write_bin_manifest(root, "2.0.0", &v2_path, &v2_sha);
        });
        let updated = update(&market, "adi", "bin-pack", &Scope::Global, &[]).expect("update");
        assert!(updated.changed);
        assert!(updated.elements[0].changed);
        let stored_v2 = binaries.get("custom-cli").expect("read").expect("updated");
        assert_eq!(stored_v2.manifest.version.as_deref(), Some("2.0.0"));
        assert_eq!(
            std::fs::read(binaries.exe_path("custom-cli", &stored_v2.manifest.bin)).expect("read"),
            v2_bytes
        );

        // Tamper with the installed binary -> drift blocks update unless forced.
        std::fs::write(
            binaries.exe_path("custom-cli", &stored_v2.manifest.bin),
            b"local edit",
        )
        .expect("edit");
        advance(&market, "bin-pack", &repo, |root| {
            write_bin_manifest(root, "2.0.1", &v1_path, &v1_sha);
        });
        let skipped = update(&market, "adi", "bin-pack", &Scope::Global, &[]).expect("update");
        assert!(!skipped.elements[0].changed);
        assert!(
            skipped.elements[0]
                .note
                .as_deref()
                .is_some_and(|n| n.contains("edited")),
            "{:?}",
            skipped.elements[0].note
        );

        // Advance again and force overwrite.
        advance(&market, "bin-pack", &repo, |root| {
            write_bin_manifest(root, "2.0.2", &v2_path, &v2_sha);
        });
        let forced = update(
            &market,
            "adi",
            "bin-pack",
            &Scope::Global,
            &[(Kind::Binary, "custom-cli")],
        )
        .expect("forced update");
        assert!(forced.elements[0].changed);
        assert_eq!(
            std::fs::read(binaries.exe_path("custom-cli", &stored_v2.manifest.bin)).expect("read"),
            v2_bytes
        );

        // Uninstall removes the binary, its .bin symlink, and the bundle ledger.
        let removed =
            uninstall_element(&market, "adi/bin-pack/binaries/custom-cli", &Scope::Global)
                .expect("uninstall");
        assert!(removed.bundle_removed);
        assert!(binaries.get("custom-cli").expect("read").is_none());
        assert!(!binaries.bin_dir().join(&stored_v2.manifest.bin).exists());

        let _ = std::fs::remove_dir_all(&artifacts);
        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn trigger_code_file_resolves_infers_runtime_and_updates() {
        let (market, repo, _) = fixture("trigger-code-file", "sentry-pack", |root| {
            std::fs::create_dir_all(root.join("triggers")).expect("dir");
            std::fs::write(
                root.join("triggers/sentry-webhook.toml"),
                "kind = \"webhook\"\ndescription = \"Sentry hook\"\nenabled = false\ncode_file = \"sentry-webhook.ts\"\n",
            )
            .expect("toml");
            std::fs::write(
                root.join("triggers/sentry-webhook.ts"),
                "console.log('v1');\n",
            )
            .expect("ts");
        });

        let installed = unwrap_bundle(
            install(&market, "adi/sentry-pack", "", false, &Scope::Global).expect("install"),
        );
        assert_eq!(installed.elements.len(), 1);
        assert_eq!(installed.elements[0].kind, Kind::Trigger);
        assert_eq!(installed.elements[0].id.as_deref(), Some("sentry-webhook"));

        let triggers = adi_triggers::Triggers::with_config(market.config().clone());
        let stored = triggers
            .get("sentry-webhook")
            .expect("read")
            .expect("installed");
        assert_eq!(stored.manifest.runtime, adi_triggers::RUNTIME_TS);
        assert_eq!(stored.manifest.code, "console.log('v1');\n");
        assert!(!stored.manifest.enabled);

        // Update only the external .ts file (leaving the .toml untouched) -> update picks it up.
        advance(&market, "sentry-pack", &repo, |root| {
            std::fs::write(
                root.join("triggers/sentry-webhook.ts"),
                "console.log('v2');\n",
            )
            .expect("ts v2");
        });
        let updated = update(&market, "adi", "sentry-pack", &Scope::Global, &[]).expect("update");
        assert!(updated.changed);
        assert!(updated.elements[0].changed);
        let stored_v2 = triggers
            .get("sentry-webhook")
            .expect("read")
            .expect("updated");
        assert_eq!(stored_v2.manifest.code, "console.log('v2');\n");

        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn agent_system_prompt_file_resolves_top_level_and_in_arguments_and_updates() {
        let (market, repo, _) = fixture("agent-prompt-file", "prompt-pack", |root| {
            std::fs::create_dir_all(root.join("agents/prompts")).expect("dir");
            std::fs::write(
                root.join("agents/top-level.toml"),
                "backend = \"harness:adi\"\nsystem_prompt_file = \"top-level.md\"\n",
            )
            .expect("toml1");
            std::fs::write(root.join("agents/top-level.md"), "Top level v1").expect("md1");
            std::fs::write(
                root.join("agents/in-args.toml"),
                "backend = \"harness:adi\"\n[arguments]\nsystem_prompt_file = \"prompts/in-args.md\"\n",
            )
            .expect("toml2");
            std::fs::write(root.join("agents/prompts/in-args.md"), "In args v1").expect("md2");
        });

        let installed = unwrap_bundle(
            install(&market, "adi/prompt-pack", "", false, &Scope::Global).expect("install"),
        );
        assert_eq!(installed.elements.len(), 2);

        let agents = adi_agents::Agents::with_config(market.config().clone());
        let top = agents.get("top-level").expect("read").expect("installed");
        assert_eq!(
            top.manifest
                .arguments
                .get("system_prompt")
                .and_then(serde_json::Value::as_str),
            Some("Top level v1")
        );
        assert!(!top.manifest.arguments.contains_key("system_prompt_file"));

        let in_args = agents.get("in-args").expect("read").expect("installed");
        assert_eq!(
            in_args
                .manifest
                .arguments
                .get("system_prompt")
                .and_then(serde_json::Value::as_str),
            Some("In args v1")
        );
        assert!(
            !in_args
                .manifest
                .arguments
                .contains_key("system_prompt_file")
        );

        // Update the prompt markdown file -> update fast-forwards the stored agent manifest.
        advance(&market, "prompt-pack", &repo, |root| {
            std::fs::write(root.join("agents/top-level.md"), "Top level v2").expect("md1 v2");
        });
        let updated = update(&market, "adi", "prompt-pack", &Scope::Global, &[]).expect("update");
        assert!(updated.changed);
        let top_v2 = agents.get("top-level").expect("read").expect("updated");
        assert_eq!(
            top_v2
                .manifest
                .arguments
                .get("system_prompt")
                .and_then(serde_json::Value::as_str),
            Some("Top level v2")
        );

        let _ = std::fs::remove_dir_all(market.config().root());
    }

    #[test]
    fn external_file_references_reject_conflicts_missing_files_and_path_traversal() {
        let root = std::env::temp_dir().join(format!(
            "adi-marketplace-file-ref-errors-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let outside = root.join("outside.txt");
        let bundle = root.join("bundle");
        std::fs::create_dir_all(bundle.join("triggers")).expect("triggers");
        std::fs::create_dir_all(bundle.join("agents")).expect("agents");
        std::fs::write(&outside, "secret outside bundle").expect("outside");

        // 1. Trigger with both `code` and `code_file`.
        std::fs::write(bundle.join("triggers/both.ts"), "console.log(1);").expect("ts");
        std::fs::write(
            bundle.join("triggers/both.toml"),
            "kind = \"webhook\"\ncode = \"echo hi\"\ncode_file = \"both.ts\"\n",
        )
        .expect("toml");
        let err = load_bundle_trigger(
            &bundle,
            &LayoutElement {
                kind: Kind::Trigger,
                name: Some("both".into()),
                path: PathBuf::from("triggers/both.toml"),
            },
            "triggers/both.toml",
        )
        .expect_err("both code and code_file must fail");
        assert!(err.contains("cannot set both"), "{err}");

        // 2. Trigger escaping bundle root via `..`.
        std::fs::write(
            bundle.join("triggers/escape.toml"),
            "kind = \"webhook\"\ncode_file = \"../../outside.txt\"\n",
        )
        .expect("toml");
        let err = load_bundle_trigger(
            &bundle,
            &LayoutElement {
                kind: Kind::Trigger,
                name: Some("escape".into()),
                path: PathBuf::from("triggers/escape.toml"),
            },
            "triggers/escape.toml",
        )
        .expect_err("traversal outside bundle must fail");
        assert!(err.contains("escapes the bundle repository"), "{err}");

        // 3. Trigger with absolute path.
        std::fs::write(
            bundle.join("triggers/abs.toml"),
            format!(
                "kind = \"webhook\"\ncode_file = {:?}\n",
                outside.display().to_string()
            ),
        )
        .expect("toml");
        let err = load_bundle_trigger(
            &bundle,
            &LayoutElement {
                kind: Kind::Trigger,
                name: Some("abs".into()),
                path: PathBuf::from("triggers/abs.toml"),
            },
            "triggers/abs.toml",
        )
        .expect_err("absolute path must fail");
        assert!(err.contains("relative path"), "{err}");

        // 4. Agent with both `system_prompt` and `system_prompt_file`.
        std::fs::write(bundle.join("agents/dup.md"), "from file").expect("md");
        std::fs::write(
            bundle.join("agents/dup.toml"),
            "backend = \"harness:adi\"\nsystem_prompt_file = \"dup.md\"\n[arguments]\nsystem_prompt = \"inline\"\n",
        )
        .expect("toml");
        let err = load_bundle_agent(
            &bundle,
            &LayoutElement {
                kind: Kind::Agent,
                name: Some("dup".into()),
                path: PathBuf::from("agents/dup.toml"),
            },
            "agents/dup.toml",
        )
        .expect_err("both system_prompt and system_prompt_file must fail");
        assert!(err.contains("cannot set both"), "{err}");

        let _ = std::fs::remove_dir_all(&root);
    }
}
