use serde::{Deserialize, Serialize};

use super::*;

// MARK: the apps marketplace

/// `GET /api/marketplace` — the configured sources and the cached entries, read from the store
/// with no network: a listing answers offline, and says per source when it was last synced and
/// whether what it shows is a stale copy standing in for a failed fetch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceState {
    pub sources: Vec<MarketplaceSource>,
    pub apps: Vec<MarketplaceApp>,
}

/// One configured marketplace as the panel sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceSource {
    /// The local name the source was added under (`adi-mono marketplace add`).
    pub name: String,
    /// Where its manifest is fetched from.
    pub url: String,
    /// Unix seconds of the last successful sync, or `None` if it never succeeded.
    #[serde(default)]
    pub synced_at: Option<u64>,
    /// Why the sync after the one above failed, when it did — the sentence that says the listing
    /// is stale rather than fresh.
    #[serde(default)]
    pub error: Option<String>,
}

/// One cached entry: the listing text the manifest published, the repository and commit it
/// installs from, and every copy of it on this machine. No counts ride on this DTO or anywhere on
/// the page — under the standing decision an install does not count toward anything, and a number
/// is not the story the page should tell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceApp {
    /// The source's local name — the first half of `<marketplace>/<slug>`.
    pub marketplace: String,
    /// The entry's published slug — the second half, and how an install is addressed. **Not** the
    /// directory it lands as: that is minted from the name the operator chooses.
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The one-line form of the description the listing card shows in its place, when the
    /// publisher wrote one. Absent is ordinary: the card shows the description clipped to a line.
    #[serde(default)]
    pub summary: Option<String>,
    /// The entry's mark, as its publisher hosts it: an `https://` URL, or a `data:image/…` URI
    /// carried in the manifest itself. Display only — nothing is decided by it, and an entry
    /// without one is ordinary.
    #[serde(default)]
    pub icon: Option<String>,
    /// What the entry says it is about, in the publisher's own words. Trimmed and deduped by the
    /// store, in the order it published them.
    #[serde(default)]
    pub keywords: Vec<String>,
    /// The long form, in Markdown — what the app's own page reads. Absent when the publisher
    /// wrote none, which is what the one-line description is for.
    #[serde(default)]
    pub readme: Option<String>,
    /// Pictures and clips of the app in use, in published order.
    #[serde(default)]
    pub gallery: Vec<MarketplaceMedia>,
    /// As published. Shown, never enforced — the commit is the identity of what installs.
    #[serde(default)]
    pub version: Option<String>,
    /// The repository an install clones.
    pub repo: String,
    /// The commit the manifest pins right now: a full 40-hex object name.
    pub commit: String,
    /// The branch that commit sits on, when the entry names one.
    #[serde(default)]
    pub branch: Option<String>,
    /// Whether this bundle's own `project/config.toml` declares it only installs into a project
    /// (`adi_marketplace::bundle::requires_project`) — best-effort, read off whatever clone
    /// already sits on disk, so a bundle nothing has ever been tried against answers `false`
    /// until the first attempt. The install dialog reads this to decide whether "Globally" is a
    /// destination worth offering at all.
    #[serde(default)]
    pub require_project: bool,
    /// Every copy of this app installed here. Empty is "not installed"; more than one is
    /// ordinary, since each copy is named by whoever installed it.
    #[serde(default)]
    pub installs: Vec<MarketplaceInstall>,
    /// What the manifest's own preview publishes for this bundle — advisory, not authoritative
    ///. Empty for an old-shape entry, or one that
    /// publishes no preview yet; the app-only case v1 shipped looks exactly like that.
    #[serde(default)]
    pub elements: Vec<MarketplaceElementPreview>,
    /// A general bundle's own install status — installed as a fraction of what [`Self::elements`]
    /// declares, which elements landed under what ids, whether it stands behind the manifest's
    /// current pin, and which secret names its installed elements still lack. `None` for the
    /// legacy single-dashboard shape (told through [`Self::installs`] instead, unchanged from v1)
    /// or for one nothing has been installed from yet.
    #[serde(default)]
    pub bundle: Option<MarketplaceBundleStatus>,
    /// Primary Store category slug (e.g. `"news"`, `"finance"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    /// Additional Store category slugs.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub categories: Vec<String>,
    /// Short noun phrase describing what the bundle is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tagline: Option<String>,
    /// Bullet points of what the bundle does.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub features: Vec<String>,
    /// How the bundle is used once running, in Markdown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<String>,
    /// What the bundle needs beyond ADI itself.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requirements: Vec<String>,
    /// Publisher-supplied FAQ entries.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub faq: Vec<MarketplaceQuestion>,
    /// Software licence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    /// Publisher identity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publisher: Option<MarketplacePublisher>,
    /// Publication date of the listed version (`YYYY-MM-DD`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub released: Option<String>,
    /// Release history, newest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changelog: Vec<MarketplaceRelease>,
}

