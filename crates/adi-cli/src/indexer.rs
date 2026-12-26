//! The `indexer` command group: parse a project into an index of its symbols, then ask that
//! index questions — by meaning, by name, by path, or as a tree.
//!
//! Every subcommand works on one project directory: `--path` if given, the current directory
//! otherwise. The index lives in that directory's `.adi/tree`.
//!
//! Unlike the rest of this CLI, the group does not go through the [`Adi`](adi_core::Adi) facade
//! — an index is per-project state under the project itself, not platform state under
//! `~/.adi/mono`, and nothing else in the platform reads it.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use adi_indexer::embed::{Embedder, NoEmbedder};
use adi_indexer::{FileErrorKind, IndexProgress, Indexer, SearchOptions, Symbol, SymbolNode};
use clap::Subcommand;

use crate::format::print_json;

#[derive(Debug, Subcommand)]
pub(crate) enum IndexerCommand {
    /// Index a project: parse every supported file, store its symbols and references, and embed
    /// them for semantic search. Re-running only re-does what changed.
    Index {
        #[arg(long)]
        path: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Semantic search: rank indexed symbols by what the query means, not how it is spelled.
    Search {
        query: String,
        #[arg(long, default_value_t = 10)]
        limit: usize,
        /// Exclude unit test files, `mod tests`, and symbols inside test modules (default: true).
        /// Pass `--exclude-tests=false` or `--include-tests` to include them.
        #[arg(
            long = "exclude-tests",
            default_value_t = true,
            default_missing_value = "true",
            num_args = 0..=1,
            require_equals = true,
            action = clap::ArgAction::Set,
        )]
        exclude_tests: bool,
        /// Include unit test files and test modules in results (shorthand for
        /// `--exclude-tests=false`).
        #[arg(long = "include-tests")]
        include_tests: bool,
        /// Include import/use statements in results. They are left out by default: a widely used
        /// name is imported in more places than any ranking has room for.
        #[arg(long = "include-imports")]
        include_imports: bool,
        #[arg(long)]
        path: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Search symbol names and doc comments (full-text).
    Symbols {
        query: String,
        #[arg(long, default_value_t = 20)]
        limit: usize,
        #[arg(long)]
        path: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Search indexed file paths.
    Files {
        query: String,
        #[arg(long, default_value_t = 20)]
        limit: usize,
        #[arg(long)]
        path: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Find symbols like a given one — by what the code means, or with `--structural`, by what
    /// its syntax looks like once the names are stripped out.
    Similar {
        /// Name of the symbol to match against. If several symbols share it, the largest is
        /// used and the choice is reported.
        symbol: String,
        #[arg(long, default_value_t = 10)]
        limit: usize,
        /// Match on syntax shape rather than meaning.
        #[arg(long)]
        structural: bool,
        /// With `--structural`: how many bits of the 64-bit shape fingerprint may differ.
        /// Unrelated code sits near 32.
        #[arg(long, default_value_t = 6)]
        distance: u32,
        #[arg(long)]
        path: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Report duplicated code: groups of symbols with the same syntax shape, names and literal
    /// values ignored.
    Clones {
        /// Smallest symbol to consider, in parse-tree nodes. Below roughly 40 every codebase
        /// has thousands of accessors that share a shape and mean nothing by it.
        #[arg(long, default_value_t = 40)]
        min_nodes: u32,
        /// Also group symbols that are merely *close* in shape, within this many bits — the
        /// copies that have since drifted. 0 keeps the report to exact matches only.
        #[arg(long, default_value_t = 0)]
        distance: u32,
        /// Include containers — modules, classes, traits. Off by default: a container's shape
        /// is its children's concatenated, so it repeats what they already said and, being the
        /// largest symbol around, says it first.
        #[arg(long)]
        all_kinds: bool,
        #[arg(long, default_value_t = 20)]
        limit: usize,
        #[arg(long)]
        path: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Show what is in the index: file and symbol counts, and the embedding model behind them.
    Status {
        #[arg(long)]
        path: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Print the indexed symbol tree, file by file.
    Tree {
        #[arg(long)]
        path: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// List the languages this build can parse. Grammars are compiled in (see adi-indexer's
    /// `lang-*` features), so this is a property of the binary, not of the machine.
    Languages {
        #[arg(long)]
        json: bool,
    },
    /// Help written for a language model rather than for a person. Bare `llm` prints it too.
    Llm(crate::llm_help::LlmHelp),
}

/// Dispatch an `indexer` subcommand.
///
/// Opening an index loads the embedding model, which is slow enough to be worth doing once and
/// blocking on — so each arm builds the runtime it needs rather than `main` wrapping everything.
pub(crate) fn run_indexer(command: IndexerCommand) -> Result<(), String> {
    match command {
        IndexerCommand::Llm(_) => unreachable!("`llm` is answered in main"),
        IndexerCommand::Languages { json } => {
            languages(json);
            Ok(())
        }
        IndexerCommand::Index { path, json } => index(path.as_deref(), json),
        IndexerCommand::Search {
            query,
            limit,
            exclude_tests,
            include_tests,
            include_imports,
            path,
            json,
        } => search(
            &query,
            SearchOptions {
                limit,
                exclude_tests: exclude_tests && !include_tests,
                exclude_imports: !include_imports,
            },
            path.as_deref(),
            json,
        ),
        IndexerCommand::Symbols {
            query,
            limit,
            path,
            json,
        } => symbols(&query, limit, path.as_deref(), json),
        IndexerCommand::Files {
            query,
            limit,
            path,
            json,
        } => files(&query, limit, path.as_deref(), json),
        IndexerCommand::Similar {
            symbol,
            limit,
            structural,
            distance,
            path,
            json,
        } => similar(&symbol, limit, structural, distance, path.as_deref(), json),
        IndexerCommand::Clones {
            min_nodes,
            distance,
            all_kinds,
            limit,
            path,
            json,
        } => clones(min_nodes, distance, all_kinds, limit, path.as_deref(), json),
        IndexerCommand::Status { path, json } => status(path.as_deref(), json),
        IndexerCommand::Tree { path, json } => tree(path.as_deref(), json),
    }
}

fn languages(json: bool) {
    let languages: Vec<&str> = adi_indexer::lang::supported()
        .iter()
        .map(adi_indexer::Language::as_str)
        .collect();

    if json {
        print_json(&languages);
    } else {
        for language in languages {
            println!("{language}");
        }
    }
}

fn index(path: Option<&Path>, json: bool) -> Result<(), String> {
    let (embedder, unresolved) = resolve_embedder();
    let indexer = open_with(path, embedder)?;
    if let Some(error) = unresolved {
        let status = indexer
            .status()
            .map_err(|e| format!("status failed: {e}"))?;
        // The other run goes on storing vectors until this one gets its turn.
        let vectors = (!indexer.opened_during_run()).then(|| indexer.vector_count());
        refuse_to_drop_vectors(vectors, &status.embedding_model, &error)?;
        report_text_only(&error);
    }
    let progress = block_on(indexer.index()).map_err(|e| format!("indexing failed: {e}"))?;

    if json {
        print_json(&progress);
    } else {
        print_progress(&progress);
    }
    require_complete(&progress)
}

fn print_progress(progress: &IndexProgress) {
    println!("{}", headline(progress));

    let (not_tried, mut errors): (Vec<_>, Vec<_>) = progress
        .errors
        .iter()
        .partition(|e| e.kind == FileErrorKind::NotTried);
    // Ten files that are not text must not push the reason for a failed run off the list.
    errors.sort_by_key(|e| e.kind == FileErrorKind::Unindexable);
    if !errors.is_empty() {
        println!("{} error(s):", errors.len());
        for e in errors.iter().take(10) {
            println!("  - {e}");
        }
        if errors.len() > 10 {
            println!("  ... and {} more", errors.len() - 10);
        }
    }
    if !not_tried.is_empty() {
        println!(
            "{} file(s) not tried: the embedding backend kept failing",
            not_tried.len()
        );
    }
}

fn headline(progress: &IndexProgress) -> String {
    let failed = match progress.errors.len() {
        0 => String::new(),
        failed => format!("{failed} failed, "),
    };
    format!(
        "Indexed {} / {} files, {failed}{} symbols",
        progress.files_processed, progress.files_total, progress.symbols_indexed
    )
}

/// Fail an `index` run that left out files another run may store: agents and scripts go by the
/// exit status, and an index with holes answers their queries as readily as a whole one.
///
/// A file no run can index is only listed, or a project that has one would fail every time.
fn require_complete(progress: &IndexProgress) -> Result<(), String> {
    let count = |kind| progress.errors.iter().filter(|e| e.kind == kind).count();
    let not_tried = count(FileErrorKind::NotTried);
    let missing = count(FileErrorKind::Failed) + not_tried;
    if missing == 0 {
        return Ok(());
    }
    let because = match not_tried {
        0 => String::new(),
        n => format!(", {n} of them not tried because the embedding backend kept failing"),
    };
    Err(format!(
        "the index is incomplete: {missing} of {} file(s) could not be indexed{because}; what was \
         indexed is kept, run `adi-mono indexer index` again for the rest",
        progress.files_total
    ))
}

fn search(
    query: &str,
    options: SearchOptions,
    path: Option<&Path>,
    json: bool,
) -> Result<(), String> {
    let indexer = open(path)?;
    let results = block_on(indexer.search_with_options(query, options))
        .map_err(|e| format!("search failed: {e}"))?;

    if json {
        print_json(&results);
        return Ok(());
    }
    if results.is_empty() {
        println!("No results found.");
        return Ok(());
    }

    println!("{} result(s):", results.len());
    for r in &results {
        let s = &r.symbol;
        println!(
            "  {:.3}  {} {} ({}:{})",
            r.score,
            s.kind.as_str(),
            s.name,
            s.file_path.display(),
            s.location.start_line
        );
        if let Some(sig) = &s.signature {
            println!("        {sig}");
        }
    }
    Ok(())
}

fn symbols(query: &str, limit: usize, path: Option<&Path>, json: bool) -> Result<(), String> {
    let indexer = open(path)?;
    let symbols = block_on(indexer.search_symbols(query, limit))
        .map_err(|e| format!("symbol search failed: {e}"))?;

    if json {
        print_json(&symbols);
        return Ok(());
    }
    if symbols.is_empty() {
        println!("No symbols found.");
        return Ok(());
    }

    println!("{} symbol(s):", symbols.len());
    for s in &symbols {
        println!(
            "  {} {} ({}:{})",
            s.kind.as_str(),
            s.name,
            s.file_path.display(),
            s.location.start_line
        );
    }
    Ok(())
}

fn files(query: &str, limit: usize, path: Option<&Path>, json: bool) -> Result<(), String> {
    let indexer = open(path)?;
    let files = block_on(indexer.search_files(query, limit))
        .map_err(|e| format!("file search failed: {e}"))?;

    if json {
        print_json(&files);
        return Ok(());
    }
    if files.is_empty() {
        println!("No files found.");
        return Ok(());
    }

    println!("{} file(s):", files.len());
    for f in &files {
        println!("  {} [{}]", f.path.display(), f.language.as_str());
    }
    Ok(())
}

fn similar(
    symbol: &str,
    limit: usize,
    structural: bool,
    distance: u32,
    path: Option<&Path>,
    json: bool,
) -> Result<(), String> {
    let indexer = open(path)?;
    let target = resolve_symbol(&indexer, symbol)?;

    if structural {
        let matches = indexer
            .similar_structure(target.id, distance, limit)
            .map_err(|e| format!("structural search failed: {e}"))?;

        if json {
            print_json(&matches);
            return Ok(());
        }
        if matches.is_empty() {
            println!("Nothing within {distance} bits of {symbol}.");
            return Ok(());
        }

        println!("{} match(es) by shape:", matches.len());
        for (row, bits) in &matches {
            println!(
                "  {bits:>2} bits  {} {} ({}:{})",
                row.kind.as_str(),
                row.name,
                row.file_path.display(),
                row.start_line
            );
        }
        return Ok(());
    }

    let results = indexer
        .similar(target.id, limit)
        .map_err(|e| format!("similarity search failed: {e}"))?;

    if json {
        print_json(&results);
        return Ok(());
    }
    if results.is_empty() {
        println!(
            "No neighbours for {symbol} — it has no embedding (a build without the candle \
             feature stores none)."
        );
        return Ok(());
    }

    println!("{} match(es) by meaning:", results.len());
    for r in &results {
        let s = &r.symbol;
        println!(
            "  {:.3}  {} {} ({}:{})",
            r.score,
            s.kind.as_str(),
            s.name,
            s.file_path.display(),
            s.location.start_line
        );
    }
    Ok(())
}

fn clones(
    min_nodes: u32,
    distance: u32,
    all_kinds: bool,
    limit: usize,
    path: Option<&Path>,
    json: bool,
) -> Result<(), String> {
    let indexer = open(path)?;

    let groups = if distance == 0 {
        indexer.clones(min_nodes, all_kinds)
    } else {
        indexer.near_clones(min_nodes, distance, all_kinds)
    }
    .map_err(|e| format!("clone detection failed: {e}"))?;

    let total = groups.len();
    let shown: Vec<_> = groups.into_iter().take(limit).collect();

    if json {
        print_json(&shown);
        return Ok(());
    }
    if shown.is_empty() {
        println!("No duplicated symbols of at least {min_nodes} nodes.");
        return Ok(());
    }

    let duplicated: usize = shown.iter().map(|g| g.members.len()).sum();
    println!(
        "{total} group(s), {duplicated} symbols{}:",
        if total > shown.len() {
            format!(" (showing {})", shown.len())
        } else {
            String::new()
        }
    );
    for group in &shown {
        let head = &group.members[0];
        let drift = if group.distance == 0 {
            String::new()
        } else {
            format!(", up to {} bits apart", group.distance)
        };
        println!(
            "\n  {} copies, ~{} lines, {} nodes{drift}:",
            group.members.len(),
            head.line_count(),
            head.structure.node_count
        );
        for member in &group.members {
            println!(
                "    {} {} ({}:{})",
                member.kind.as_str(),
                member.name,
                member.file_path.display(),
                member.start_line
            );
        }
    }
    Ok(())
}

/// The symbol a name refers to.
///
/// A name can be held by several symbols — an overload, a trait method implemented twice, a
/// helper repeated per module. The largest wins, because that is the one a question about
/// duplication or similarity is nearly always about, and the choice is printed so it can be
/// seen and overridden.
fn resolve_symbol(indexer: &Indexer, name: &str) -> Result<Symbol, String> {
    let mut matches = indexer
        .find_symbols_by_name(name)
        .map_err(|e| format!("symbol lookup failed: {e}"))?;

    // Analyzers qualify a method with its type — `row_to_symbol` is stored as
    // `SqliteStorage::row_to_symbol` — but nobody types it that way. Fall back to matching the
    // last component, which is what the name on the screen looks like.
    if matches.is_empty() {
        let suffix = format!("::{name}");
        matches = block_on(indexer.search_symbols(name, 200))
            .map_err(|e| format!("symbol lookup failed: {e}"))?
            .into_iter()
            .filter(|s| s.name.ends_with(&suffix))
            .collect();
    }

    if matches.is_empty() {
        return Err(format!("no indexed symbol named {name}"));
    }

    matches.sort_by_key(|s| {
        std::cmp::Reverse(s.location.end_line.saturating_sub(s.location.start_line))
    });
    if matches.len() > 1 {
        let chosen = &matches[0];
        println!(
            "{} symbols named {name}; using {}:{}",
            matches.len(),
            chosen.file_path.display(),
            chosen.location.start_line
        );
    }
    Ok(matches.remove(0))
}

fn status(path: Option<&Path>, json: bool) -> Result<(), String> {
    let indexer = open(path)?;
    let status = indexer
        .status()
        .map_err(|e| format!("status failed: {e}"))?;

    if json {
        print_json(&status);
        return Ok(());
    }

    println!("Files:      {}", status.indexed_files);
    println!("Symbols:    {}", status.indexed_symbols);
    println!("Vectors:    {}", indexer.vector_count());
    println!("Model:      {}", status.embedding_model);
    println!("Dimensions: {}", status.embedding_dimensions);
    println!("Storage:    {} bytes", status.storage_size_bytes);
    Ok(())
}

fn tree(path: Option<&Path>, json: bool) -> Result<(), String> {
    let indexer = open(path)?;
    let tree = indexer
        .get_tree()
        .map_err(|e| format!("tree failed: {e}"))?;

    if json {
        print_json(&tree);
        return Ok(());
    }
    if tree.files.is_empty() {
        println!("No indexed files.");
        return Ok(());
    }

    println!("{} file(s):", tree.files.len());
    for f in &tree.files {
        println!("{} [{}]", f.path.display(), f.language.as_str());
        for s in &f.symbols {
            print_node(s, 1);
        }
    }
    Ok(())
}

/// Refuse an `index` run that would go on without its embedding backend at the cost of the
/// `vectors` the index holds, or may hold: `None` while another process is indexing.
///
/// To the indexer a run without an embedder is a change of model like any other, so it drops what
/// the `model` on record made. An index that has no vectors loses nothing by it, and one that is
/// text only already is not changing its model.
fn refuse_to_drop_vectors(
    vectors: Option<usize>,
    model: &str,
    error: &adi_embeddings::Error,
) -> Result<(), String> {
    let Some(vectors) = vectors else {
        return Err(format!(
            "embedding backend registry: {error} — not indexing, because another process is \
             indexing this project, and a run without a backend would drop any vectors it stores; \
             try again when it is done"
        ));
    };
    if vectors == 0 || model == NoEmbedder.model_name() {
        return Ok(());
    }
    Err(format!(
        "embedding backend registry: {error} — not indexing, because without a backend the run \
         would drop the {vectors} vector(s) in the index; assign a backend that works, or delete \
         the project's `.adi/tree` to index it for text search only"
    ))
}

/// Open the index for `path`, or for the current directory when none was given.
fn open(path: Option<&Path>) -> Result<Indexer, String> {
    let (embedder, unresolved) = resolve_embedder();
    if let Some(error) = unresolved {
        report_text_only(&error);
    }
    let indexer = open_with(path, embedder)?;
    let incomplete = indexer.status().is_ok_and(|status| status.incomplete);
    if let Some(gap) = known_gap(indexer.opened_during_run(), incomplete) {
        eprintln!("{gap}");
    }
    Ok(indexer)
}

/// Why this index may lack code that is in the project, if there is a reason. A query looks the
/// same either way, and whoever gets no result would take it that there is no such code.
fn known_gap(opened_during_run: bool, incomplete: bool) -> Option<&'static str> {
    if opened_during_run {
        Some("another process is indexing this project — results may be partial")
    } else if incomplete {
        Some(
            "the last indexing run did not store every file — results may be partial; run \
             `adi-mono indexer index` to finish it",
        )
    } else {
        None
    }
}

fn open_with(path: Option<&Path>, embedder: Arc<dyn Embedder>) -> Result<Indexer, String> {
    let project = match path {
        Some(p) => p.to_path_buf(),
        None => std::env::current_dir().map_err(|e| format!("no current directory: {e}"))?,
    };

    block_on(Indexer::open_with_embedder(&project, embedder))
        .map_err(|e| format!("could not open the index: {e}"))
}

/// The indexer's embedder, resolved through the embedding-backend registry.
///
/// `adi-embeddings` depends on `adi-indexer` for the `Embedder` trait, so `adi-indexer` itself
/// cannot reach the registry without a cycle — this is where that resolution happens instead,
/// for the one production caller of the indexing entry point.
///
/// A backend that cannot be had (the assignment was cleared, or names `candle` and this binary has
/// no `candle` feature) degrades to [`NoEmbedder`], exactly what `Indexer::open` built by hand
/// before this crate resolved through the registry: indexing and FTS search still work, semantic
/// search reports there is nothing to search. The error comes back beside it, for the one command
/// that must not always settle for that: see [`refuse_to_drop_vectors`].
fn resolve_embedder() -> (Arc<dyn Embedder>, Option<adi_embeddings::Error>) {
    match adi_embeddings::resolve(
        &adi_config::Config::open(),
        adi_embeddings::CONSUMER_INDEXER,
    ) {
        Ok(embedder) => (embedder, None),
        Err(e) => (Arc::new(NoEmbedder), Some(e)),
    }
}

fn report_text_only(error: &adi_embeddings::Error) {
    eprintln!("embedding backend registry: {error} — indexing without semantic search");
}

/// Every entry point here does one bounded piece of work and then exits, so each builds its own
/// runtime instead of `main` holding one open for subcommands that never touch it.
fn block_on<T>(future: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime")
        .block_on(future)
}

fn print_node(node: &SymbolNode, depth: usize) {
    println!("{}{} {}", "  ".repeat(depth), node.kind.as_str(), node.name);
    for child in &node.children {
        print_node(child, depth + 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser as _;

    /// Parse an argv fragment the way `adi-mono indexer …` would reach this group.
    #[derive(Debug, clap::Parser)]
    struct Harness {
        #[command(subcommand)]
        command: IndexerCommand,
    }

    fn parse(args: &[&str]) -> IndexerCommand {
        Harness::try_parse_from(std::iter::once("indexer").chain(args.iter().copied()))
            .expect("parses")
            .command
    }

    #[test]
    fn search_takes_a_query_and_defaults_its_limit() {
        match parse(&["search", "retry failed uploads"]) {
            IndexerCommand::Search {
                query,
                limit,
                exclude_tests,
                include_tests,
                include_imports,
                ..
            } => {
                assert_eq!(query, "retry failed uploads");
                assert_eq!(limit, 10);
                assert!(exclude_tests);
                assert!(!include_tests);
                assert!(!include_imports);
            }
            other => panic!("got {other:?}"),
        }
    }

    #[test]
    fn search_exclude_tests_flag_accepts_default_override_and_include_tests() {
        match parse(&["search", "--exclude-tests", "retry failed uploads"]) {
            IndexerCommand::Search {
                query,
                exclude_tests,
                ..
            } => {
                assert_eq!(query, "retry failed uploads");
                assert!(exclude_tests);
            }
            other => panic!("got {other:?}"),
        }

        match parse(&["search", "--exclude-tests=false", "retry failed uploads"]) {
            IndexerCommand::Search {
                query,
                exclude_tests,
                ..
            } => {
                assert_eq!(query, "retry failed uploads");
                assert!(!exclude_tests);
            }
            other => panic!("got {other:?}"),
        }

        match parse(&["search", "--include-tests", "retry failed uploads"]) {
            IndexerCommand::Search {
                query,
                include_tests,
                ..
            } => {
                assert_eq!(query, "retry failed uploads");
                assert!(include_tests);
            }
            other => panic!("got {other:?}"),
        }
    }

    #[test]
    fn a_query_is_required() {
        assert!(Harness::try_parse_from(["indexer", "search"]).is_err());
    }

    #[test]
    fn the_project_defaults_to_the_current_directory() {
        match parse(&["status"]) {
            IndexerCommand::Status { path, .. } => assert!(path.is_none()),
            other => panic!("got {other:?}"),
        }

        match parse(&["status", "--path", "/tmp/project"]) {
            IndexerCommand::Status { path, .. } => {
                assert_eq!(path, Some(PathBuf::from("/tmp/project")));
            }
            other => panic!("got {other:?}"),
        }
    }

    #[test]
    fn an_index_run_without_its_backend_is_refused_only_over_vectors_it_would_drop() {
        let error = adi_embeddings::Error::Unassigned("indexer".into());

        let refusal = refuse_to_drop_vectors(Some(3), "jina", &error)
            .expect_err("the run would have dropped the vectors jina made");
        assert!(refusal.contains(&error.to_string()), "{refusal}");
        assert!(refusal.contains("3 vector(s)"), "{refusal}");

        // Never indexed, or only by a backend that did not answer: both report a model.
        assert_eq!(refuse_to_drop_vectors(Some(0), "jina", &error), Ok(()));
        assert_eq!(refuse_to_drop_vectors(Some(0), "none", &error), Ok(()));
        // Text only already. An older build kept the vectors of files it failed to read then.
        assert_eq!(refuse_to_drop_vectors(Some(3), "none", &error), Ok(()));

        // A run that has just begun has not put its own model on record yet.
        let refusal = refuse_to_drop_vectors(None, "none", &error)
            .expect_err("the other run may be storing vectors");
        assert!(refusal.contains(&error.to_string()), "{refusal}");
        assert!(refusal.contains("another process"), "{refusal}");
    }

    #[test]
    fn a_reader_is_told_about_missing_files_and_what_to_do_about_them() {
        assert_eq!(known_gap(false, false), None);
        let unfinished = known_gap(false, true).expect("files are missing");
        assert!(unfinished.contains("`adi-mono indexer index`"));
        // The run that is on is already seeing to them.
        for incomplete in [false, true] {
            let running = known_gap(true, incomplete).expect("files may be missing");
            assert!(running.starts_with("another process"), "{running}");
        }
    }

    #[test]
    fn an_index_run_fails_when_it_left_out_files_another_run_may_store() {
        use FileErrorKind::{Failed, NotTried, Unindexable};
        let run = |errors: &[FileErrorKind]| IndexProgress {
            files_processed: 20 - errors.len() as u64,
            files_total: 20,
            symbols_indexed: 7,
            errors: errors
                .iter()
                .map(|&kind| adi_indexer::FileError {
                    path: "a.rs".into(),
                    kind,
                    message: "why".into(),
                })
                .collect(),
        };

        let whole = run(&[]);
        assert_eq!(headline(&whole), "Indexed 20 / 20 files, 7 symbols");
        assert_eq!(require_complete(&whole), Ok(()));

        let not_text = run(&[Unindexable]);
        assert_eq!(
            headline(&not_text),
            "Indexed 19 / 20 files, 1 failed, 7 symbols"
        );
        assert_eq!(require_complete(&not_text), Ok(()));

        let busy = require_complete(&run(&[Unindexable, Failed])).expect_err("a hole");
        assert!(busy.contains("1 of 20 file(s)"), "{busy}");
        assert!(!busy.contains("not tried"), "{busy}");

        let down = require_complete(&run(&[Failed, NotTried, NotTried])).expect_err("holes");
        assert!(down.contains("3 of 20 file(s)"), "{down}");
        assert!(down.contains("2 of them not tried"), "{down}");

        assert_eq!(
            serde_json::to_value(&run(&[NotTried]).errors[0]).expect("serializes"),
            serde_json::json!({"path": "a.rs", "kind": "not_tried", "message": "why"})
        );
    }

    #[test]
    fn languages_reports_what_this_build_carries() {
        // The list is fixed at compile time, so it can be asserted without an index.
        let languages = adi_indexer::lang::supported();
        assert!(!languages.is_empty(), "a default build parses something");
        assert!(languages.iter().any(|l| l.as_str() == "rust"));
    }
}
