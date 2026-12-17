//! GraphQL types, queries, and mutations for Knowledge bases and notes.

use async_graphql::{Context, InputObject, Object, SimpleObject};

use crate::handlers::{
    add_knowledge_note, create_knowledge_base, edit_knowledge_note, knowledge, knowledge_note,
    knowledge_notes, reembed_knowledge, remove_knowledge_base, remove_knowledge_note,
    search_knowledge,
};
use crate::types::{
    KnowledgeBaseDto, KnowledgeBaseRef, KnowledgeHitDto, KnowledgeNoteDto, KnowledgeNoteRef,
    KnowledgeNotes, KnowledgeProviderDto, KnowledgeReembed, KnowledgeResults, KnowledgeSaved,
    KnowledgeSearch, KnowledgeState, NewKnowledgeBase, NewKnowledgeNote,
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

// MARK: Queries

/// Knowledge GraphQL queries.
#[derive(Debug, Default)]
pub struct KnowledgeQuery;

#[Object]
impl KnowledgeQuery {
    /// Every knowledge base, supported providers, and the active embedding model.
    async fn knowledge(&self, ctx: &Context<'_>) -> async_graphql::Result<KnowledgeStateGql> {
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
}
