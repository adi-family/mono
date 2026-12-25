//! HTTP/1.1 request parsing and responses for the API and SPA.
//! Responses use `Connection: close`; each connection serves one request.

use std::borrow::Cow;
use std::collections::HashMap;
use std::time::Duration;

use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpStream;

const MAX_HEAD: usize = 32 * 1024;

/// Above the attachment store's 25 MiB limit so its handler can report oversized uploads.
const MAX_BODY: usize = 32 << 20; // 32 MiB

const READ_TIMEOUT: Duration = Duration::from_secs(15);

/// The headers that say which mesh peer sent a request. The gateway strips the peer's own copies,
/// also under names that differ only in their separators, and then writes each of them exactly once.
const GATEWAY_IDENTITY: [&[u8]; 3] = [
    adi_mesh::auth::FLEET_NODE_HEADER_LOWER,
    adi_mesh::auth::FLEET_USER_HEADER_LOWER,
    adi_mesh::auth::FLEET_PETNAME_HEADER_LOWER,
];

/// Parsed HTTP request with lowercase header names and the query included in `path`.
#[derive(Debug)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
    /// Bytes past the body, preserved for clients that pipeline WebSocket frames after upgrade.
    pub rest: Vec<u8>,
}

impl Request {
    #[must_use]
    pub fn route_path(&self) -> &str {
        self.path.split('?').next().unwrap_or(&self.path)
    }

    /// First value for an exact query name, with `application/x-www-form-urlencoded`
    /// percent-decoding (`%XX` and `+` → space). A parameter without `=` has an empty value.
    #[must_use]
    pub fn query_param(&self, name: &str) -> Option<Cow<'_, str>> {
        let query = self.path.split_once('?').map(|(_, q)| q)?;
        query.split('&').find_map(|pair| {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            (key == name).then(|| decode_query_value(value))
        })
    }

    /// Look up a header by lowercase name.
    #[must_use]
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }

    /// Check case-insensitive WebSocket upgrade tokens (RFC 6455 §4.2.1).
    #[must_use]
    pub fn is_websocket_upgrade(&self) -> bool {
        let upgrade = self
            .header("upgrade")
            .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
        let connection = self.header("connection").is_some_and(|v| {
            v.split(',')
                .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
        });
        upgrade && connection
    }
}

fn decode_query_value(raw: &str) -> Cow<'_, str> {
    if !raw.contains('%') && !raw.contains('+') {
        return Cow::Borrowed(raw);
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                    continue;
                }
                out.push(b'%');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    Cow::Owned(
        String::from_utf8(out)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()),
    )
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Read one request; `Ok(None)` means the peer closed while idle.
///
/// # Errors
/// Fails on I/O, timeout, oversized input, a connection closed before the whole request arrived, or
/// a head that is malformed or does not say how long the body is. Such a head is answered here,
/// with a `400` or a `411`: a caller has no response left to write.
pub async fn read_request(stream: &mut TcpStream) -> anyhow::Result<Option<Request>> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
    let head_end = loop {
        let n = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk)).await??;
        if n == 0 {
            if buf.is_empty() {
                return Ok(None);
            }
            anyhow::bail!("connection closed mid-head");
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_head_end(&buf) {
            break pos;
        }
        anyhow::ensure!(buf.len() <= MAX_HEAD, "request head too large");
    };

    let (method, path, headers) = match parse_head(&buf[..head_end]) {
        Ok(head) => head,
        Err(problem) => return Err(refuse(stream, 400, problem).await),
    };
    let content_length = match body_length(&headers) {
        Ok(length) => length,
        Err((status, problem)) => return Err(refuse(stream, status, problem).await),
    };
    anyhow::ensure!(
        content_length <= MAX_BODY,
        "request body of {content_length} bytes is over the {MAX_BODY}-byte limit"
    );
    let body_start = head_end + 4; // past the "\r\n\r\n"
    let mut body = buf.get(body_start..).unwrap_or(&[]).to_vec();
    while body.len() < content_length {
        let n = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk)).await??;
        anyhow::ensure!(n > 0, "connection closed mid-body");
        body.extend_from_slice(&chunk[..n]);
    }
    let rest = if body.len() > content_length {
        body.split_off(content_length)
    } else {
        Vec::new()
    };

    Ok(Some(Request {
        method,
        path,
        headers,
        body,
        rest,
    }))
}

