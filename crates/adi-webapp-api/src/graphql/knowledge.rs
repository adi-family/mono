//! GraphQL types, queries, and mutations for Knowledge bases and notes.

use async_graphql::{Context, InputObject, Object, SimpleObject};

use crate::handlers::{
    add_knowledge_note, create_knowledge_base, edit_knowledge_note, knowledge, knowledge_note,
    knowledge_notes, knowledge_similarity_map, reembed_knowledge, remove_knowledge_base,
    remove_knowledge_note, search_knowledge, similar_knowledge_notes, similar_knowledge_pairs,
};
use crate::types::{
    KnowledgeBaseDto, KnowledgeBaseRef, KnowledgeHitDto, KnowledgeNoteDto, KnowledgeNoteRef,
    KnowledgeNotes, KnowledgeProviderDto, KnowledgeReembed, KnowledgeResults, KnowledgeSaved,
    KnowledgeSearch, KnowledgeSimilarPairDto, KnowledgeSimilarPairsRequest,
    KnowledgeSimilarPairsResponse, KnowledgeSimilarRequest, KnowledgeSimilarResponse,
    KnowledgeSimilarityEdgeDto, KnowledgeSimilarityMapRequest, KnowledgeSimilarityMapResponse,
    KnowledgeSimilarityPointDto, KnowledgeState, NewKnowledgeBase, NewKnowledgeNote,
};

use super::{app_ctx, decode_handler, run_blocking};

