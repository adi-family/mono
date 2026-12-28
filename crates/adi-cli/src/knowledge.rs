//! The `knowledge` command group: scoped bases of text notes, embedded so they can be searched
//! by meaning.
//!
//! A base is addressed the way it is written — `global/runbooks`, `project:acme/notes`,
//! `agent:solver/memory` — and a bare scope means that scope's `default` base. `--as-agent` /
//! `--as-project` run a command as somebody in particular, which is how the isolation levels are
//! inspected without an agent to run them from; with neither, they fall back to the `ADI_AGENT` /
//! `ADI_PROJECT` an agent run already carries, and with none of those the CLI is the owner of the
//! store and may reach everything.
//!
//! The levels organize knowledge and decide what a run reaches by default. They are **not a
//! sandbox**: anything that can run this binary can also pass a different `--as-agent`, or read
//! the files directly. Isolation here is about keeping one agent's memory from being *rewritten*
//! by another, not about keeping a secret — secrets belong in `adi-mono secrets`.

use std::collections::BTreeMap;
use std::io::Read as _;

use adi_core::Adi;
use adi_knowledge::{
    BaseId, DEFAULT_MAP_MAX_POINTS, DEFAULT_MAP_MIN_SCORE, DEFAULT_PAIR_LIMIT,
    DEFAULT_PAIR_MIN_SCORE, DEFAULT_SIMILAR_LIMIT, Filter, Hit, Knowledge, KnowledgePatch,
    KnowledgeStore, NewKnowledge, Scope,
};
use clap::Subcommand;

use crate::format::{clean, print_json};
use crate::reader::reader_for;

#[derive(Debug, Subcommand)]
pub(crate) enum KnowledgeCommand {
    /// List knowledge bases, newest scope first. Only the ones the caller may read are shown.
    Bases {
        /// Only global bases.
        #[arg(long)]
        global: bool,
        /// Only this project's bases.
        #[arg(long)]
        project: Option<String>,
        /// Only this agent's bases.
        #[arg(long)]
        agent: Option<String>,
        /// Also show how many notes in each base are not currently searchable by meaning
        /// (ADI-52) — one extra read per base (no embedder load), so off by default on a store
        /// with many bases.
        #[arg(long)]
        stale: bool,
        #[arg(long)]
        json: bool,
    },
    /// Create, delete, and inspect the bases themselves.
    Base {
        #[command(subcommand)]
        command: BaseCommand,
    },
    /// List the storage providers this build can hold a base in.
    Providers {
        #[arg(long)]
        json: bool,
    },
    /// Add a note. The body comes from `--body`, or from stdin when that's omitted — so a long
    /// note needn't fit in one shell argument (`cat notes.md | adi-mono knowledge add … -t "…"`).
    Add {
        /// The base to add to.
        base: String,
        /// The note's one-line title.
        #[arg(short, long)]
        title: String,
        /// The note itself. If omitted, it's read from stdin.
        #[arg(short, long)]
        body: Option<String>,
        /// A tag. Repeat for more, or pass a comma-separated list.
        #[arg(long = "tag")]
        tags: Vec<String>,
        /// Where this came from — a URL, a file, a run id.
        #[arg(long)]
        source: Option<String>,
        /// Force a specific note id. Adding again under the same id replaces the note.
        #[arg(long)]
        id: Option<String>,
        /// Create the base first if it isn't there.
        #[arg(long)]
        create: bool,
        #[arg(long)]
        json: bool,
    },
    /// Print one or more notes in full, in the order given. With `--json` and more than one id,
    /// answers an array rather than repeating the single-note shape once per id.
    // Agents guess these names from sibling groups (`tasks show`), and a rejected guess costs a
    // whole turn. Hidden, so the help keeps teaching only `get`.
    #[command(aliases = ["show", "read"])]
    Get {
        base: String,
        #[arg(required = true, value_name = "ID")]
        ids: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Edit a note. Everything omitted is left as it was.
    Edit {
        base: String,
        id: String,
        #[arg(short, long)]
        title: Option<String>,
        /// The new body. Pass `-` to read it from stdin.
        #[arg(short, long)]
        body: Option<String>,
        /// Replace the tag set. Repeat for more.
        #[arg(long = "tag")]
        tags: Vec<String>,
        /// Take every tag off.
        #[arg(long)]
        no_tag: bool,
        #[arg(long)]
        source: Option<String>,
        /// Take the source off.
        #[arg(long)]
        no_source: bool,
        #[arg(long)]
        json: bool,
    },
    /// Delete a note.
    Rm {
        base: String,
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// List the notes in a base, newest first.
    List {
        base: String,
        /// Keep only notes carrying every one of these tags.
        #[arg(long = "tag")]
        tags: Vec<String>,
        #[arg(long, default_value_t = 50)]
        limit: usize,
        /// Only the notes whose vectors are out of date.
        #[arg(long)]
        stale: bool,
        #[arg(long)]
        json: bool,
    },
    /// Search by meaning. Without `--base`, every base the caller may read.
    Search {
        /// What you're looking for, in words.
        query: String,
        /// A base to search. Repeat for more.
        #[arg(long = "base")]
        bases: Vec<String>,
        #[arg(long, visible_alias = "top", default_value_t = 10)]
        limit: usize,
        /// Search by word instead of by meaning — no model, no network.
        #[arg(long)]
        text: bool,
        /// Print each hit's full note body under its result line — a search already has the
        /// whole note in hand, so this is what skips the `knowledge get` most searches end up
        /// doing next. Leaves the result line itself unchanged.
        #[arg(long)]
        full: bool,
        #[arg(long)]
        json: bool,
    },
    /// Find notes semantically similar to one note using its stored embeddings (no model load).
    Similar {
        /// The target note's base.
        base: String,
        /// The target note's id.
        id: String,
        /// Narrow the comparison to one or more bases. Without `--base`, every visible base.
        #[arg(long = "base")]
        bases: Vec<String>,
        #[arg(long, visible_alias = "top", default_value_t = DEFAULT_SIMILAR_LIMIT)]
        limit: usize,
        /// Minimum cosine similarity in `0.0..=1.0`.
        #[arg(long, default_value_t = 0.0)]
        min_score: f32,
        /// Print each hit's full note body under its result line.
        #[arg(long)]
        full: bool,
        #[arg(long)]
        json: bool,
    },
    /// Scan pairwise embedding similarity to surface near-duplicates and overlapping notes.
    Pairs {
        /// Narrow the scan to one or more bases. Without `--base`, every visible base.
        #[arg(long = "base")]
        bases: Vec<String>,
        /// Minimum cosine similarity in `0.0..=1.0`.
        #[arg(long, default_value_t = DEFAULT_PAIR_MIN_SCORE)]
        min_score: f32,
        #[arg(long, visible_alias = "top", default_value_t = DEFAULT_PAIR_LIMIT)]
        limit: usize,
        #[arg(long)]
        json: bool,
    },
    /// Group embedded notes into semantic clusters and compute a 2D similarity map.
    #[command(visible_alias = "map")]
    Clusters {
        /// Narrow the map to one or more bases. Without `--base`, every visible base.
        #[arg(long = "base")]
        bases: Vec<String>,
        /// Minimum cosine similarity in `0.0..=1.0` for linking notes into clusters.
        #[arg(long, default_value_t = DEFAULT_MAP_MIN_SCORE)]
        min_score: f32,
        /// Maximum number of embedded notes to include.
        #[arg(long, default_value_t = DEFAULT_MAP_MAX_POINTS)]
        max_points: usize,
        #[arg(long)]
        json: bool,
    },
    /// Embed everything in a base that needs it — after an import, or a model change.
    ///
    /// Exits 1 for an ordinary failure (printed to stderr), or 75 when another write is using
    /// this base right now — recoverable by retrying, unlike 1, so a caller sweeping many bases
    /// can tell the two apart without parsing the message.
    Reembed {
        base: String,
        /// Re-embed every note, current or not.
        #[arg(long)]
        force: bool,
        #[arg(long)]
        json: bool,
    },
    /// Help written for a language model rather than for a person. Bare `llm` prints it too.
    Llm(crate::llm_help::LlmHelp),
}

#[derive(Debug, Subcommand)]
pub(crate) enum BaseCommand {
    /// Create a base. `--provider` picks what holds it (see `knowledge providers`).
    New {
        /// The base id, e.g. `global/runbooks` or `agent:solver/memory`.
        base: String,
        /// Which backend provider holds it. Default: sqlite.
        #[arg(long)]
        provider: Option<String>,
        /// A line about what belongs in here.
        #[arg(long)]
        description: Option<String>,
        /// A provider setting, `key=value`. Repeat for more. Passed through untouched.
        #[arg(long = "set", value_name = "KEY=VALUE")]
        settings: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Delete a base and every note in it.
    Rm {
        base: String,
        #[arg(long)]
        json: bool,
    },
    /// What a base holds, and how much of it is searchable by meaning right now.
    Status {
        base: String,
        #[arg(long)]
        json: bool,
    },
}

/// What a `knowledge` subcommand failed with.
///
/// Every command but `reembed` only ever produces [`Self::Failed`] — the uniform "something
/// broke, exit 1" every other `adi-mono` command group already prints. `reembed` needs a second
/// case: a base another write is using right now is not broken, and a caller sweeping many bases
/// must be able to tell "busy, try again" from "this one will never embed" without parsing the
/// message (ADI-52, see [`KnowledgeCommand::Reembed`]'s own `--help`).
pub(crate) enum KnowledgeCliError {
    Failed(String),
    Busy(String),
}

impl std::fmt::Display for KnowledgeCliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Failed(e) | Self::Busy(e) => write!(f, "{e}"),
        }
    }
}

