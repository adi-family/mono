//! Forward `/api/mcp-bridge/*` requests from `adi-app` to the local Hive-managed `adi-mcpd`
//! service on `mcp.<domain>` (mirrors [`crate::channels`]).

use std::sync::OnceLock;
use std::time::Duration;

use adi_webapp_api::handlers::{self, Response};

use crate::http::Request;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) fn matches(path: &str) -> bool {
    path == "/api/mcp-bridge" || path.starts_with("/api/mcp-bridge/")
}

pub(crate) async fn forward(req: &Request) -> Response {
    forward_to(
        req,
        &adi_mcp_server::service::transport_url(),
        &adi_mcp_server::service::host(),
    )
    .await
}

async fn forward_to(req: &Request, transport_url: &str, service_host: &str) -> Response {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    let client = CLIENT.get_or_init(|| {
        crate::ensure_tls_provider();
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|e| e.to_string())
    });
    let client = match client {
        Ok(client) => client,
        Err(e) => {
            return handlers::error(500, &format!("preparing mcp-bridge service request: {e}"));
        }
    };
    let method = match reqwest::Method::from_bytes(req.method.as_bytes()) {
        Ok(method) => method,
        Err(_) => return handlers::error(400, "invalid HTTP method"),
    };
    let url = format!("{}{}", transport_url.trim_end_matches('/'), req.path);
    let mut request = client
        .request(method, url)
        .header(reqwest::header::HOST, service_host)
        .body(req.body.clone());
    if let Some(content_type) = req.header("content-type") {
        request = request.header(reqwest::header::CONTENT_TYPE, content_type);
    }
    let upstream = match request.send().await {
        Ok(response) => response,
        Err(e) => {
            return handlers::error(
                503,
                &format!(
                    "the Hive MCP bridge service is unavailable at http://{service_host}: {e}"
                ),
            );
        }
    };
    let status = upstream.status().as_u16();
    match upstream.text().await {
        Ok(body) => Response { status, body },
        Err(e) => handlers::error(
            502,
            &format!("reading the Hive MCP bridge service response: {e}"),
        ),
    }
}