/// One knowledge base with its counts and metadata.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeBase")]
pub struct KnowledgeBaseGql {
    pub id: String,
    pub level: String,
    pub owner: Option<String>,
    pub name: String,
    pub provider: String,
    pub description: Option<String>,
    pub memory: bool,
    pub notes: usize,
    pub embedded: usize,
    pub stale: usize,
    pub error: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

impl From<KnowledgeBaseDto> for KnowledgeBaseGql {
    fn from(b: KnowledgeBaseDto) -> Self {
        Self {
            id: b.id,
            level: b.level,
            owner: b.owner,
            name: b.name,
            provider: b.provider,
            description: b.description,
            memory: b.memory,
            notes: b.notes,
            embedded: b.embedded,
            stale: b.stale,
            error: b.error,
            created_at: b.created_at,
            updated_at: b.updated_at,
        }
    }
}

/// One storage provider supported for knowledge bases.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeProvider")]
pub struct KnowledgeProviderGql {
    pub name: String,
    pub description: String,
}

impl From<KnowledgeProviderDto> for KnowledgeProviderGql {
    fn from(p: KnowledgeProviderDto) -> Self {
        Self {
            name: p.name,
            description: p.description,
        }
    }
}

/// Full knowledge state: every base, supported providers, and the loaded embedding model.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeState")]
pub struct KnowledgeStateGql {
    pub bases: Vec<KnowledgeBaseGql>,
    pub providers: Vec<KnowledgeProviderGql>,
    pub model: Option<String>,
}

impl From<KnowledgeState> for KnowledgeStateGql {
    fn from(s: KnowledgeState) -> Self {
        Self {
            bases: s.bases.into_iter().map(KnowledgeBaseGql::from).collect(),
            providers: s
                .providers
                .into_iter()
                .map(KnowledgeProviderGql::from)
                .collect(),
            model: s.model,
        }
    }
}

/// One knowledge note.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeNote")]
pub struct KnowledgeNoteGql {
    pub id: String,
    pub base: String,
    pub title: String,
    pub body: String,
    pub tags: Vec<String>,
    pub source: Option<String>,
    pub embedded: bool,
    pub chunks: u32,
    pub model: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

impl From<KnowledgeNoteDto> for KnowledgeNoteGql {
    fn from(n: KnowledgeNoteDto) -> Self {
        Self {
            id: n.id,
            base: n.base,
            title: n.title,
            body: n.body,
            tags: n.tags,
            source: n.source,
            embedded: n.embedded,
            chunks: n.chunks,
            model: n.model,
            created_at: n.created_at,
            updated_at: n.updated_at,
        }
    }
}

/// Notes in one knowledge base.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeNotes")]
pub struct KnowledgeNotesGql {
    pub base: String,
    pub notes: Vec<KnowledgeNoteGql>,
}

impl From<KnowledgeNotes> for KnowledgeNotesGql {
    fn from(n: KnowledgeNotes) -> Self {
        Self {
            base: n.base,
            notes: n.notes.into_iter().map(KnowledgeNoteGql::from).collect(),
        }
    }
}

/// One search result hit.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeHit")]
pub struct KnowledgeHitGql {
    pub id: String,
    pub base: String,
    pub title: String,
    pub body: String,
    pub tags: Vec<String>,
    pub source: Option<String>,
    pub embedded: bool,
    pub chunks: u32,
    pub model: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    pub score: f32,
    pub chunk: u32,
}

impl From<KnowledgeHitDto> for KnowledgeHitGql {
    fn from(h: KnowledgeHitDto) -> Self {
        Self {
            id: h.note.id,
            base: h.note.base,
            title: h.note.title,
            body: h.note.body,
            tags: h.note.tags,
            source: h.note.source,
            embedded: h.note.embedded,
            chunks: h.note.chunks,
            model: h.note.model,
            created_at: h.note.created_at,
            updated_at: h.note.updated_at,
            score: h.score,
            chunk: h.chunk,
        }
    }
}

/// Search results across one or more knowledge bases.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeResults")]
pub struct KnowledgeResultsGql {
    pub query: String,
    pub semantic: bool,
    pub bases: Vec<String>,
    pub hits: Vec<KnowledgeHitGql>,
}

impl From<KnowledgeResults> for KnowledgeResultsGql {
    fn from(r: KnowledgeResults) -> Self {
        Self {
            query: r.query,
            semantic: r.semantic,
            bases: r.bases,
            hits: r.hits.into_iter().map(KnowledgeHitGql::from).collect(),
        }
    }
}

/// Result of adding or editing a note.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeSaved")]
pub struct KnowledgeSavedGql {
    pub note: KnowledgeNoteGql,
    pub embedded: bool,
    pub embed_error: Option<String>,
}

impl From<KnowledgeSaved> for KnowledgeSavedGql {
    fn from(s: KnowledgeSaved) -> Self {
        Self {
            note: KnowledgeNoteGql::from(s.note),
            embedded: s.embedded,
            embed_error: s.embed_error,
        }
    }
}

/// Summary report from re-embedding a knowledge base.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeReembed")]
pub struct KnowledgeReembedGql {
    pub base: String,
    pub scanned: usize,
    pub embedded: usize,
    pub unchanged: usize,
    pub chunks: usize,
    pub failed: Vec<String>,
}

impl From<KnowledgeReembed> for KnowledgeReembedGql {
    fn from(r: KnowledgeReembed) -> Self {
        Self {
            base: r.base,
            scanned: r.scanned,
            embedded: r.embedded,
            unchanged: r.unchanged,
            chunks: r.chunks,
            failed: r.failed,
        }
    }
}

/// Similar notes ranked by stored embedding cosine similarity against one target note.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeSimilarResponse")]
pub struct KnowledgeSimilarResponseGql {
    pub base: String,
    pub id: String,
    pub model: Option<String>,
    pub bases: Vec<String>,
    pub hits: Vec<KnowledgeHitGql>,
}

impl From<KnowledgeSimilarResponse> for KnowledgeSimilarResponseGql {
    fn from(r: KnowledgeSimilarResponse) -> Self {
        Self {
            base: r.base,
            id: r.id,
            model: r.model,
            bases: r.bases,
            hits: r.hits.into_iter().map(KnowledgeHitGql::from).collect(),
        }
    }
}

/// One pair of semantically similar notes.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeSimilarPair")]
pub struct KnowledgeSimilarPairGql {
    pub a: KnowledgeNoteGql,
    pub b: KnowledgeNoteGql,
    pub score: f32,
    pub chunk_a: u32,
    pub chunk_b: u32,
}

impl From<KnowledgeSimilarPairDto> for KnowledgeSimilarPairGql {
    fn from(p: KnowledgeSimilarPairDto) -> Self {
        Self {
            a: KnowledgeNoteGql::from(p.a),
            b: KnowledgeNoteGql::from(p.b),
            score: p.score,
            chunk_a: p.chunk_a,
            chunk_b: p.chunk_b,
        }
    }
}

/// Pairwise embedding similarity scan results.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeSimilarPairsResponse")]
pub struct KnowledgeSimilarPairsResponseGql {
    pub model: Option<String>,
    pub bases: Vec<String>,
    pub min_score: f32,
    pub scanned: usize,
    pub total_embedded: usize,
    pub pairs: Vec<KnowledgeSimilarPairGql>,
}

impl From<KnowledgeSimilarPairsResponse> for KnowledgeSimilarPairsResponseGql {
    fn from(r: KnowledgeSimilarPairsResponse) -> Self {
        Self {
            model: r.model,
            bases: r.bases,
            min_score: r.min_score,
            scanned: r.scanned,
            total_embedded: r.total_embedded,
            pairs: r
                .pairs
                .into_iter()
                .map(KnowledgeSimilarPairGql::from)
                .collect(),
        }
    }
}

/// One note positioned on the 2D embedding similarity map.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeSimilarityPoint")]
pub struct KnowledgeSimilarityPointGql {
    pub note: KnowledgeNoteGql,
    pub x: f32,
    pub y: f32,
    pub cluster: Option<usize>,
}

impl From<KnowledgeSimilarityPointDto> for KnowledgeSimilarityPointGql {
    fn from(p: KnowledgeSimilarityPointDto) -> Self {
        Self {
            note: KnowledgeNoteGql::from(p.note),
            x: p.x,
            y: p.y,
            cluster: p.cluster,
        }
    }
}

/// One similarity edge between two notes on the 2D map.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeSimilarityEdge")]
pub struct KnowledgeSimilarityEdgeGql {
    pub a_base: String,
    pub a_id: String,
    pub b_base: String,
    pub b_id: String,
    pub score: f32,
}

impl From<KnowledgeSimilarityEdgeDto> for KnowledgeSimilarityEdgeGql {
    fn from(e: KnowledgeSimilarityEdgeDto) -> Self {
        Self {
            a_base: e.a_base,
            a_id: e.a_id,
            b_base: e.b_base,
            b_id: e.b_id,
            score: e.score,
        }
    }
}

/// 2D PCA similarity map and cluster assignments over embedded notes.
#[derive(Debug, Clone, SimpleObject)]
#[graphql(name = "KnowledgeSimilarityMapResponse")]
pub struct KnowledgeSimilarityMapResponseGql {
    pub model: Option<String>,
    pub bases: Vec<String>,
    pub min_score: f32,
    pub total_embedded: usize,
    pub clusters: usize,
    pub points: Vec<KnowledgeSimilarityPointGql>,
    pub edges: Vec<KnowledgeSimilarityEdgeGql>,
}

impl From<KnowledgeSimilarityMapResponse> for KnowledgeSimilarityMapResponseGql {
    fn from(r: KnowledgeSimilarityMapResponse) -> Self {
        Self {
            model: r.model,
            bases: r.bases,
            min_score: r.min_score,
            total_embedded: r.total_embedded,
            clusters: r.clusters,
            points: r
                .points
                .into_iter()
                .map(KnowledgeSimilarityPointGql::from)
                .collect(),
            edges: r
                .edges
                .into_iter()
                .map(KnowledgeSimilarityEdgeGql::from)
                .collect(),
        }
    }
}

// MARK: Inputs

/// Input for creating a knowledge base.
#[derive(Debug, InputObject)]
pub struct CreateKnowledgeBaseInput {
    pub base: String,
    pub provider: Option<String>,
    pub description: Option<String>,
}

/// Input for adding a knowledge note.
#[derive(Debug, InputObject)]
pub struct AddKnowledgeNoteInput {
    pub base: String,
    pub title: String,
    pub body: Option<String>,
    pub tags: Option<Vec<String>>,
    pub source: Option<String>,
}

/// Input for editing an existing knowledge note.
#[derive(Debug, InputObject)]
pub struct EditKnowledgeNoteInput {
    pub base: String,
    pub id: String,
    pub title: Option<String>,
    pub body: Option<String>,
    pub tags: Option<Vec<String>>,
    pub source: Option<String>,
}

/// Input for searching across knowledge bases.
#[derive(Debug, InputObject)]
pub struct SearchKnowledgeInput {
    pub query: String,
    pub bases: Option<Vec<String>>,
    pub limit: Option<usize>,
    pub text: Option<bool>,
}

/// Input for finding notes similar to a target note by stored embeddings.
#[derive(Debug, InputObject)]
pub struct SimilarKnowledgeNotesInput {
    pub base: String,
    pub id: String,
    pub bases: Option<Vec<String>>,
    pub limit: Option<usize>,
    pub min_score: Option<f32>,
}

/// Input for scanning pairwise embedding similarity across knowledge bases.
#[derive(Debug, InputObject)]
pub struct SimilarKnowledgePairsInput {
    pub bases: Option<Vec<String>>,
    pub min_score: Option<f32>,
    pub limit: Option<usize>,
}

/// Input for computing a 2D PCA similarity map and clusters over knowledge bases.
#[derive(Debug, InputObject)]
pub struct KnowledgeSimilarityMapInput {
    pub bases: Option<Vec<String>>,
    pub min_score: Option<f32>,
    pub max_points: Option<usize>,
}

// MARK: Queries

/// Knowledge GraphQL queries.
#[derive(Debug, Default)]
pub struct KnowledgeQuery;

#[Object]
impl KnowledgeQuery {
    /// Every knowledge base, supported providers, and the active embedding model.
    async fn knowledge(&self, ctx: &Context<'_>) -> async_graphql::Result<KnowledgeStateGql> {
        super::require_acl(ctx, false, "knowledge", None)?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let state: KnowledgeState = run_blocking(move || decode_handler(knowledge(&store))).await?;
        Ok(KnowledgeStateGql::from(state))
    }