/// So every existing `.map_err(err)?` in this file (and `run_base`'s own `String` error) keeps
/// working unchanged — only `reembed` needs to reach for [`KnowledgeCliError::Busy`] itself.
impl From<String> for KnowledgeCliError {
    fn from(e: String) -> Self {
        Self::Failed(e)
    }
}

/// `reembed`'s exit code for "another write is using this base right now" (sysexits'
/// `EX_TEMPFAIL`) — distinct from the `1` every other `adi-mono` failure exits with, so a caller
/// sweeping many bases can retry this one instead of giving up on it (ADI-52).
pub(crate) const EXIT_BUSY: i32 = 75;

/// Dispatch a `knowledge` subcommand, surfacing any store error as a [`KnowledgeCliError`] like
/// the other command groups surface a `String`, so error families print uniformly — `reembed`
/// aside, which needs its own exit code for a base that is merely busy.
pub(crate) fn run_knowledge(
    adi: Adi,
    as_agent: Option<String>,
    as_project: Option<String>,
    root: bool,
    command: KnowledgeCommand,
) -> Result<(), KnowledgeCliError> {
    let store = reader_store(adi.knowledge(), as_agent, as_project, root);
    match command {
        KnowledgeCommand::Llm(_) => unreachable!("`llm` is answered in main"),
        KnowledgeCommand::Bases {
            global,
            project,
            agent,
            stale,
            json,
        } => {
            let scope = scope_filter(global, project, agent)?;
            let bases = store.list_bases(scope.as_ref()).map_err(err)?;
            if json {
                print_json(&bases);
            } else if bases.is_empty() {
                println!("No knowledge bases{}.", scope_suffix(scope.as_ref()));
            } else {
                for base in &bases {
                    let description = base.manifest.description.as_deref().unwrap_or("");
                    // `base_status` opens the base's own backend, so it's worth the extra read
                    // only when asked (ADI-52) — a store with hundreds of bases must stay a
                    // cheap manifest listing by default. `--json` already has `base status` for
                    // a machine-readable per-base answer, so this column is text-only.
                    let stale_column = if stale {
                        match store.base_status(&base.id) {
                            Ok(status) => format!("{:<8}", status.stale),
                            Err(_) => format!("{:<8}", "?"),
                        }
                    } else {
                        String::new()
                    };
                    println!(
                        "{:<34} {:<8} {:<8} {stale_column}{description}",
                        base.id.to_string(),
                        base.level(),
                        base.manifest.provider
                    );
                }
            }
        }
        KnowledgeCommand::Base { command } => {
            return run_base(&adi, &store, command).map_err(KnowledgeCliError::Failed);
        }
        KnowledgeCommand::Providers { json } => {
            let providers = store.providers();
            if json {
                let rows: Vec<_> = providers
                    .all()
                    .iter()
                    .map(
                        |p| serde_json::json!({ "name": p.name(), "description": p.description() }),
                    )
                    .collect();
                print_json(&rows);
            } else {
                for provider in providers.all() {
                    println!("{:<10} {}", provider.name(), provider.description());
                }
            }
        }
        KnowledgeCommand::Add {
            base,
            title,
            body,
            tags,
            source,
            id,
            create,
            json,
        } => {
            let base_id = parse_base(&base)?;
            if create {
                store.ensure_base(&base_id).map_err(err)?;
            }
            let body = match body {
                Some(body) => body,
                None => read_stdin()?,
            };
            let saved = store
                .add(
                    &base_id,
                    NewKnowledge {
                        title,
                        body,
                        tags: split_tags(tags),
                        source: clean(source),
                        id: clean(id),
                    },
                )
                .map_err(err)?;
            adi.agents().push_event_for_caller(
                format!("Knowledge {} added", saved.knowledge.title),
                "knowledge.created",
                serde_json::json!({
                    "base": base_id.to_string(),
                    "id": saved.knowledge.id,
                    "title": saved.knowledge.title,
                }),
            );
            if json {
                print_json(&saved);
            } else {
                println!("Added {} to {base_id}.", saved.knowledge.id);
                // Never silent about an unembedded note: it is findable by word and not by
                // meaning until something re-embeds it, and the operator has to know that.
                if !saved.embedded {
                    let reason = saved
                        .embed_error
                        .as_deref()
                        .unwrap_or("embedding unavailable");
                    eprintln!(
                        "warning: note {} was NOT embedded ({reason}); \
                         run `adi-mono knowledge reembed {base_id}` once that is fixed.",
                        saved.knowledge.id
                    );
                }
            }
        }
        KnowledgeCommand::Get { base, ids, json } => {
            let base_id = parse_base(&base)?;
            let mut notes = Vec::with_capacity(ids.len());
            for id in &ids {
                let note = store
                    .get(&base_id, id)
                    .map_err(err)?
                    .ok_or_else(|| format!("no such knowledge: {id}"))?;
                notes.push(note);
            }
            if json {
                // Single-id output is unchanged on purpose — a caller that already parses one
                // note's own shape should not have to start unwrapping a one-element array.
                if notes.len() == 1 {
                    print_json(&notes[0]);
                } else {
                    print_json(&notes);
                }
            } else {
                for (index, note) in notes.iter().enumerate() {
                    if index > 0 {
                        println!();
                    }
                    print_note(note);
                }
            }
        }
        KnowledgeCommand::Edit {
            base,
            id,
            title,
            body,
            tags,
            no_tag,
            source,
            no_source,
            json,
        } => {
            // Every field is optional, so clap accepts a call naming none of them — and without
            // this, the dispatch below would hand `store.update` a patch that changes nothing and
            // still print "Updated", which is a write command claiming to have written. Name a
            // field, or this is just `get` with worse output.
            if edit_names_nothing(
                title.as_deref(),
                body.as_deref(),
                &tags,
                no_tag,
                source.as_deref(),
                no_source,
            ) {
                return Err(KnowledgeCliError::Failed(
                    "edit needs at least one of -t/--title, -b/--body, --tag, --no-tag, \
                     --source, --no-source"
                        .to_string(),
                ));
            }
            let base_id = parse_base(&base)?;
            // `-` is the convention for "the body is on stdin"; anything else is the body, and
            // omitting `--body` entirely leaves the note's own text alone.
            let body = match body {
                Some(text) if text == "-" => Some(read_stdin()?),
                other => other,
            };
            let patch = KnowledgePatch {
                title,
                body,
                tags: if no_tag {
                    Some(Vec::new())
                } else if tags.is_empty() {
                    None
                } else {
                    Some(split_tags(tags))
                },
                source: if no_source {
                    Some(None)
                } else {
                    source.map(Some)
                },
            };
            let saved = store.update(&base_id, &id, patch).map_err(err)?;
            adi.agents().push_event_for_caller(
                format!("Knowledge {} updated", saved.knowledge.title),
                "knowledge.updated",
                serde_json::json!({
                    "base": base_id.to_string(),
                    "id": saved.knowledge.id,
                    "title": saved.knowledge.title,
                }),
            );
            if json {
                print_json(&saved);
            } else {
                println!("Updated {} in {base_id}.", saved.knowledge.id);
                if !saved.embedded {
                    let reason = saved
                        .embed_error
                        .as_deref()
                        .unwrap_or("embedding unavailable");
                    eprintln!(
                        "warning: note {} was NOT re-embedded ({reason}); \
                         run `adi-mono knowledge reembed {base_id}` once that is fixed.",
                        saved.knowledge.id
                    );
                }
            }
        }
        KnowledgeCommand::Rm { base, id, json } => {
            let base_id = parse_base(&base)?;
            let removed = store.remove(&base_id, &id).map_err(err)?;
            if removed {
                adi.agents().push_event_for_caller(
                    format!("Knowledge {id} deleted"),
                    "knowledge.deleted",
                    serde_json::json!({
                        "base": base_id.to_string(),
                        "id": id,
                    }),
                );
            }
            if json {
                print_json(&serde_json::json!({ "id": id, "removed": removed }));
            } else if removed {
                println!("Deleted {id} from {base_id}.");
            } else {
                println!("No such knowledge: {id}");
            }
        }
        KnowledgeCommand::List {
            base,
            tags,
            limit,
            stale,
            json,
        } => {
            let base_id = parse_base(&base)?;
            let notes = store
                .list(
                    &base_id,
                    &Filter {
                        tags: split_tags(tags),
                        limit: Some(limit),
                        stale_only: stale,
                    },
                )
                .map_err(err)?;
            if json {
                print_json(&notes);
            } else if notes.is_empty() {
                println!("Nothing in {base_id}.");
            } else {
                for note in &notes {
                    print_row(note);
                }
            }
        }
        KnowledgeCommand::Search {
            query,
            bases,
            limit,
            text,
            full,
            json,
        } => {
            let (hits, warnings) = search(&store, &query, &bases, limit, text)?;
            for warning in &warnings {
                eprintln!("warning: {warning}");
            }
            if json {
                print_json(&hits);
            } else if hits.is_empty() {
                println!("Nothing matched.");
            } else {
                for hit in &hits {
                    print_hit(hit);
                    if full {
                        println!();
                        println!("{}", hit.knowledge.body);
                        println!();
                    }
                }
            }
        }
        KnowledgeCommand::Similar {
            base,
            id,
            bases,
            limit,
            min_score,
            full,
            json,
        } => {
            let base_id = parse_base(&base)?;
            let ids = parse_bases(&bases)?;
            let result = store
                .similar_notes(&base_id, &id, &ids, limit, min_score)
                .map_err(err)?;
            if json {
                print_json(&result);
            } else if result.model.is_none() {
                println!(
                    "{base_id}/{id} is not embedded yet (run `adi-mono knowledge reembed {base_id}`)."
                );
            } else if result.hits.is_empty() {
                println!("No similar notes found.");
            } else {
                for hit in &result.hits {
                    print_hit(hit);
                    if full {
                        println!();
                        println!("{}", hit.knowledge.body);
                        println!();
                    }
                }
            }
        }
        KnowledgeCommand::Pairs {
            bases,
            min_score,
            limit,
            json,
        } => {
            let ids = parse_bases(&bases)?;
            let result = store.similar_pairs(&ids, min_score, limit).map_err(err)?;
            if json {
                print_json(&result);
            } else if result.pairs.is_empty() {
                println!(
                    "No similar pairs at or above {:.2} (scanned {} of {} embedded note(s)).",
                    result.min_score, result.scanned, result.total_embedded
                );
            } else {
                let model = result.model.as_deref().unwrap_or("unknown");
                println!(
                    "{} pair(s) >= {:.2} (scanned {} of {} embedded note(s), model: {model}):",
                    result.pairs.len(),
                    result.min_score,
                    result.scanned,
                    result.total_embedded
                );
                for pair in &result.pairs {
                    let base_a = pair
                        .a
                        .base
                        .as_ref()
                        .map_or_else(String::new, ToString::to_string);
                    let base_b = pair
                        .b
                        .base
                        .as_ref()
                        .map_or_else(String::new, ToString::to_string);
                    println!(
                        "{:.3}  {base_a}/{} ({})  <->  {base_b}/{} ({})",
                        pair.score, pair.a.id, pair.a.title, pair.b.id, pair.b.title
                    );
                }
            }
        }
        KnowledgeCommand::Clusters {
            bases,
            min_score,
            max_points,
            json,
        } => {
            let ids = parse_bases(&bases)?;
            let result = store
                .similarity_map(&ids, min_score, max_points)
                .map_err(err)?;
            if json {
                print_json(&result);
            } else if result.points.is_empty() {
                println!("No embedded notes to cluster.");
            } else {
                let model = result.model.as_deref().unwrap_or("unknown");
                let mut grouped: BTreeMap<usize, Vec<&adi_knowledge::SimilarityPoint>> =
                    BTreeMap::new();
                let mut isolated = 0usize;
                for pt in &result.points {
                    if let Some(c) = pt.cluster {
                        grouped.entry(c).or_default().push(pt);
                    } else {
                        isolated += 1;
                    }
                }
                println!(
                    "{} cluster(s), {} isolated, {} link(s) >= {:.2} ({} of {} embedded note(s), model: {model}):",
                    result.clusters,
                    isolated,
                    result.edges.len(),
                    result.min_score,
                    result.points.len(),
                    result.total_embedded
                );
                for (cluster_idx, members) in grouped {
                    println!("\nCluster {} ({} note(s)):", cluster_idx + 1, members.len());
                    for pt in members {
                        let base = pt
                            .knowledge
                            .base
                            .as_ref()
                            .map_or_else(String::new, ToString::to_string);
                        println!(
                            "  {:<28} {:<34} {}",
                            base, pt.knowledge.id, pt.knowledge.title
                        );
                    }
                }
            }
        }
        KnowledgeCommand::Reembed { base, force, json } => {
            let base_id = parse_base(&base)?;
            let report = reembed(&store, &base_id, force)?;
            if json {
                print_json(&report);
            } else {
                println!(
                    "{}: embedded {} of {} note(s) into {} chunk(s); {} already current.",
                    base_id, report.embedded, report.scanned, report.chunks, report.unchanged
                );
                for failure in &report.failed {
                    println!("  {} — {}", failure.id, failure.error);
                }
            }
        }
    }
    Ok(())
}