/// Answer a request that will not be dispatched, and return the error that says why.
///
/// Whatever the peer is still sending is read and dropped before this returns, up to [`MAX_BODY`]
/// and [`READ_TIMEOUT`]. The caller closes the socket next, and closing one with bytes unread resets
/// the connection: a sender in the middle of its body would get that in place of the answer
/// (RFC 9112 §9.6).
async fn refuse(stream: &mut TcpStream, status: u16, problem: &'static str) -> anyhow::Error {
    let refusal = crate::handlers::error(status, problem);
    // A failed write must not replace the reason the request was refused.
    let _ = write_json(stream, refusal.status, &refusal.body).await;
    let mut unread = stream.take(MAX_BODY as u64);
    let mut sink = tokio::io::sink();
    let _ = tokio::time::timeout(READ_TIMEOUT, tokio::io::copy(&mut unread, &mut sink)).await;
    anyhow::anyhow!("answered {status}: {problem}")
}

fn find_head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

/// Parse a head, given without the blank line that ends it.
///
/// A malformed line is refused, never mended into the header it resembles (RFC 9112 §2.2, §5.1,
/// §5.2). The gateway's strip does not match a padded or folded [`GATEWAY_IDENTITY`] name, so
/// mending one here would put a peer's claim in place of the identity the gateway vouched for. A
/// second well-formed copy is refused too, rather than settled by keeping the first or the last:
/// the gateway sends one, and where a copy stands does not prove who wrote it.
///
/// Any other name keeps its last value, so [`body_length`] cannot see that there was another one.
/// Two `Content-Length` lines that disagree are therefore refused here (RFC 9112 §6.3): either may
/// be the wrong one, and a wrong length cuts the body short or loses it whole.
///
/// # Errors
/// Says what is malformed, in a fixed text: the head holds credentials, and this reaches a log.
fn parse_head(head: &[u8]) -> Result<(String, String, HashMap<String, String>), &'static str> {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.split("\r\n");
    if lines.clone().any(|line| line.contains(['\r', '\n', '\0'])) {
        return Err("the request head contains a bare CR, a bare LF or a NUL");
    }
    let mut request_line = lines.next().unwrap_or_default().split_whitespace();
    let method = request_line.next().unwrap_or_default().to_string();
    let path = request_line.next().unwrap_or("/").to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        let Some((name, value)) = line.split_once(':').filter(|(name, _)| is_token(name)) else {
            return Err("a request header line is not a valid name directly followed by a colon");
        };
        let name = name.to_ascii_lowercase();
        let value = value.trim();
        if let Some(earlier) = headers.get(&name) {
            if GATEWAY_IDENTITY.contains(&name.as_bytes()) {
                return Err("the request repeats a mesh identity header");
            }
            if name == "content-length" && earlier != value {
                return Err("the request has two Content-Length headers that disagree");
            }
        }
        headers.insert(name, value.to_string());
    }
    Ok((method, path, headers))
}

/// How many bytes of body follow the head.
///
/// A length that cannot be told is never taken for zero: a handler, or a webhook's trigger, would
/// run as if the sender had sent nothing. A chunked body is refused rather than decoded because no
/// client in this workspace sends one.
///
/// # Errors
/// The status and the reason to refuse the request with.
fn body_length(headers: &HashMap<String, String>) -> Result<usize, (u16, &'static str)> {
    let encoding = headers.get("transfer-encoding");
    match (encoding, headers.get("content-length")) {
        (None, None) => Ok(0),
        (None, Some(length)) => length
            .parse()
            .map_err(|_| (400, "the request's Content-Length is not a number of bytes")),
        (Some(_), None) => Err((
            411,
            "a request body must come with a Content-Length; Transfer-Encoding is not supported",
        )),
        (Some(_), Some(_)) => Err((
            400,
            "the request has both a Content-Length and a Transfer-Encoding",
        )),
    }
}