    /// Notes in one knowledge base, newest first.
    async fn knowledge_notes(
        &self,
        ctx: &Context<'_>,
        base: String,
        tags: Option<Vec<String>>,
        limit: Option<usize>,
    ) -> async_graphql::Result<KnowledgeNotesGql> {
        super::require_acl(ctx, false, "knowledgeNotes", Some(&base))?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let req = KnowledgeBaseRef {
            base,
            tags: tags.unwrap_or_default(),
            limit,
        };
        let notes: KnowledgeNotes = run_blocking(move || {
            let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
            decode_handler(knowledge_notes(&store, &body))
        })
        .await?;
        Ok(KnowledgeNotesGql::from(notes))
    }

    /// Fetch one knowledge note in full.
    async fn knowledge_note(
        &self,
        ctx: &Context<'_>,
        base: String,
        id: String,
    ) -> async_graphql::Result<Option<KnowledgeNoteGql>> {
        super::require_acl(ctx, false, "knowledgeNote", Some(&base))?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let req = KnowledgeNoteRef { base, id };
        let resp = run_blocking(move || {
            let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
            let resp = knowledge_note(&store, &body);
            if resp.status == 404 {
                return Ok::<Option<KnowledgeNoteDto>, String>(None);
            }
            decode_handler(resp).map(Some)
        })
        .await?;
        Ok(resp.map(KnowledgeNoteGql::from))
    }

