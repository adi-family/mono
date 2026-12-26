// Copyright (c) 2024-2026 With ADI, Inc.
// SPDX-License-Identifier: BUSL-1.1
// See LICENSE file for details

#[cfg(test)]
#[allow(clippy::module_inception)]
mod tests {
    use crate::search::VectorIndex;
    use crate::search::usearch::UsearchIndex;
    use tempfile::tempdir;

    fn create_test_index() -> (UsearchIndex, tempfile::TempDir) {
        let dir = tempdir().unwrap();
        let index = UsearchIndex::open(dir.path()).unwrap();
        (index, dir)
    }

    #[test]
    fn test_index_creation() {
        let (index, _dir) = create_test_index();
        assert_eq!(index.count(), 0);
    }

    #[test]
    fn test_add_vector() {
        let (index, _dir) = create_test_index();

        let vector: Vec<f32> = (0..768).map(|i| i as f32 / 768.0).collect();
        index.add(1, &vector).unwrap();

        assert_eq!(index.count(), 1);
    }

    #[test]
    fn test_add_multiple_vectors() {
        let (index, _dir) = create_test_index();

        for i in 0..10 {
            let vector: Vec<f32> = (0..768).map(|j| (i * j) as f32 / 768.0).collect();
            index.add(i, &vector).unwrap();
        }

        assert_eq!(index.count(), 10);
    }