/// Re-embed one base, translating [`adi_knowledge::Error::Busy`] into its own
/// [`KnowledgeCliError`] case — the one `reembed` failure a caller sweeping many bases should
/// retry instead of giving up on (ADI-52).
fn reembed(
    store: &KnowledgeStore,
    base_id: &BaseId,
    force: bool,
) -> Result<adi_knowledge::ReembedReport, KnowledgeCliError> {
    reembed_outcome(base_id, store.reembed(base_id, force))
}

/// The pure half of [`reembed`]: split out so a test can drive it straight off a hand-built
/// [`adi_knowledge::Error::Busy`] instead of reproducing real SQLite lock contention — that
/// mechanism already has its own fast, deterministic test in `adi-knowledge`.
fn reembed_outcome(
    base_id: &BaseId,
    result: adi_knowledge::Result<adi_knowledge::ReembedReport>,
) -> Result<adi_knowledge::ReembedReport, KnowledgeCliError> {
    match result {
        Ok(report) => Ok(report),
        Err(adi_knowledge::Error::Busy(cause)) => Err(KnowledgeCliError::Busy(format!(
            "{base_id}: {cause} — try again"
        ))),
        Err(e) => Err(KnowledgeCliError::Failed(format!("{base_id}: {e}"))),
    }
}