/// One publisher FAQ entry on a marketplace listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceQuestion {
    pub q: String,
    pub a: String,
}

/// One release entry in a marketplace listing's changelog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceRelease {
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
}

/// Publisher identity on a marketplace listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplacePublisher {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// One element the manifest's preview names, before anything is cloned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceElementPreview {
    /// One of `agent` | `tool` | `dashboard` | `llm` | `embedding` | `service` | `trigger` |
    /// `project`.
    pub kind: String,
    /// The published name — the third address coordinate, `<marketplace>/<slug>/<kind>/<name>`.
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// A general bundle's status for the listing ("What 'installed'
/// means for a partially-installed bundle").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceBundleStatus {
    /// How many elements the manifest's own preview lists — `0` when it publishes none.
    pub declared: usize,
    /// Everything this bundle offers, installed or not — the catalogue the item's page draws its
    /// "What's included" list from. Never carries an id: what something landed as is a fact about
    /// one install, and a bundle may have several.
    pub elements: Vec<MarketplaceBundleElement>,
    /// Every install of this bundle on this machine: the global one first, then one per project.
    /// More than one is ordinary — a bundle installed into two projects is two copies, each with
    /// its own pin and its own update.
    #[serde(default)]
    pub installs: Vec<MarketplaceBundleInstall>,
}

/// One install of one bundle: where it is filed, where it stands, and what it landed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceBundleInstall {
    /// The project everything here is filed under, or `None` for the machine's global scope.
    #[serde(default)]
    pub project: Option<String>,
    /// That project's display name, when it has one — the panel says the name and addresses the
    /// id, the way every other project row on the machine does.
    #[serde(default)]
    pub project_name: Option<String>,
    /// The commit this install's own clone stands at.
    pub commit: String,
    /// Whether this install stands behind the manifest's current pin. Per install: one project's
    /// copy may be behind while another's is current.
    pub outdated: bool,
    /// Every secret name an element of this install declares and this machine does not have set,
    /// computed live rather than frozen at install time.
    #[serde(default)]
    pub missing_secrets: Vec<String>,
    /// Every element this install landed, each with the id it landed as.
    pub elements: Vec<MarketplaceBundleElement>,
}

/// One element of a general bundle, whether or not it is installed here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceBundleElement {
    /// One of the eight repository directory names (`agents`, `tools`, `dashboards`, `llm`,
    /// `embeddings`, `services`, `triggers`, `project`) — the address spelling
    /// (`crate::Kind::dir`), since this is what a row's Install/Uninstall/Start action addresses
    /// it by.
    pub kind: String,
    /// The published name — the third address coordinate.
    pub name: String,
    /// The one line the manifest's preview publishes for it, if it publishes one at all.
    #[serde(default)]
    pub description: Option<String>,
    /// The id it landed as, or `None` when it is declared but not installed here.
    #[serde(default)]
    pub id: Option<String>,
    /// For a service row inside an install: `true` when it is running (its block is live in a
    /// hive), `false` when it is still parked and has never been started. `None` for a non-service
    /// row, and for every catalogue row — "is it running" is a fact about one install.
    #[serde(default)]
    pub started: Option<bool>,
}

/// One picture or clip in an app's gallery. The kind is resolved by the store — off the entry's
/// own `kind`, else off the URL — so the page draws what it is told rather than guessing again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceMedia {
    /// An `https://` URL, or a `data:image/…` / `data:video/…` URI carried in the manifest.
    pub url: String,
    pub kind: MarketplaceMediaKind,
    /// One line under it, in the publisher's words.
    #[serde(default)]
    pub caption: Option<String>,
    /// The still a clip shows before it is played.
    #[serde(default)]
    pub poster: Option<String>,
    /// Accessible description of what the picture shows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt: Option<String>,
}

/// Whether a gallery entry is drawn as a picture or given a player.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MarketplaceMediaKind {
    Image,
    Video,
}