    #[test]
    fn test_search_single() {
        let (index, _dir) = create_test_index();

        // Add a vector
        let vector: Vec<f32> = (0..768).map(|i| i as f32 / 768.0).collect();
        index.add(42, &vector).unwrap();

        // Search for similar
        let results = index.search(&vector, 1).unwrap();

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].0, 42);
        // Score should be high for identical vector (close to 1.0 for cosine)
        assert!(results[0].1 > 0.9);
    }

    #[test]
    fn test_search_multiple() {
        let (index, _dir) = create_test_index();

        // Add multiple vectors
        for i in 0..100 {
            let vector: Vec<f32> = (0..768).map(|j| ((i + j) % 100) as f32 / 100.0).collect();
            index.add(i, &vector).unwrap();
        }

        // Create query
        let query: Vec<f32> = (0..768).map(|j| j as f32 / 100.0).collect();
        let results = index.search(&query, 10).unwrap();

        assert_eq!(results.len(), 10);
        // Results should be sorted by score (descending)
        for i in 1..results.len() {
            assert!(results[i - 1].1 >= results[i].1);
        }
    }

    #[test]
    fn test_remove_vector() {
        let (index, _dir) = create_test_index();

        let vector: Vec<f32> = (0..768).map(|i| i as f32 / 768.0).collect();
        index.add(1, &vector).unwrap();
        assert_eq!(index.count(), 1);

        index.remove(1).unwrap();
        assert_eq!(index.count(), 0);
        assert_eq!(index.get_vector(1).unwrap(), None);
        assert!(index.search(&vector, 10).unwrap().is_empty());
    }

    #[test]
    fn test_save_and_reload() {
        let dir = tempdir().unwrap();

        // Create and populate index
        {
            let index = UsearchIndex::open(dir.path()).unwrap();
            for i in 0..10 {
                let vector: Vec<f32> = (0..768).map(|j| (i * j) as f32 / 768.0).collect();
                index.add(i, &vector).unwrap();
            }
            index.save().unwrap();
        }

        // Reload and verify
        {
            let index = UsearchIndex::open(dir.path()).unwrap();
            assert_eq!(index.count(), 10);
            let expected: Vec<f32> = (0..768).map(|j| (3 * j) as f32 / 768.0).collect();
            assert_eq!(index.get_vector(3).unwrap(), Some(expected));
        }
    }

    #[test]
    fn reopening_with_different_dimensions_is_rejected() {
        let dir = tempdir().unwrap();
        let index = UsearchIndex::with_config(dir.path(), 4, 16, 200, 100).unwrap();
        index.add(1, &[1.0, 0.0, 0.0, 0.0]).unwrap();
        index.save().unwrap();
        drop(index);

        let result = UsearchIndex::with_config(dir.path(), 8, 16, 200, 100);
        assert!(
            result.is_err(),
            "loading must check the stored vector width"
        );
    }

    /// An empty index is a file of its own kind to usearch, and one `reset` leaves behind for as
    /// long as nothing has been embedded: it has to load, keep its width and take vectors.
    #[test]
    fn reset_leaves_an_empty_file_of_the_new_width_that_can_be_filled() {
        let dir = tempdir().unwrap();
        let index = UsearchIndex::with_config(dir.path(), 4, 16, 200, 100).unwrap();
        index.add(1, &[1.0, 0.0, 0.0, 0.0]).unwrap();
        index.save().unwrap();

        index.reset(8).unwrap();
        assert_eq!((index.dimensions(), index.count()), (8, 0));
        index.add(1, &[1.0; 8]).unwrap();
        drop(index);

        let index = UsearchIndex::open_stored(dir.path(), 4, 16, 200, 100).unwrap();
        assert_eq!((index.dimensions(), index.count()), (8, 0));
        for id in 0..100 {
            index.add(id, &[1.0; 8]).unwrap();
        }
        index.save().unwrap();
        index.reload().unwrap();
        assert_eq!((index.dimensions(), index.count()), (8, 100));
        assert_eq!(index.get_vector(99).unwrap(), Some(vec![1.0; 8]));
        let files = std::fs::read_dir(dir.path()).unwrap().count();
        assert_eq!(files, 1, "a temporary file was left behind");
    }

    #[test]
    fn refresh_loads_what_another_handle_saved_and_drops_nothing_of_its_own() {
        let dir = tempdir().unwrap();
        let open = || UsearchIndex::with_config(dir.path(), 4, 16, 200, 100).unwrap();
        let (writer, reader) = (open(), open());
        assert!(!reader.refresh().unwrap(), "there is no file yet");

        writer.add(1, &[1.0; 4]).unwrap();
        writer.save().unwrap();
        assert!(reader.refresh().unwrap());
        assert_eq!(reader.count(), 1);
        assert!(!reader.refresh().unwrap(), "the file is the same");

        // To the writer its own file is never news: it would lose what it has not saved yet.
        writer.add(2, &[1.0; 4]).unwrap();
        assert!(!writer.refresh().unwrap());
        assert_eq!(writer.count(), 2);
        writer.reset(8).unwrap();
        writer.add(3, &[1.0; 8]).unwrap();
        assert!(!writer.refresh().unwrap());
        assert_eq!(writer.count(), 1);

        assert!(reader.refresh().unwrap());
        assert_eq!((reader.dimensions(), reader.count()), (8, 0));
    }

    #[test]
    fn vectors_can_be_added_beyond_initial_capacity_and_after_reload() {
        let dir = tempdir().unwrap();
        let index = UsearchIndex::with_config(dir.path(), 4, 16, 200, 100).unwrap();
        for id in 0..20_001 {
            index.add(id, &[1.0, id as f32, 0.0, 0.0]).unwrap();
        }
        assert_eq!(index.count(), 20_001);
        index.save().unwrap();
        drop(index);

        let index = UsearchIndex::with_config(dir.path(), 4, 16, 200, 100).unwrap();
        index.add(20_001, &[0.0, 0.0, 1.0, 0.0]).unwrap();
        assert_eq!(index.count(), 20_002);
        assert_eq!(
            index.get_vector(20_001).unwrap(),
            Some(vec![0.0, 0.0, 1.0, 0.0])
        );
    }

    #[test]
    fn test_dimension_mismatch() {
        let (index, _dir) = create_test_index();

        // Try to add wrong dimension vector
        let wrong_vector: Vec<f32> = (0..100).map(|i| i as f32).collect();
        let result = index.add(1, &wrong_vector);

        assert!(result.is_err());
    }

    #[test]
    fn test_search_dimension_mismatch() {
        let (index, _dir) = create_test_index();

        // Add correct vector
        let vector: Vec<f32> = (0..768).map(|i| i as f32 / 768.0).collect();
        index.add(1, &vector).unwrap();

        // Try to search with wrong dimension
        let wrong_query: Vec<f32> = (0..100).map(|i| i as f32).collect();
        let result = index.search(&wrong_query, 1);

        assert!(result.is_err());
    }

    #[test]
    fn test_search_empty_index() {
        let (index, _dir) = create_test_index();

        let query: Vec<f32> = (0..768).map(|i| i as f32 / 768.0).collect();
        let results = index.search(&query, 10).unwrap();

        assert!(results.is_empty());
    }

    #[test]
    fn test_search_limit() {
        let (index, _dir) = create_test_index();

        // Add 100 vectors
        for i in 0..100 {
            let vector: Vec<f32> = (0..768).map(|j| ((i + j) % 100) as f32 / 100.0).collect();
            index.add(i, &vector).unwrap();
        }

        let query: Vec<f32> = (0..768).map(|j| j as f32 / 100.0).collect();

        // Limit to 5
        let results = index.search(&query, 5).unwrap();
        assert!(results.len() <= 5);

        // Limit to 50
        let results = index.search(&query, 50).unwrap();
        assert!(results.len() <= 50);
    }

    #[test]
    fn test_with_custom_config() {
        let dir = tempdir().unwrap();
        let index = UsearchIndex::with_config(
            dir.path(),
            768, // dimensions
            32,  // m
            400, // ef_construction
            200, // ef_search
        )
        .unwrap();

        let vector: Vec<f32> = (0..768).map(|i| i as f32 / 768.0).collect();
        index.add(1, &vector).unwrap();

        let results = index.search(&vector, 1).unwrap();
        assert_eq!(results.len(), 1);
    }

    #[test]
    fn test_is_test_file_heuristics() {
        use crate::search::is_test_file;
        use std::path::Path;

        // Dedicated test files and directories
        assert!(is_test_file(Path::new("crates/foo/src/cache_tests.rs")));
        assert!(is_test_file(Path::new("crates/foo/src/cache_test.rs")));
        assert!(is_test_file(Path::new("crates/foo/src/tests.rs")));
        assert!(is_test_file(Path::new("crates/foo/tests/integration.rs")));
        assert!(is_test_file(Path::new("apps/ui/src/lib/users.test.ts")));
        assert!(is_test_file(Path::new("apps/ui/src/lib/users.spec.tsx")));
        assert!(is_test_file(Path::new("apps/ui/src/__tests__/app.js")));
        assert!(is_test_file(Path::new("py/test_search.py")));
        assert!(is_test_file(Path::new("pkg/handler_test.go")));

        // Regular production files
        assert!(!is_test_file(Path::new("crates/foo/src/lib.rs")));
        assert!(!is_test_file(Path::new("crates/foo/src/ondemand.rs")));
        assert!(!is_test_file(Path::new("crates/foo/src/test_helpers.rs")));
        assert!(!is_test_file(Path::new("apps/ui/src/lib/users.ts")));
    }

    #[test]
    fn test_semantic_search_excludes_tests_by_default_and_uses_embed_query() {
        use crate::embed::Embedder;
        use crate::search::{SearchOptions, search_with_options};
        use crate::storage::{Storage, sqlite::SqliteStorage};
        use crate::types::{
            File, FileId, Language, Location, Symbol, SymbolId, SymbolKind, Visibility,
        };
        use std::path::PathBuf;
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Debug, Default)]
        struct QuerySpyEmbedder {
            doc_calls: AtomicUsize,
            query_calls: AtomicUsize,
        }

        impl Embedder for QuerySpyEmbedder {
            fn embed(&self, texts: &[&str]) -> crate::embed::Result<Vec<Vec<f32>>> {
                self.doc_calls.fetch_add(1, Ordering::SeqCst);
                Ok(texts.iter().map(|_| vec![1.0, 0.0]).collect())
            }

            fn embed_query(&self, _query: &str) -> crate::embed::Result<Vec<f32>> {
                self.query_calls.fetch_add(1, Ordering::SeqCst);
                Ok(vec![1.0, 0.0])
            }

            fn dimensions(&self) -> u32 {
                2
            }

            fn model_name(&self) -> &'static str {
                "spy"
            }
        }

        let dir = tempdir().unwrap();
        let storage: Arc<dyn Storage> =
            Arc::new(SqliteStorage::open(&dir.path().join("index.db")).unwrap());
        let index: Arc<dyn VectorIndex> =
            Arc::new(UsearchIndex::with_config(dir.path(), 2, 16, 64, 32).unwrap());

        let prod_file = storage
            .insert_file(&File {
                id: FileId(0),
                path: PathBuf::from("src/lib.rs"),
                language: Language::Rust,
                hash: "a".into(),
                size: 100,
                description: None,
            })
            .unwrap();
        let test_file = storage
            .insert_file(&File {
                id: FileId(0),
                path: PathBuf::from("src/lib_tests.rs"),
                language: Language::Rust,
                hash: "b".into(),
                size: 100,
                description: None,
            })
            .unwrap();

        let make_sym = |name: &str,
                        kind: SymbolKind,
                        file_id: FileId,
                        file_path: &str,
                        parent_id: Option<SymbolId>| Symbol {
            id: SymbolId(0),
            name: name.into(),
            kind,
            file_id,
            file_path: PathBuf::from(file_path),
            location: Location::new(1, 0, 5, 0, 0, 10),
            parent_id,
            signature: None,
            description: None,
            doc_comment: None,
            visibility: Visibility::Public,
            is_entry_point: false,
            structure: None,
        };

        let prod_id = storage
            .insert_symbol(&make_sym(
                "handle_request",
                SymbolKind::Function,
                prod_file,
                "src/lib.rs",
                None,
            ))
            .unwrap();
        let mod_tests_id = storage
            .insert_symbol(&make_sym(
                "tests",
                SymbolKind::Module,
                prod_file,
                "src/lib.rs",
                None,
            ))
            .unwrap();
        let inline_test_id = storage
            .insert_symbol(&make_sym(
                "checks_request",
                SymbolKind::Function,
                prod_file,
                "src/lib.rs",
                Some(mod_tests_id),
            ))
            .unwrap();
        let dedicated_test_id = storage
            .insert_symbol(&make_sym(
                "verifies_request",
                SymbolKind::Function,
                test_file,
                "src/lib_tests.rs",
                None,
            ))
            .unwrap();

        for id in [prod_id, mod_tests_id, inline_test_id, dedicated_test_id] {
            index.add(id.0, &[1.0, 0.0]).unwrap();
        }

        let embedder = Arc::new(QuerySpyEmbedder::default());
        let rt = tokio::runtime::Runtime::new().unwrap();

        // Default: exclude_tests = true -> only production symbol returned.
        let filtered = rt
            .block_on(search_with_options(
                "request handler",
                SearchOptions::new(10),
                storage.clone(),
                embedder.clone(),
                index.clone(),
            ))
            .unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].symbol.id, prod_id);
        assert_eq!(embedder.query_calls.load(Ordering::SeqCst), 1);
        assert_eq!(embedder.doc_calls.load(Ordering::SeqCst), 0);

        // Opt-in: exclude_tests = false -> all 4 symbols returned.
        let unfiltered = rt
            .block_on(search_with_options(
                "request handler",
                SearchOptions {
                    limit: 10,
                    exclude_tests: false,
                    exclude_imports: true,
                },
                storage,
                embedder,
                index,
            ))
            .unwrap();
        assert_eq!(unfiltered.len(), 4);
    }

    #[test]
    fn a_definition_is_found_behind_more_imports_than_one_fetch_holds() {
        use crate::embed::Embedder;
        use crate::search::{SearchOptions, search_symbols, search_with_options};
        use crate::storage::{Storage, sqlite::SqliteStorage};
        use crate::types::{
            File, FileId, Language, Location, Symbol, SymbolId, SymbolKind, Visibility,
        };
        use std::path::PathBuf;
        use std::sync::Arc;

        #[derive(Debug)]
        struct FixedEmbedder;

        impl Embedder for FixedEmbedder {
            fn embed(&self, texts: &[&str]) -> crate::embed::Result<Vec<Vec<f32>>> {
                Ok(texts.iter().map(|_| vec![1.0, 0.0]).collect())
            }

            fn dimensions(&self) -> u32 {
                2
            }

            fn model_name(&self) -> &'static str {
                "fixed"
            }
        }

        let dir = tempdir().unwrap();
        let storage: Arc<dyn Storage> =
            Arc::new(SqliteStorage::open(&dir.path().join("index.db")).unwrap());
        let index: Arc<dyn VectorIndex> =
            Arc::new(UsearchIndex::with_config(dir.path(), 2, 16, 64, 256).unwrap());
        let file_id = storage
            .insert_file(&File {
                id: FileId(0),
                path: PathBuf::from("src/Avatar.tsx"),
                language: Language::TypeScript,
                hash: "a".into(),
                size: 100,
                description: None,
            })
            .unwrap();
        let insert = |kind: SymbolKind, vector: [f32; 2]| {
            let id = storage
                .insert_symbol(&Symbol {
                    id: SymbolId(0),
                    name: "Avatar".into(),
                    kind,
                    file_id,
                    file_path: PathBuf::from("src/Avatar.tsx"),
                    location: Location::new(1, 0, 5, 0, 0, 10),
                    parent_id: None,
                    signature: None,
                    description: None,
                    doc_comment: None,
                    visibility: Visibility::Public,
                    is_entry_point: false,
                    structure: None,
                })
                .unwrap();
            index.add(id.0, &vector).unwrap();
            id
        };

        // One result is asked for, so the first fetch holds 21: all of them imports, which sit
        // nearer the query than the definition does.
        for _ in 0..60 {
            insert(SymbolKind::Import, [1.0, 0.0]);
        }
        let definition = insert(SymbolKind::Function, [1.0, 0.5]);

        let rt = tokio::runtime::Runtime::new().unwrap();
        let search = |options: SearchOptions| {
            rt.block_on(search_with_options(
                "avatar",
                options,
                storage.clone(),
                Arc::new(FixedEmbedder),
                index.clone(),
            ))
            .unwrap()
        };

        let found = search(SearchOptions::new(1));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].symbol.id, definition);

        let with_imports = search(SearchOptions {
            exclude_imports: false,
            ..SearchOptions::new(1)
        });
        assert_eq!(with_imports[0].symbol.kind, SymbolKind::Import);

        let by_name = rt
            .block_on(search_symbols("Avatar", 5, storage.clone()))
            .unwrap();
        assert_eq!(by_name[0].id, definition);
        assert_eq!(by_name.len(), 5);
    }
}