    /// Search across knowledge bases by meaning (embeddings) or by full text.
    async fn search_knowledge(
        &self,
        ctx: &Context<'_>,
        input: SearchKnowledgeInput,
    ) -> async_graphql::Result<KnowledgeResultsGql> {
        super::require_acl(ctx, false, "searchKnowledge", None)?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let req = KnowledgeSearch {
            query: input.query,
            bases: input.bases.unwrap_or_default(),
            limit: input.limit,
            text: input.text.unwrap_or(false),
        };
        let results: KnowledgeResults = run_blocking(move || {
            let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
            decode_handler(search_knowledge(&store, &body))
        })
        .await?;
        Ok(KnowledgeResultsGql::from(results))
    }

    /// Notes semantically closest to one target note using its stored embedding vectors.
    async fn similar_knowledge_notes(
        &self,
        ctx: &Context<'_>,
        input: SimilarKnowledgeNotesInput,
    ) -> async_graphql::Result<KnowledgeSimilarResponseGql> {
        super::require_acl(ctx, false, "similarKnowledgeNotes", Some(&input.base))?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let req = KnowledgeSimilarRequest {
            base: input.base,
            id: input.id,
            bases: input.bases.unwrap_or_default(),
            limit: input.limit,
            min_score: input.min_score,
        };
        let res: KnowledgeSimilarResponse = run_blocking(move || {
            let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
            decode_handler(similar_knowledge_notes(&store, &body))
        })
        .await?;
        Ok(KnowledgeSimilarResponseGql::from(res))
    }