/// Whether `name` is an RFC 9110 §5.6.2 `token`, the only form a header name can take.
fn is_token(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// Write a response with `no-store` caching and close the connection.
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
) -> anyhow::Result<()> {
    write_with_cache(stream, status, reason, content_type, "no-store", body).await
}

/// Cache a build asset for a year. Its filename must contain a content hash.
/// Keep the referencing `index.html` uncached so new builds use new asset URLs.
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_immutable(
    stream: &mut TcpStream,
    content_type: &str,
    body: &[u8],
) -> anyhow::Result<()> {
    let cache = "public, max-age=31536000, immutable";
    write_with_cache(stream, 200, "OK", content_type, cache, body).await
}

async fn write_with_cache(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    cache_control: &str,
    body: &[u8],
) -> anyhow::Result<()> {
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {len}\r\n\
         Cache-Control: {cache_control}\r\n\
         Connection: close\r\n\
         \r\n",
        len = body.len(),
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Serve a build asset with `no-store` caching, negotiated against the request's
/// `Accept-Encoding`. `encoding` is `Some("br"|"gzip")` when `body` is already that
/// precompressed variant, `None` for identity bytes — the caller picks which by looking up
/// the matching precompressed file on disk, so no compression happens per request.
///
/// `Vary: Accept-Encoding` is always sent, even for the identity response: a cache still has
/// to know this response would have been different bytes under a different request header.
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_asset(
    stream: &mut TcpStream,
    content_type: &str,
    encoding: Option<&str>,
    body: &[u8],
) -> anyhow::Result<()> {
    write_asset_with_cache(stream, content_type, "no-store", encoding, body).await
}

/// Cache a build asset for a year, negotiated the same way as [`write_asset`]. Its filename
/// must contain a content hash, same rule as [`write_immutable`].
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_asset_immutable(
    stream: &mut TcpStream,
    content_type: &str,
    encoding: Option<&str>,
    body: &[u8],
) -> anyhow::Result<()> {
    write_asset_with_cache(
        stream,
        content_type,
        "public, max-age=31536000, immutable",
        encoding,
        body,
    )
    .await
}

async fn write_asset_with_cache(
    stream: &mut TcpStream,
    content_type: &str,
    cache_control: &str,
    encoding: Option<&str>,
    body: &[u8],
) -> anyhow::Result<()> {
    let encoding_header = encoding
        .map(|coding| format!("Content-Encoding: {coding}\r\n"))
        .unwrap_or_default();
    let head = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {len}\r\n\
         {encoding_header}\
         Vary: Accept-Encoding\r\n\
         Cache-Control: {cache_control}\r\n\
         Connection: close\r\n\
         \r\n",
        len = body.len(),
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Cache content privately for a year; its address must never serve different bytes.
/// `disposition` selects inline rendering or download.
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_cached(
    stream: &mut TcpStream,
    content_type: &str,
    disposition: &str,
    body: &[u8],
) -> anyhow::Result<()> {
    let head = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {len}\r\n\
         Content-Disposition: {disposition}\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Cache-Control: private, max-age=31536000, immutable\r\n\
         Connection: close\r\n\
         \r\n",
        len = body.len(),
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Stream a dashboard icon image inline with `nosniff`, immutable caching when `immutable` is set
/// (i.e. a `?v=<hash>` query param is present), and a strict sandbox CSP on SVGs so navigating to
/// the icon URL directly cannot execute scripts on the panel origin.
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_icon(
    stream: &mut TcpStream,
    content_type: &str,
    immutable: bool,
    body: &[u8],
) -> anyhow::Result<()> {
    let cache = if immutable {
        "private, max-age=31536000, immutable"
    } else {
        "private, no-cache"
    };
    let csp = if content_type.starts_with("image/svg+xml") {
        "Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'\r\n"
    } else {
        ""
    };
    let head = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {len}\r\n\
         X-Content-Type-Options: nosniff\r\n\
         {csp}\
         Cache-Control: {cache}\r\n\
         Connection: close\r\n\
         \r\n",
        len = body.len(),
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Download without caching: report URLs can be reused for newly generated content.
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_download(
    stream: &mut TcpStream,
    content_type: &str,
    filename: &str,
    body: &[u8],
) -> anyhow::Result<()> {
    let head = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {len}\r\n\
         Content-Disposition: attachment; filename=\"{filename}\"\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\
         \r\n",
        len = body.len(),
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Write a JSON response.
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_json(stream: &mut TcpStream, status: u16, json: &str) -> anyhow::Result<()> {
    write_json_with_cors(stream, status, json, None).await
}

/// Write a JSON response, optionally echoing `Access-Control-Allow-Origin` for a validated
/// browser-extension origin.
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_json_with_cors(
    stream: &mut TcpStream,
    status: u16,
    json: &str,
    allow_origin: Option<&str>,
) -> anyhow::Result<()> {
    let reason = reason_phrase(status);
    let Some(origin) = allow_origin else {
        return write_response(
            stream,
            status,
            reason,
            "application/json; charset=utf-8",
            json.as_bytes(),
        )
        .await;
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         Content-Length: {len}\r\n\
         Access-Control-Allow-Origin: {origin}\r\n\
         Vary: Origin\r\n\
         Connection: close\r\n\
         \r\n",
        len = json.len(),
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(json.as_bytes()).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Answer a CORS preflight request from a validated browser extension origin.
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_cors_preflight(
    stream: &mut TcpStream,
    allow_origin: &str,
) -> anyhow::Result<()> {
    let head = format!(
        "HTTP/1.1 204 No Content\r\n\
         Access-Control-Allow-Origin: {allow_origin}\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type, X-Adi-Filename, X-Adi-Media-Type\r\n\
         Access-Control-Max-Age: 600\r\n\
         Vary: Origin\r\n\
         Content-Length: 0\r\n\
         Connection: close\r\n\
         \r\n",
    );
    stream.write_all(head.as_bytes()).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Write an HTML response.
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_html(stream: &mut TcpStream, status: u16, html: &str) -> anyhow::Result<()> {
    let reason = reason_phrase(status);
    write_response(
        stream,
        status,
        reason,
        "text/html; charset=utf-8",
        html.as_bytes(),
    )
    .await
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        415 => "Unsupported Media Type",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Unknown",
    }
}

#[cfg(test)]
mod tests {
    use adi_hive::proxy::force_connection_close;
    use tokio::net::TcpListener;

    use super::*;

    /// What the mesh gateway writes under the request line for an admitted peer.
    const VOUCHED: &str = "X-Adi-Fleet-Node: sandbox\r\n\
                           X-Adi-Fleet-User: guest\r\n\
                           X-Adi-Fleet-Petname: sandbox\r\n";

    /// Send `raw` over loopback: what [`read_request`] made of it, and what the client was answered.
    async fn exchange(raw: &[u8]) -> (anyhow::Result<Option<Request>>, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let mut client = TcpStream::connect(addr).await.expect("connect");
        let (mut server, _) = listener.accept().await.expect("accept");
        // Together, because a large `raw` is only sent as fast as it is read.
        let reading = async move { read_request(&mut server).await };
        let asking = async {
            client.write_all(raw).await.expect("send");
            // A request the reader finds incomplete then fails at once instead of at READ_TIMEOUT.
            client.shutdown().await.expect("finish sending");
            let mut answer = Vec::new();
            client
                .read_to_end(&mut answer)
                .await
                .expect("read the answer");
            String::from_utf8(answer).expect("a text answer")
        };
        tokio::join!(reading, asking)
    }

    /// The heads among `heads` that were read, or answered with anything but a `400`.
    async fn not_refused(heads: impl IntoIterator<Item = String>) -> Vec<String> {
        let mut read_anyway = Vec::new();
        for head in heads {
            let (read, answer) = exchange(head.as_bytes()).await;
            if read.is_ok() || !answer.starts_with("HTTP/1.1 400 Bad Request\r\n") {
                read_anyway.push(head);
            }
        }
        read_anyway
    }

    #[tokio::test]
    async fn a_malformed_head_is_refused_and_never_repaired() {
        // A reader that trims or unfolds names takes each of these for the petname header.
        let disguised = [
            "X-Adi-Fleet-Petname : owner",
            "X-Adi-Fleet-Petname\t: owner",
            "X-Adi-Fleet-Petname\u{b}: owner",
            "X-Adi-Fleet-Petname\u{85}: owner",
            "X-Adi-Fleet-Petname\u{a0}: owner",
            "X-Adi-Fleet-Petname\u{2003}: owner",
            "X-Adi-Fleet-Petname\u{3000}: owner",
            " X-Adi-Fleet-Petname: owner",
            "\tX-Adi-Fleet-Petname: owner",
            "\nX-Adi-Fleet-Petname: owner",
            "\rX-Adi-Fleet-Petname: owner",
        ];
        let damaged = [
            "\0X-Note: a",
            "X-Note: a\nb",
            "X-Note: a\rb",
            "X-Note: a\0b",
            "X-Note: a\r",
            "X-Note",
            "X Note: a",
            "X-Нотатка: a",
            ": a",
        ];
        let heads = disguised
            .into_iter()
            .chain(damaged)
            .map(|line| format!("GET / HTTP/1.1\r\n{VOUCHED}{line}\r\nHost: app.adi\r\n\r\n"))
            .chain(["GET / HTTP/1.1\nHost: app.adi\r\nAccept: */*\r\n\r\n".to_string()]);
        let read_anyway = not_refused(heads).await;
        assert!(read_anyway.is_empty(), "not refused: {read_anyway:#?}");
    }

    #[tokio::test]
    async fn a_second_copy_of_an_identity_header_is_refused_wherever_it_stands() {
        let names = [
            "X-Adi-Fleet-Node",
            "x-adi-fleet-user",
            "X-ADI-FLEET-PETNAME",
        ];
        let heads = names.into_iter().flat_map(|name| {
            [
                format!("GET / HTTP/1.1\r\n{VOUCHED}{name}: owner\r\n\r\n"),
                format!("GET / HTTP/1.1\r\n{name}: owner\r\n{VOUCHED}\r\n"),
            ]
        });
        let read_anyway = not_refused(heads).await;
        assert!(read_anyway.is_empty(), "not refused: {read_anyway:#?}");
    }

    /// Heads as Chromium, Bun, a WebSocket client and curl send them, each also as the front door
    /// and the mesh gateway rewrite it on the way here.
    #[tokio::test]
    async fn heads_of_real_clients_are_read_as_sent() {
        let clients = [
            (
                "GET /?q=1 HTTP/1.1\r\nHost: app.adi\r\nConnection: keep-alive\r\n\
                 sec-ch-ua: \"Chromium\";v=\"159\", \"Not/A)Brand\";v=\"8\"\r\n\
                 sec-ch-ua-mobile: ?0\r\nUpgrade-Insecure-Requests: 1\r\n\
                 Cookie: a=1; b=\"2:3\"\r\n\r\n",
                "sec-ch-ua",
                "\"Chromium\";v=\"159\", \"Not/A)Brand\";v=\"8\"",
            ),
            (
                "POST /api/x HTTP/1.1\r\ncontent-type: application/json\r\n\
                 Connection: keep-alive\r\nUser-Agent: Bun/1.3.5\r\nAccept: */*\r\n\
                 Host: app.adi\r\nAccept-Encoding: gzip, deflate, br, zstd\r\n\r\n",
                "content-type",
                "application/json",
            ),
            (
                "GET /api/ws HTTP/1.1\r\nHost: app.adi\r\nConnection: Upgrade\r\n\
                 Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\
                 Sec-WebSocket-Key: wl/7eC2KQ1qW+d9ecRK70g==\r\n\r\n",
                "sec-websocket-key",
                "wl/7eC2KQ1qW+d9ecRK70g==",
            ),
            (
                "GET / HTTP/1.1\r\nHost: app.adi\r\nX-Empty:\r\n\
                 X-Adi-Filename: звіт – Q4.pdf\r\n\r\n",
                "x-adi-filename",
                "звіт – Q4.pdf",
            ),
        ];
        for (head, name, value) in clients {
            let (request_line, rest) = head.split_once("\r\n").expect("a request line");
            let vouched = format!("{request_line}\r\n{VOUCHED}{rest}");
            for (via, raw, petname) in [
                ("direct", head.as_bytes().to_vec(), None),
                ("front door", force_connection_close(head.as_bytes()), None),
                ("mesh gateway", vouched.into_bytes(), Some("sandbox")),
            ] {
                let (read, answer) = exchange(&raw).await;
                let req = read.expect(via).expect("a request");
                assert_eq!(req.header(name), Some(value), "{via}: {head}");
                assert_eq!(req.header("x-adi-fleet-petname"), petname, "{via}: {head}");
                assert_eq!(answer, "", "{via}: only a refusal is answered here");
            }
        }
    }

    #[tokio::test]
    async fn legal_oddities_are_not_refused() {
        let (read, _) = exchange(b"GET / HTTP/1.0\r\n\r\n").await;
        let bare = read.expect("no headers at all").expect("a request");
        assert!(bare.headers.is_empty());

        // Repeating an ordinary header is legal, and so are opaque bytes in a value.
        let raw = b"GET / HTTP/1.1\r\nX-Note: a\r\nx-note: caf\xe9\r\n\r\n";
        let (read, _) = exchange(raw).await;
        let req = read.expect("a legal head").expect("a request");
        assert_eq!(req.header("x-note"), Some("caf\u{fffd}"));

        // Two equal lengths leave no doubt where the body ends, and a recipient may accept them.
        let raw = b"POST / HTTP/1.1\r\nContent-Length: 5\r\ncontent-length: 5\r\n\r\nhello";
        let (read, _) = exchange(raw).await;
        let req = read.expect("one length, given twice").expect("a request");
        assert_eq!(req.body, b"hello");
    }

    #[tokio::test]
    async fn a_body_cut_short_is_an_error_and_never_a_request() {
        let body = "b".repeat(10_000);
        let head = "POST /api/hooks/deploy HTTP/1.1\r\nContent-Length: 10000\r\n\r\n";
        // Cut before the body, inside what arrives with the head, and after several more reads.
        for sent in [0, 5, 9_999] {
            let (read, _) = exchange(format!("{head}{}", &body[..sent]).as_bytes()).await;
            let error = read.expect_err("only part of the body arrived");
            assert_eq!(error.to_string(), "connection closed mid-body", "{sent}");
        }

        let (read, _) = exchange(format!("{head}{body}").as_bytes()).await;
        let req = read.expect("the whole body").expect("a request");
        assert!(req.body == body.as_bytes(), "{} bytes", req.body.len());
    }

    #[tokio::test]
    async fn a_body_of_unknown_length_is_refused_and_never_read_as_empty() {
        let refusals = [
            ("Transfer-Encoding: chunked", "411 Length Required"),
            ("transfer-encoding: gzip, Chunked", "411 Length Required"),
            (
                "Content-Length: 5\r\nTransfer-Encoding: chunked",
                "400 Bad Request",
            ),
            (
                "Transfer-Encoding: chunked\r\nContent-Length: 5",
                "400 Bad Request",
            ),
            ("Content-Length: five", "400 Bad Request"),
            ("Content-Length: 5, 5", "400 Bad Request"),
            ("Content-Length: -5", "400 Bad Request"),
            ("Content-Length: 5\r\nContent-Length: 0", "400 Bad Request"),
            ("Content-Length: 0\r\ncontent-length: 5", "400 Bad Request"),
        ];
        for (framing, status) in refusals {
            let raw = format!(
                "POST /api/hooks/deploy HTTP/1.1\r\n{framing}\r\n\r\n5\r\nhello\r\n0\r\n\r\n"
            );
            let (read, answer) = exchange(raw.as_bytes()).await;
            assert!(read.is_err(), "{framing}: {read:?}");
            assert!(
                answer.starts_with(&format!("HTTP/1.1 {status}\r\n")),
                "{framing}: {answer}"
            );
        }
    }

    #[tokio::test]
    async fn a_refusal_reaches_a_sender_still_writing_its_body() {
        // More than the socket buffers hold, so the answer is written before the body is.
        let body = "b".repeat(8 << 20);
        let raw = format!(
            "POST /api/hooks/deploy HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n\
             {:x}\r\n{body}\r\n0\r\n\r\n",
            body.len()
        );
        let (_, answer) = exchange(raw.as_bytes()).await;
        assert!(answer.starts_with("HTTP/1.1 411 "), "{answer}");
    }

    #[test]
    fn parses_method_path_and_headers() {
        let head = b"POST /api/ports/reserve?x=1 HTTP/1.1\r\nHost: app.adi\r\nContent-Length: 3";
        let (method, path, headers) = parse_head(head).expect("a well-formed head");
        assert_eq!(method, "POST");
        assert_eq!(path, "/api/ports/reserve?x=1");
        assert_eq!(headers.get("host").map(String::as_str), Some("app.adi"));
        assert_eq!(headers.get("content-length").map(String::as_str), Some("3"));
    }

    fn bare(method: &str, path: &str) -> Request {
        Request {
            method: method.into(),
            path: path.into(),
            headers: HashMap::new(),
            body: Vec::new(),
            rest: Vec::new(),
        }
    }

    #[test]
    fn route_path_strips_query() {
        assert_eq!(bare("GET", "/api/ports?live=1").route_path(), "/api/ports");
    }

    #[test]
    fn query_param_reads_one_value_out_of_the_query() {
        let req = bare("POST", "/api/voice/transcribe?engine=openai&x=1");
        assert_eq!(req.query_param("engine").as_deref(), Some("openai"));
        assert_eq!(req.query_param("x").as_deref(), Some("1"));
        assert_eq!(req.query_param("nope"), None);
        assert_eq!(
            bare("GET", "/a?flag").query_param("flag").as_deref(),
            Some("")
        );
        assert_eq!(bare("GET", "/a").query_param("engine"), None);
        assert_eq!(bare("GET", "/a?engineer=1").query_param("engine"), None);
    }

    #[test]
    fn query_param_percent_decodes_values() {
        let req = bare(
            "GET",
            "/api/agents/runs/all?group=agent&group_limit=3&group_more=adi-agent%3A10%2Cother%3A20",
        );
        assert_eq!(
            req.query_param("group_more").as_deref(),
            Some("adi-agent:10,other:20")
        );
        assert_eq!(
            bare("GET", "/a?q=hello+world%21%20%ZZ")
                .query_param("q")
                .as_deref(),
            Some("hello world! %ZZ")
        );
    }

    #[test]
    fn recognizes_a_websocket_upgrade() {
        let mut req = bare("GET", "/api/ws");
        assert!(!req.is_websocket_upgrade());
        req.headers.insert("upgrade".into(), "WebSocket".into());
        // Firefox sends the upgrade token in a list.
        req.headers
            .insert("connection".into(), "keep-alive, Upgrade".into());
        assert!(req.is_websocket_upgrade());
    }

    #[test]
    fn finds_the_head_terminator() {
        assert_eq!(find_head_end(b"GET / HTTP/1.1\r\n\r\nBODY"), Some(14));
        assert_eq!(find_head_end(b"GET / HTTP/1.1\r\n"), None);
    }
}
