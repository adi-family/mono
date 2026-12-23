//! `/api/oauth/*` (ADI-MONO-248): the HTTP surface over [`adi_oauth::registry::FlowRegistry`] a
//! dashboard's "Connect" button calls. `start` and `callback-url` both register against the
//! real callback relay, which is a network call — both are async, dispatched from `adi-app`'s
//! own `async_route` (never the blocking pool every other `/api/*` handler runs on, the same
//! reason `/api/secrets/refresh` and relay-aware trigger saves are).

use adi_oauth::registry::{FlowRegistry, FlowStatus};
use std::sync::Arc;

use crate::types::{
    OAuthCallbackUrlRequest, OAuthCallbackUrlResponse, OAuthFlowStatusDto, StartOAuthFlow,
    StartedOAuthFlow,
};

use super::response::{FromBody, Response, error, ok_json};

impl FromBody for OAuthCallbackUrlRequest {
    const EXPECTED: &'static str =
        "expected JSON body { \"name\": \"…\", \"provider\": \"…\", \"project\"? }";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.provider.trim().is_empty()
    }
}

impl FromBody for StartOAuthFlow {
    const EXPECTED: &'static str = "expected JSON body { \"name\": \"…\", \"provider\": \"…\", \"project\"?, \"scope\"?, \"description\"? }";

    fn is_complete(&self) -> bool {
        !self.name.trim().is_empty() && !self.provider.trim().is_empty()
    }
}

/// `POST /api/oauth/callback-url` — register (idempotently) and return this node's stable
/// callback URL, without starting a flow or needing any client credentials yet.
pub async fn callback_url(registry: Option<&Arc<FlowRegistry>>, body: &[u8]) -> Response {
    let Some(registry) = registry else {
        return error(
            500,
            "this node's OAuth callback relay identity could not be loaded at startup",
        );
    };
    let req = require!(body, OAuthCallbackUrlRequest);
    if adi_oauth::provider::resolve(&req.provider).is_none() {
        return error(400, &format!("unknown provider {:?}", req.provider));
    }
    let project = req.project.as_deref();
    match registry
        .register_callback_url(project, req.name.trim())
        .await
    {
        Ok(callback_url) => ok_json(&OAuthCallbackUrlResponse { callback_url }),
        Err(message) => error(502, &message),
    }
}

/// `POST /api/oauth/start` — begin a sign-in; see `types::StartOAuthFlow`'s own doc comment.
pub async fn start(registry: Option<&Arc<FlowRegistry>>, body: &[u8]) -> Response {
    let Some(registry) = registry else {
        return error(
            500,
            "this node's OAuth callback relay identity could not be loaded at startup",
        );
    };
    let req = require!(body, StartOAuthFlow);
    let project = req.project.as_deref();
    let scopes = req.scope.unwrap_or_default();
    match registry
        .start(
            &req.provider,
            project,
            req.name.trim(),
            scopes,
            req.description,
        )
        .await
    {
        Ok(started) => ok_json(&StartedOAuthFlow {
            flow_id: started.flow_id,
            authorize_url: started.authorize_url,
            callback_url: started.callback_url,
        }),
        Err(message) => error(400, &message),
    }
}

/// `GET /api/oauth/status?flow=<id>` — poll a flow's status; see `types::OAuthFlowStatusDto`'s
/// own doc comment. Synchronous: this is a map read, never a network call.
#[must_use]
pub fn status(registry: Option<&Arc<FlowRegistry>>, flow_id: &str) -> Response {
    let Some(registry) = registry else {
        return error(
            500,
            "this node's OAuth callback relay identity could not be loaded at startup",
        );
    };
    if flow_id.trim().is_empty() {
        return error(400, "expected ?flow=<id>");
    }
    let dto = match registry.status(flow_id) {
        None => OAuthFlowStatusDto::Unknown,
        Some(FlowStatus::Pending) => OAuthFlowStatusDto::Pending,
        Some(FlowStatus::Exchanging) => OAuthFlowStatusDto::Exchanging,
        Some(FlowStatus::Done { name }) => OAuthFlowStatusDto::Done { name },
        Some(FlowStatus::Error { message }) => OAuthFlowStatusDto::Error { message },
    };
    ok_json(&dto)
}