    /// Scan pairwise embedding similarity to surface near-duplicates and overlapping notes.
    async fn similar_knowledge_pairs(
        &self,
        ctx: &Context<'_>,
        input: Option<SimilarKnowledgePairsInput>,
    ) -> async_graphql::Result<KnowledgeSimilarPairsResponseGql> {
        super::require_acl(ctx, false, "similarKnowledgePairs", None)?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let req = match input {
            Some(i) => KnowledgeSimilarPairsRequest {
                bases: i.bases.unwrap_or_default(),
                min_score: i.min_score,
                limit: i.limit,
            },
            None => KnowledgeSimilarPairsRequest::default(),
        };
        let res: KnowledgeSimilarPairsResponse = run_blocking(move || {
            let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
            decode_handler(similar_knowledge_pairs(&store, &body))
        })
        .await?;
        Ok(KnowledgeSimilarPairsResponseGql::from(res))
    }

    /// 2D PCA similarity map and cluster assignments over embedded notes.
    async fn knowledge_similarity_map(
        &self,
        ctx: &Context<'_>,
        input: Option<KnowledgeSimilarityMapInput>,
    ) -> async_graphql::Result<KnowledgeSimilarityMapResponseGql> {
        super::require_acl(ctx, false, "knowledgeSimilarityMap", None)?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let req = match input {
            Some(i) => KnowledgeSimilarityMapRequest {
                bases: i.bases.unwrap_or_default(),
                min_score: i.min_score,
                max_points: i.max_points,
            },
            None => KnowledgeSimilarityMapRequest::default(),
        };
        let res: KnowledgeSimilarityMapResponse = run_blocking(move || {
            let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
            decode_handler(knowledge_similarity_map(&store, &body))
        })
        .await?;
        Ok(KnowledgeSimilarityMapResponseGql::from(res))
    }
}

// MARK: Mutations

/// Knowledge GraphQL mutations.
#[derive(Debug, Default)]
pub struct KnowledgeMutation;

#[Object]
impl KnowledgeMutation {
    /// Create a knowledge base and return the refreshed knowledge state.
    async fn create_knowledge_base(
        &self,
        ctx: &Context<'_>,
        input: CreateKnowledgeBaseInput,
    ) -> async_graphql::Result<KnowledgeStateGql> {
        super::require_acl(ctx, true, "createKnowledgeBase", Some(&input.base))?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let req = NewKnowledgeBase {
            base: input.base,
            provider: input.provider,
            description: input.description,
        };
        let state: KnowledgeState = run_blocking(move || {
            let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
            decode_handler(create_knowledge_base(&store, &body))
        })
        .await?;
        Ok(KnowledgeStateGql::from(state))
    }

    /// Remove a knowledge base and return the refreshed knowledge state.
    async fn remove_knowledge_base(
        &self,
        ctx: &Context<'_>,
        base: String,
    ) -> async_graphql::Result<KnowledgeStateGql> {
        super::require_acl(ctx, true, "removeKnowledgeBase", Some(&base))?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let req = KnowledgeBaseRef {
            base,
            tags: Vec::new(),
            limit: None,
        };
        let state: KnowledgeState = run_blocking(move || {
            let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
            decode_handler(remove_knowledge_base(&store, &body))
        })
        .await?;
        Ok(KnowledgeStateGql::from(state))
    }

    /// Re-embed stale notes in a knowledge base.
    async fn reembed_knowledge(
        &self,
        ctx: &Context<'_>,
        base: String,
    ) -> async_graphql::Result<KnowledgeReembedGql> {
        super::require_acl(ctx, true, "reembedKnowledge", Some(&base))?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let req = KnowledgeBaseRef {
            base,
            tags: Vec::new(),
            limit: None,
        };
        let report: KnowledgeReembed = run_blocking(move || {
            let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
            decode_handler(reembed_knowledge(&store, &body))
        })
        .await?;
        Ok(KnowledgeReembedGql::from(report))
    }