/// What a search found, and a warning for every base that it had to leave out.
fn search(
    store: &KnowledgeStore,
    query: &str,
    bases: &[String],
    limit: usize,
    text: bool,
) -> Result<(Vec<Hit>, Vec<String>), String> {
    if !bases.is_empty() {
        let ids = parse_bases(bases)?;
        let hits = if text {
            store.search_text(&ids, query, limit)
        } else {
            store.search(&ids, query, limit)
        };
        return Ok((hits.map_err(err)?, Vec::new()));
    }
    let found = if text {
        store.search_text_visible(query, limit)
    } else {
        store.search_visible(query, limit)
    }
    .map_err(err)?;
    let warnings = found
        .skipped
        .iter()
        .map(|skipped| {
            // A manifest's parse error ends in a line break.
            let reason = skipped.error.trim_end();
            format!("{} was NOT searched: {reason}", skipped.base)
        })
        .collect();
    Ok((found.hits, warnings))
}

/// Dispatch a `knowledge base` subcommand.
fn run_base(adi: &Adi, store: &KnowledgeStore, command: BaseCommand) -> Result<(), String> {
    match command {
        BaseCommand::New {
            base,
            provider,
            description,
            settings,
            json,
        } => {
            let id = parse_base(&base)?;
            let base = store
                .create_base(
                    &id,
                    provider.as_deref(),
                    description.as_deref(),
                    parse_settings(settings)?,
                )
                .map_err(err)?;
            adi.agents().push_event_for_caller(
                format!("Knowledge base {} created", base.id),
                "knowledge.base_created",
                serde_json::json!({ "base": base.id.to_string() }),
            );
            if json {
                print_json(&base);
            } else {
                println!(
                    "Created {} ({} isolation, {} provider).",
                    base.id,
                    base.level(),
                    base.manifest.provider
                );
            }
        }
        BaseCommand::Rm { base, json } => {
            let id = parse_base(&base)?;
            let removed = store.delete_base(&id).map_err(err)?;
            if removed {
                adi.agents().push_event_for_caller(
                    format!("Knowledge base {id} deleted"),
                    "knowledge.base_deleted",
                    serde_json::json!({ "base": id.to_string() }),
                );
            }
            if json {
                print_json(&serde_json::json!({ "base": id.to_string(), "removed": removed }));
            } else if removed {
                println!("Deleted {id} and everything in it.");
            } else {
                println!("No such knowledge base: {id}");
            }
        }
        BaseCommand::Status { base, json } => {
            let status = store.base_status(&parse_base(&base)?).map_err(err)?;
            if json {
                print_json(&status);
            } else {
                println!("{}", status.base.id);
                println!("  level:     {}", status.base.level());
                println!("  provider:  {}", status.base.manifest.provider);
                println!("  notes:     {}", status.notes);
                println!("  embedded:  {} ({} stale)", status.embedded, status.stale);
                // "(not loaded)" rather than a model name: `status` is what somebody runs to find
                // out whether the model is even available, so it must not load one to answer.
                println!(
                    "  model:     {}",
                    status.model.as_deref().unwrap_or("(not loaded)")
                );
            }
        }
    }
    Ok(())
}