/// One installed copy of a marketplace app — a dashboard like any other, with the pin it stands
/// at and whether the manifest has moved past it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceInstall {
    /// The dashboard id — the directory, and what start and update address.
    pub id: String,
    /// The name the operator gave this copy.
    pub name: String,
    /// The commit this copy stands at.
    pub commit: String,
    /// Whether something is running it — the hive file is in the supervisor's glob.
    pub started: bool,
    /// The hostname it answers on, or will once started.
    #[serde(default)]
    pub host: Option<String>,
    /// Whether the manifest now pins a different commit than this copy stands at.
    pub outdated: bool,
    /// The project this copy is filed under, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The display name of [`Self::project`], if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
}

/// `POST /api/marketplace/install` — which entry, what to call the copy, and whether to start it.
///
/// `element`, when given, installs one `<kind>/<name>` of the bundle alone (`project` for the
/// scaffold, no name) rather than the whole thing — `name`/`start` still apply, and still mean
/// something only for the legacy single-dashboard shape: an
/// element of a general bundle always lands under its own published name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallMarketplaceApp {
    pub marketplace: String,
    pub slug: String,
    #[serde(default)]
    pub element: Option<String>,
    /// File everything under this project, by id — the recommended destination, and the only way
    /// to hold the same bundle twice. Absent, and with
    /// no `new_project` either, installs globally.
    #[serde(default)]
    pub project: Option<String>,
    /// Register a project under this name and install into it. The panel's own default, because
    /// the destination most installs want does not exist yet when the operator presses Install.
    #[serde(default)]
    pub new_project: Option<String>,

    /// What the copy is called here. Empty takes the entry's own name; it is renameable
    /// afterwards like any dashboard's, and the id and hostname are minted from it.
    #[serde(default)]
    pub name: String,
    /// Whether to start it as part of the install. On by default: installing something is asking
    /// for it, so a general bundle's hive services are copied live and a legacy app's servers come
    /// up in the same act. Set it `false` to land everything inert and start it later with
    /// `marketplace start`. Starting an app does run its code — somebody else's TypeScript — here.
    #[serde(default = "default_start_true")]
    pub start: bool,
}

/// `POST /api/marketplace/uninstall` — remove one installed element of a bundle by its own kind's
/// ordinary path ("Uninstall"). There is no whole-bundle uninstall
/// verb, the same as v1 has none for an app — a legacy dashboard install still goes through the
/// Dashboards page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UninstallMarketplaceElement {
    pub marketplace: String,
    pub slug: String,
    /// `<kind>/<name>`, or `project` for the scaffold.
    pub element: String,
    /// Which install this is about — the project it is filed under, or absent for the global one.
    /// Two installs of one bundle are two copies, and every verb has to say which.
    #[serde(default)]
    pub project: Option<String>,
}

/// `POST /api/marketplace/start` — the installed copy to start, by dashboard id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartMarketplaceApp {
    pub id: String,
}

/// `POST /api/marketplace/start-service` — copy a parked hive service element's block into the
/// live hive.yaml it belongs in, so the supervisor's own periodic re-read picks it up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartMarketplaceService {
    pub marketplace: String,
    pub slug: String,
    /// The service's published name — the third address coordinate.
    pub name: String,
    /// Which install this is about — the project it is filed under, or absent for the global one.
    /// Two installs of one bundle are two copies, and every verb has to say which.
    #[serde(default)]
    pub project: Option<String>,
}

/// `POST /api/marketplace/update` — move an installed copy onto the commit its marketplace now
/// pins. `force` resets onto the pin, throwing away uncommitted work and local commits; without
/// it an update that cannot fast-forward is refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateMarketplaceApp {
    pub id: String,
    #[serde(default)]
    pub force: bool,
}

/// `POST /api/marketplace/bundle/update` — fast-forward a general bundle's own internal clone onto
/// its manifest's current pin, and re-apply every ledgered element, per element rather than
/// all-or-nothing ("Update"). `force` lists the `<kind>/<name>`
/// pairs to overwrite past their own local edit; every other ledgered element fast-forwards, or is
/// left alone and reported.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateMarketplaceBundle {
    pub marketplace: String,
    pub slug: String,
    #[serde(default)]
    pub force: Vec<String>,
    /// Which install this is about — the project it is filed under, or absent for the global one.
    /// Two installs of one bundle are two copies, and every verb has to say which.
    #[serde(default)]
    pub project: Option<String>,
}

/// `POST /api/marketplace/sources/add` — register a new marketplace manifest source and
/// optionally sync it right away so its catalog is immediately browsable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddMarketplaceSource {
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub sync: bool,
}

/// What a marketplace mutation answers with: the fresh state, and the one line that says what
/// happened — the line the CLI prints, so both doors say the same thing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceDone {
    pub state: MarketplaceState,
    pub message: String,
}