    /// Add a note to a knowledge base.
    async fn add_knowledge_note(
        &self,
        ctx: &Context<'_>,
        input: AddKnowledgeNoteInput,
    ) -> async_graphql::Result<KnowledgeSavedGql> {
        super::require_acl(ctx, true, "addKnowledgeNote", Some(&input.base))?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let req = NewKnowledgeNote {
            base: input.base,
            title: input.title,
            body: input.body.unwrap_or_default(),
            tags: input.tags.unwrap_or_default(),
            source: input.source,
        };
        let saved: KnowledgeSaved = run_blocking(move || {
            let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
            decode_handler(add_knowledge_note(&store, &body))
        })
        .await?;
        Ok(KnowledgeSavedGql::from(saved))
    }

    /// Edit an existing knowledge note.
    async fn edit_knowledge_note(
        &self,
        ctx: &Context<'_>,
        input: EditKnowledgeNoteInput,
    ) -> async_graphql::Result<KnowledgeSavedGql> {
        super::require_acl(ctx, true, "editKnowledgeNote", Some(&input.base))?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let payload = serde_json::json!({
            "base": input.base,
            "id": input.id,
            "title": input.title,
            "body": input.body,
            "tags": input.tags,
            "source": input.source,
        });
        let saved: KnowledgeSaved = run_blocking(move || {
            let body = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            decode_handler(edit_knowledge_note(&store, &body))
        })
        .await?;
        Ok(KnowledgeSavedGql::from(saved))
    }

    /// Delete a note from a knowledge base and return the refreshed note list.
    async fn remove_knowledge_note(
        &self,
        ctx: &Context<'_>,
        base: String,
        id: String,
    ) -> async_graphql::Result<KnowledgeNotesGql> {
        super::require_acl(ctx, true, "removeKnowledgeNote", Some(&base))?;
        let store = app_ctx(ctx)?.knowledge.clone();
        let req = KnowledgeNoteRef { base, id };
        let notes: KnowledgeNotes = run_blocking(move || {
            let body = serde_json::to_vec(&req).map_err(|e| e.to_string())?;
            decode_handler(remove_knowledge_note(&store, &body))
        })
        .await?;
        Ok(KnowledgeNotesGql::from(notes))
    }
}

#[cfg(test)]
mod tests {
    use super::super::execute_http;
    use super::super::test_support::test_schema;

    #[tokio::test]
    async fn knowledge_base_and_note_crud_and_text_search_roundtrip() {
        let (_dir, schema) = test_schema();

        let create_base = execute_http(
            &schema,
            br#"{"query":"mutation { createKnowledgeBase(input: { base: \"global/docs\", description: \"Test docs\" }) { bases { id name description } } }"}"#,
            None,
        )
        .await;
        assert_eq!(create_base.status, 200);
        let created_json: serde_json::Value =
            serde_json::from_str(&create_base.body).expect("json");
        assert!(created_json.get("errors").is_none(), "{}", create_base.body);
        assert!(
            created_json["data"]["createKnowledgeBase"]["bases"]
                .as_array()
                .expect("bases")
                .iter()
                .any(|b| b["id"] == "global/docs")
        );

        let add_note = execute_http(
            &schema,
            br#"{"query":"mutation { addKnowledgeNote(input: { base: \"global/docs\", title: \"GraphQL Guide\", body: \"Use POST /api/graphql\", tags: [\"api\"] }) { note { id title body tags } } }"}"#,
            None,
        )
        .await;
        assert_eq!(add_note.status, 200);
        let note_json: serde_json::Value = serde_json::from_str(&add_note.body).expect("json");
        assert!(note_json.get("errors").is_none(), "{}", add_note.body);
        let note_id = note_json["data"]["addKnowledgeNote"]["note"]["id"]
            .as_str()
            .expect("note id")
            .to_string();

        let search = execute_http(
            &schema,
            br#"{"query":"query { searchKnowledge(input: { query: \"GraphQL\", text: true }) { query semantic hits { id title score } } }"}"#,
            None,
        )
        .await;
        assert_eq!(search.status, 200);
        let search_json: serde_json::Value = serde_json::from_str(&search.body).expect("json");
        assert!(search_json.get("errors").is_none(), "{}", search.body);
        assert_eq!(
            search_json["data"]["searchKnowledge"]["hits"][0]["id"],
            note_id
        );

        let remove_body = serde_json::json!({
            "query": "mutation($id: String!) { removeKnowledgeNote(base: \"global/docs\", id: $id) { base notes { id } } }",
            "variables": { "id": note_id },
        });
        let removed = execute_http(&schema, remove_body.to_string().as_bytes(), None).await;
        assert_eq!(removed.status, 200);
        let removed_json: serde_json::Value = serde_json::from_str(&removed.body).expect("json");
        assert!(removed_json.get("errors").is_none(), "{}", removed.body);
        assert_eq!(
            removed_json["data"]["removeKnowledgeNote"]["notes"]
                .as_array()
                .expect("notes")
                .len(),
            0
        );
    }