/// Narrow the store to whoever is asking.
///
/// `adi-agents` exports `ADI_AGENT` and `ADI_PROJECT` into every run, so an agent that invokes
/// `adi-knowledge` through its own `.bin` gets its isolation applied without having to name
/// itself — while a person's shell, which has neither, stays the owner of the store.
///
/// `root` is the deliberate way back out of that. It is not `--as-agent` by another name: that
/// flag says *"I am somebody else"* and inherits their isolation, which still cannot reach a third
/// agent's memory. `--root` says *"apply none of it"*, which is the only way to write to a base
/// whose owner is not the caller — the point of [`adi-knowledge-root`](adi_tools::SYS_KNOWLEDGE_ROOT).
/// The store as whoever the flags and the environment say is asking. See [`crate::reader`].
fn reader_store(
    store: KnowledgeStore,
    as_agent: Option<String>,
    as_project: Option<String>,
    root: bool,
) -> KnowledgeStore {
    match reader_for(as_agent, as_project, root) {
        Some(reader) => store.as_reader(reader),
        None => store,
    }
}

fn parse_base(value: &str) -> Result<BaseId, String> {
    value.parse::<BaseId>().map_err(|e| e.to_string())
}

fn parse_bases(values: &[String]) -> Result<Vec<BaseId>, String> {
    values.iter().map(|v| parse_base(v)).collect()
}

fn scope_filter(
    global: bool,
    project: Option<String>,
    agent: Option<String>,
) -> Result<Option<Scope>, String> {
    match (global, clean(project), clean(agent)) {
        (false, None, None) => Ok(None),
        (true, None, None) => Ok(Some(Scope::Global)),
        (false, Some(id), None) => Scope::project(id).map(Some).map_err(err),
        (false, None, Some(name)) => Scope::agent(name).map(Some).map_err(err),
        _ => Err("pass at most one of --global, --project, --agent".to_string()),
    }
}

fn scope_suffix(scope: Option<&Scope>) -> String {
    scope.map_or_else(String::new, |s| format!(" in {s}"))
}

/// `key=value` pairs into a settings map.
fn parse_settings(pairs: Vec<String>) -> Result<BTreeMap<String, String>, String> {
    pairs
        .into_iter()
        .map(|pair| {
            pair.split_once('=')
                .map(|(k, v)| (k.trim().to_string(), v.to_string()))
                .filter(|(k, _)| !k.is_empty())
                .ok_or_else(|| format!("--set expects key=value, got {pair:?}"))
        })
        .collect()
}