    #[tokio::test]
    async fn knowledge_similarity_graphql_queries_roundtrip() {
        let (_dir, schema) = test_schema();
        for base in ["global/ops", "global/runbooks"] {
            let q = serde_json::json!({
                "query": format!("mutation {{ createKnowledgeBase(input: {{ base: \"{base}\" }}) {{ bases {{ id }} }} }}")
            });
            let r = execute_http(&schema, q.to_string().as_bytes(), None).await;
            assert_eq!(r.status, 200, "{}", r.body);
        }
        for (base, title, body_text) in [
            (
                "global/ops",
                "Panel restart",
                "launchctl kickstart control panel",
            ),
            (
                "global/runbooks",
                "Restarting panel",
                "launchctl kickstart adi control panel",
            ),
        ] {
            let q = serde_json::json!({
                "query": "mutation($input: AddKnowledgeNoteInput!) { addKnowledgeNote(input: $input) { embedded note { id } } }",
                "variables": { "input": { "base": base, "title": title, "body": body_text } }
            });
            let r = execute_http(&schema, q.to_string().as_bytes(), None).await;
            assert_eq!(r.status, 200, "{}", r.body);
        }

        let similar = execute_http(
            &schema,
            br#"{"query":"query { similarKnowledgeNotes(input: { base: \"global/ops\", id: \"panel-restart\", limit: 5 }) { model hits { id base score } } }"}"#,
            None,
        )
        .await;
        assert_eq!(similar.status, 200, "{}", similar.body);
        let sim_json: serde_json::Value = serde_json::from_str(&similar.body).expect("json");
        assert!(sim_json.get("errors").is_none(), "{}", similar.body);
        assert_eq!(
            sim_json["data"]["similarKnowledgeNotes"]["hits"][0]["id"],
            "restarting-panel"
        );

        let pairs = execute_http(
            &schema,
            br#"{"query":"query { similarKnowledgePairs(input: { minScore: 0.3, limit: 10 }) { scanned totalEmbedded pairs { score a { id } b { id } } } }"}"#,
            None,
        )
        .await;
        assert_eq!(pairs.status, 200, "{}", pairs.body);
        let pairs_json: serde_json::Value = serde_json::from_str(&pairs.body).expect("json");
        assert!(pairs_json.get("errors").is_none(), "{}", pairs.body);
        assert_eq!(pairs_json["data"]["similarKnowledgePairs"]["scanned"], 2);
        assert_eq!(
            pairs_json["data"]["similarKnowledgePairs"]["pairs"]
                .as_array()
                .expect("pairs")
                .len(),
            1
        );

        let map = execute_http(
            &schema,
            br#"{"query":"query { knowledgeSimilarityMap(input: { minScore: 0.3 }) { clusters totalEmbedded points { x y cluster note { id } } edges { aId bId score } } }"}"#,
            None,
        )
        .await;
        assert_eq!(map.status, 200, "{}", map.body);
        let map_json: serde_json::Value = serde_json::from_str(&map.body).expect("json");
        assert!(map_json.get("errors").is_none(), "{}", map.body);
        assert_eq!(
            map_json["data"]["knowledgeSimilarityMap"]["points"]
                .as_array()
                .expect("points")
                .len(),
            2
        );
    }
}