/// Whether an `edit` call named not one field to change — the hole that let it succeed as a
/// no-op (ADI-56).
fn edit_names_nothing(
    title: Option<&str>,
    body: Option<&str>,
    tags: &[String],
    no_tag: bool,
    source: Option<&str>,
    no_source: bool,
) -> bool {
    title.is_none()
        && body.is_none()
        && tags.is_empty()
        && !no_tag
        && source.is_none()
        && !no_source
}

/// Accept both `--tag a --tag b` and `--tag a,b`.
fn split_tags(tags: Vec<String>) -> Vec<String> {
    tags.iter()
        .flat_map(|t| t.split(','))
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(ToString::to_string)
        .collect()
}

fn read_stdin() -> Result<String, String> {
    let mut buf = String::new();
    std::io::stdin()
        .read_to_string(&mut buf)
        .map_err(|e| format!("reading the note from stdin: {e}"))?;
    Ok(buf)
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn print_note(note: &Knowledge) {
    println!("{}", note.title);
    println!("  id:       {}", note.id);
    if let Some(base) = &note.base {
        println!("  base:     {base}");
    }
    if !note.tags.is_empty() {
        println!("  tags:     {}", note.tags.join(", "));
    }
    if let Some(source) = &note.source {
        println!("  source:   {source}");
    }
    println!("  embedded: {}", embedding_label(note));
    println!();
    println!("{}", note.body);
}

fn print_row(note: &Knowledge) {
    let mark = if note.is_embedded() { ' ' } else { '*' };
    println!(
        "{mark} {:<32} {:<40} {}",
        note.id,
        note.title,
        note.preview(48)
    );
}

fn print_hit(hit: &Hit) {
    let base = hit
        .knowledge
        .base
        .as_ref()
        .map_or_else(String::new, ToString::to_string);
    println!(
        "{:.3}  {:<28} {:<34} {}",
        hit.score, base, hit.knowledge.id, hit.knowledge.title
    );
}

fn embedding_label(note: &Knowledge) -> String {
    match (&note.embedding.model, note.embedding.chunks) {
        (Some(model), chunks) if note.is_embedded() => {
            format!("{chunks} chunk(s) by {model}")
        }
        _ => "no (run `knowledge reembed`)".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    /// A parser for this group alone, so the tests state argv the way a user types it without
    /// carrying the whole top-level CLI's required arguments.
    #[derive(Debug, Parser)]
    struct Harness {
        #[command(subcommand)]
        command: KnowledgeCommand,
    }

    fn parse(args: &[&str]) -> KnowledgeCommand {
        Harness::try_parse_from(std::iter::once("knowledge").chain(args.iter().copied()))
            .expect("parses")
            .command
    }

    #[test]
    fn the_group_is_well_formed() {
        use clap::CommandFactory as _;
        Harness::command().debug_assert();
    }

    #[test]
    fn adding_a_note_takes_its_tags_either_way_round() {
        let KnowledgeCommand::Add {
            base,
            title,
            tags,
            create,
            ..
        } = parse(&[
            "add",
            "global/runbooks",
            "-t",
            "Restarting",
            "--tag",
            "ops,adi",
            "--tag",
            "deploy",
            "--create",
        ])
        else {
            panic!("expected add");
        };
        assert_eq!(base, "global/runbooks");
        assert_eq!(title, "Restarting");
        assert!(create);
        // Repeated and comma-separated both arrive; splitting is the adapter's job.
        assert_eq!(split_tags(tags), vec!["ops", "adi", "deploy"]);
    }

    #[test]
    fn a_base_is_created_through_the_base_group() {
        let KnowledgeCommand::Base { command } = parse(&[
            "base",
            "new",
            "project:acme/notes",
            "--provider",
            "memory",
            "--set",
            "room=12",
        ]) else {
            panic!("expected base");
        };
        let BaseCommand::New {
            base,
            provider,
            settings,
            ..
        } = command
        else {
            panic!("expected base new");
        };
        assert_eq!(base, "project:acme/notes");
        assert_eq!(provider.as_deref(), Some("memory"));
        assert_eq!(
            parse_settings(settings)
                .expect("settings")
                .get("room")
                .map(String::as_str),
            Some("12")
        );
    }

    #[test]
    fn search_defaults_to_meaning_over_every_readable_base() {
        let KnowledgeCommand::Search {
            query,
            bases,
            limit,
            text,
            ..
        } = parse(&["search", "how do I deploy"])
        else {
            panic!("expected search");
        };
        assert_eq!(query, "how do I deploy");
        assert!(bases.is_empty(), "no --base means every readable base");
        assert_eq!(limit, 10);
        assert!(!text, "meaning, not words, unless --text is asked for");
    }

    /// A test's own directory, gone when the test ends.
    struct Scratch(std::path::PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// With no `--base`, one that cannot be read must not cost the answer from all the others. Nor
    /// may it be left out without a word: "Nothing matched." has to mean that nothing did.
    #[test]
    fn a_search_over_every_base_warns_about_the_ones_it_cannot_read() {
        let root = Scratch(std::env::temp_dir().join(format!(
            "adi-cli-knowledge-search-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        )));
        let store = KnowledgeStore::with_config(adi_config::Config::with_root(&root.0))
            .with_embedder(std::sync::Arc::new(adi_knowledge::HashEmbedder));
        for name in ["global/a", "global/b", "global/c", "global/d"] {
            let base = parse_base(name).expect("base id");
            store.ensure_base(&base).expect("create");
            store
                .add(&base, NewKnowledge::new("Deploy the panel", ""))
                .expect("add");
        }
        for (name, manifest) in [
            ("global/b", "provider = \"qdrant\""),
            ("global/d", "not a manifest"),
        ] {
            let dir = store.base_dir(&parse_base(name).expect("base id"));
            std::fs::write(dir.join("base.toml"), manifest).expect("write the manifest");
        }

        for text in [false, true] {
            let (hits, warnings) =
                search(&store, "deploy the panel", &[], 10, text).expect("search");
            let found: Vec<_> = hits
                .iter()
                .map(|hit| hit.knowledge.base.as_ref().expect("base").to_string())
                .collect();
            assert_eq!(found, ["global/a", "global/c"], "text: {text}");
            assert_eq!(warnings.len(), 2, "{warnings:?}");
            assert!(
                warnings[0].contains("global/b") && warnings[0].contains("qdrant"),
                "{warnings:?}"
            );
            assert!(
                warnings[1].contains("global/d") && !warnings[1].ends_with('\n'),
                "{warnings:?}"
            );

            // A base that was named is one the question was put to.
            for name in ["global/b", "global/d"] {
                let named = ["global/a".to_string(), name.to_string()];
                search(&store, "deploy the panel", &named, 10, text).expect_err(name);
            }
            let named = ["global/a".to_string()];
            let (hits, warnings) =
                search(&store, "deploy the panel", &named, 10, text).expect("search");
            assert_eq!((hits.len(), warnings.len()), (1, 0), "text: {text}");
        }
    }

    /// ADI-52: `knowledge reembed` used to print nothing at all and exit 1 on a base another
    /// write was using — indistinguishable from a base that will never embed. This pins the CLI's
    /// own half of the fix: a [`adi_knowledge::Error::Busy`] becomes [`KnowledgeCliError::Busy`],
    /// not [`KnowledgeCliError::Failed`], and the message still names the base.
    #[test]
    fn reembed_tells_busy_apart_from_broken() {
        let id = parse_base("global/notes").expect("base id");

        let busy = reembed_outcome(
            &id,
            Err(adi_knowledge::Error::Busy("database is locked".into())),
        )
        .expect_err("busy is still an error");
        assert!(matches!(busy, KnowledgeCliError::Busy(_)), "{busy}");
        assert!(busy.to_string().contains("global/notes"), "{busy}");
        assert!(busy.to_string().contains("database is locked"), "{busy}");

        let broken = reembed_outcome(&id, Err(adi_knowledge::Error::NoSuchBase(id.to_string())))
            .expect_err("a real failure is still an error");
        assert!(matches!(broken, KnowledgeCliError::Failed(_)), "{broken}");
    }

    #[test]
    fn bases_accepts_the_stale_flag() {
        let KnowledgeCommand::Bases { stale, json, .. } = parse(&["bases", "--stale"]) else {
            panic!("expected bases");
        };
        assert!(stale);
        assert!(!json);
    }

    /// ADI-MONO-132: `adi-facts search` already spells this `--top`, and the two search CLIs ought
    /// to agree — `--limit` stays the canonical name here (it is what `list` also uses), with `--top`
    /// accepted alongside it rather than instead of it.
    #[test]
    fn top_is_accepted_as_an_alias_for_limit() {
        let KnowledgeCommand::Search { limit, .. } =
            parse(&["search", "how do I deploy", "--top", "5"])
        else {
            panic!("expected search");
        };
        assert_eq!(limit, 5);
    }

    /// ADI-MONO-140: `--full` is a flag on the result, not a different search — the hits
    /// themselves are untouched, which is what the default-output-unchanged requirement means in
    /// parse terms.
    #[test]
    fn full_is_a_plain_flag_alongside_the_rest() {
        let KnowledgeCommand::Search { full, limit, .. } =
            parse(&["search", "how do I deploy", "--full", "--top", "5"])
        else {
            panic!("expected search");
        };
        assert!(full);
        assert_eq!(limit, 5);

        let KnowledgeCommand::Search { full, .. } = parse(&["search", "how do I deploy"]) else {
            panic!("expected search");
        };
        assert!(!full, "the default stays unchanged without --full");
    }

    /// ADI-MONO-140: `get` takes one id as it always did, or several in one call so a caller
    /// doesn't pay a round trip per note.
    #[test]
    fn get_accepts_one_id_or_several() {
        let KnowledgeCommand::Get { base, ids, .. } = parse(&["get", "global/runbooks", "one"])
        else {
            panic!("expected get");
        };
        assert_eq!(base, "global/runbooks");
        assert_eq!(ids, vec!["one"]);

        let KnowledgeCommand::Get { ids, .. } =
            parse(&["get", "global/runbooks", "one", "two", "three"])
        else {
            panic!("expected get");
        };
        assert_eq!(ids, vec!["one", "two", "three"]);

        assert!(
            Harness::try_parse_from(["knowledge", "get", "global/runbooks"]).is_err(),
            "at least one id is required"
        );
    }

    #[test]
    fn show_and_read_are_accepted_for_get() {
        for verb in ["show", "read"] {
            let KnowledgeCommand::Get { base, ids, json } =
                parse(&[verb, "agent:solver/memory", "one", "two", "--json"])
            else {
                panic!("expected get from `{verb}`");
            };
            assert_eq!(base, "agent:solver/memory");
            assert_eq!(ids, vec!["one", "two"]);
            assert!(json);
        }
    }

    #[test]
    fn clearing_a_notes_tags_is_distinct_from_leaving_them_alone() {
        let KnowledgeCommand::Edit { tags, no_tag, .. } = parse(&["edit", "global/n", "note"])
        else {
            panic!("expected edit");
        };
        assert!(tags.is_empty() && !no_tag, "omitted means unchanged");

        let KnowledgeCommand::Edit {
            no_tag, no_source, ..
        } = parse(&["edit", "global/n", "note", "--no-tag", "--no-source"])
        else {
            panic!("expected edit");
        };
        assert!(no_tag && no_source);
    }

    /// ADI-56: `-b` is the short form of `--body` on `edit`, exactly as it is on `add` — and every
    /// other short form matches across the two as well.
    #[test]
    fn edit_takes_the_same_short_flags_as_add() {
        let KnowledgeCommand::Edit { title, body, .. } = parse(&[
            "edit",
            "global/n",
            "note",
            "-t",
            "New title",
            "-b",
            "New body",
        ]) else {
            panic!("expected edit");
        };
        assert_eq!(title.as_deref(), Some("New title"));
        assert_eq!(body.as_deref(), Some("New body"));
    }

    /// ADI-56: a call naming no field at all parses (every field on `edit` is optional), but must
    /// not be mistaken for an edit that actually changed something.
    #[test]
    fn edit_naming_no_field_is_recognized_as_empty() {
        let KnowledgeCommand::Edit {
            title,
            body,
            tags,
            no_tag,
            source,
            no_source,
            ..
        } = parse(&["edit", "global/n", "note"])
        else {
            panic!("expected edit");
        };
        assert!(edit_names_nothing(
            title.as_deref(),
            body.as_deref(),
            &tags,
            no_tag,
            source.as_deref(),
            no_source
        ));

        // Each way of naming a field on its own takes it out of "nothing to do".
        assert!(!edit_names_nothing(
            Some("t"),
            None,
            &[],
            false,
            None,
            false
        ));
        assert!(!edit_names_nothing(
            None,
            Some("b"),
            &[],
            false,
            None,
            false
        ));
        assert!(!edit_names_nothing(
            None,
            None,
            &["x".to_string()],
            false,
            None,
            false
        ));
        assert!(!edit_names_nothing(None, None, &[], true, None, false));
        assert!(!edit_names_nothing(
            None,
            None,
            &[],
            false,
            Some("s"),
            false
        ));
        assert!(!edit_names_nothing(None, None, &[], false, None, true));
    }

    #[test]
    fn a_base_id_is_parsed_before_anything_touches_the_store() {
        assert!(parse_base("agent:solver/memory").is_ok());
        assert!(
            parse_base("global").is_ok(),
            "a bare scope is its default base"
        );
        assert!(parse_base("team:acme/notes").is_err());
    }

    #[test]
    fn a_scope_filter_takes_at_most_one_level() {
        assert_eq!(scope_filter(false, None, None).expect("none"), None);
        assert_eq!(
            scope_filter(true, None, None).expect("global"),
            Some(Scope::Global)
        );
        assert!(scope_filter(false, Some("acme".into()), Some("solver".into())).is_err());
        assert!(scope_filter(true, Some("acme".into()), None).is_err());
    }

    #[test]
    fn a_setting_without_an_equals_sign_is_refused() {
        assert!(parse_settings(vec!["room".into()]).is_err());
        assert!(parse_settings(vec!["=12".into()]).is_err());
        assert_eq!(
            parse_settings(vec!["url=https://x/y?a=b".into()])
                .expect("settings")
                .get("url")
                .map(String::as_str),
            Some("https://x/y?a=b"),
            "only the first = separates; the value may contain more"
        );
    }

    /// Identity is a flag on the group, not on each subcommand — so it is stated once, before
    /// the verb, and every verb gets it.
    #[test]
    fn the_reader_is_the_owner_unless_the_flags_say_otherwise() {
        // `open` resolves paths and touches no disk; the assertions are all about the reader.
        let store = KnowledgeStore::open();
        let scoped = store.clone().as_reader(
            reader_for(Some("solver".into()), Some("acme".into()), false).expect("reader"),
        );
        assert!(!scoped.reader().admin);
        assert_eq!(scoped.reader().agent.as_deref(), Some("solver"));
        assert_eq!(scoped.reader().project.as_deref(), Some("acme"));

        assert!(store.reader().admin);
    }

    /// `--root` is answered before the flags and before the environment, and that order is the
    /// whole feature — the rule itself is tested in `crate::reader`; this pins that this group
    /// actually applies it to the store it hands the command.
    #[test]
    fn root_is_the_owner_whatever_the_flags_and_the_environment_say() {
        let rooted = reader_store(
            KnowledgeStore::open(),
            Some("solver".into()),
            Some("acme".into()),
            true,
        );
        assert!(rooted.reader().admin);
        assert_eq!(rooted.reader().agent, None, "root is nobody in particular");

        // Without it the same flag scopes the store, which is what makes the flag load-bearing
        // rather than decorative.
        let scoped = reader_store(KnowledgeStore::open(), Some("solver".into()), None, false);
        assert!(!scoped.reader().admin);
        assert_eq!(scoped.reader().agent.as_deref(), Some("solver"));
    }

    #[test]
    fn similarity_subcommands_parse_defaults_and_flags() {
        let KnowledgeCommand::Similar {
            base,
            id,
            bases,
            limit,
            min_score,
            full,
            json,
        } = parse(&[
            "similar",
            "global/ops",
            "restart-panel",
            "--base",
            "global/ops",
            "--min-score",
            "0.6",
            "--top",
            "5",
            "--full",
            "--json",
        ])
        else {
            panic!("expected similar");
        };
        assert_eq!(base, "global/ops");
        assert_eq!(id, "restart-panel");
        assert_eq!(bases, vec!["global/ops"]);
        assert_eq!(limit, 5);
        assert!((min_score - 0.6).abs() < 1e-6);
        assert!(full && json);

        let KnowledgeCommand::Pairs {
            bases,
            min_score,
            limit,
            json,
        } = parse(&["pairs", "--min-score", "0.75", "--limit", "20", "--json"])
        else {
            panic!("expected pairs");
        };
        assert!(bases.is_empty());
        assert!((min_score - 0.75).abs() < 1e-6);
        assert_eq!(limit, 20);
        assert!(json);

        let KnowledgeCommand::Clusters {
            bases,
            min_score,
            max_points,
            json,
        } = parse(&["map", "--base", "global/ops", "--max-points", "150"])
        else {
            panic!("expected clusters via map alias");
        };
        assert_eq!(bases, vec!["global/ops"]);
        assert!((min_score - DEFAULT_MAP_MIN_SCORE).abs() < 1e-6);
        assert_eq!(max_points, 150);
        assert!(!json);
    }
}
