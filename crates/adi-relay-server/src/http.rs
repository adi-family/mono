//! Minimal HTTP/1.1 request parsing and response writing, trimmed to exactly what the relay
//! needs: no SPA, no static assets, no WebSocket upgrade, no `Accept-Encoding` negotiation.
//! Mirrors `adi-webapp-api/src/http.rs`'s shape (every other service binary in this workspace
//! already does its own HTTP this way) without depending on that crate — this relay deliberately
//! isn't built on `adi-db` or `adi-config` at all (neither assumes `~/.adi/mono/` is installed,
//! which a self-hosting customer has not done), and that extends to not pulling in the app's own
//! HTTP layer either, which is tied to that crate's SPA-serving and 32 MiB upload limit.

use std::collections::HashMap;
use std::time::Duration;

use tokio::io::{
    AsyncBufRead, AsyncBufReadExt as _, AsyncReadExt as _, AsyncWriteExt as _, BufReader,
};
use tokio::net::TcpStream;

use crate::{Response, err};

const MAX_HEAD: usize = 16 * 1024;

/// How long a sender may send nothing. This bounds a single read, and a request can be stretched
/// over as many reads as it has bytes, so its head and its body each have a limit in all as well.
const READ_TIMEOUT: Duration = Duration::from_secs(15);

/// How long a head may take in all. One of [`MAX_HEAD`] is in time at 550 bytes a second.
const HEAD_TIMEOUT: Duration = Duration::from_secs(30);

/// How long a body may take in all, unless [`body_timeout`] gives it longer.
const BODY_TIMEOUT: Duration = Duration::from_secs(60);

/// The slowest that the largest body allowed may come in, in bytes a second.
const SLOWEST_BODY: u64 = 16 * 1024;

/// How long an answer may take to be read in all. A node gives up on a poll after 40 seconds
/// (`adi_relay::register::LONG_POLL_TIMEOUT`), so whoever still wants the answer has it by then.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(60);

/// The longest line that a chunk's size needs: the 16 digits of the biggest one, and a CRLF.
const SIZE_LINE: usize = 16 + 2;

/// How much a refused sender may go on sending before the connection is closed on it (see
/// [`refuse`]). More than the body of a webhook is likely to be: GitHub's stop at 25 MB.
const MAX_UNREAD: u64 = 32 << 20;

/// A parsed request, headers lowercase, query string left inside `path`.
#[derive(Debug)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl Request {
    #[must_use]
    pub fn route_path(&self) -> &str {
        self.path.split('?').next().unwrap_or(&self.path)
    }

    #[must_use]
    pub fn query_param(&self, name: &str) -> Option<&str> {
        let query = self.path.split_once('?').map(|(_, q)| q)?;
        query.split('&').find_map(|pair| {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            (key == name).then_some(value)
        })
    }

    #[must_use]
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
}

/// Read one request, enforcing `max_body_bytes` on the body (the mode's own limit, not a fixed
/// constant, since public and enterprise instances disagree on it). `Ok(None)` means either the
/// peer closed while idle, or the request was refused, because its body is over the limit, its end
/// cannot be told, or it takes too long to arrive. A refusal is answered inline here, without
/// waiting for the rest of the request, rather than left to the caller: the alternative (bailing
/// with an `Err` and leaving the connection to just close) is indistinguishable from a crash to the
/// client, and over a reverse proxy (Caddy in front of this in every deployment) surfaces as a bare
/// `502` instead.
///
/// A chunked body comes out decoded, and the headers then describe it as it is: with its length,
/// and with no word of chunks that whoever replays the request would look for in it.
///
/// # Errors
/// I/O, a silent peer, an oversized head, or a connection closed before the whole request arrived.
pub async fn read_request(
    stream: &mut TcpStream,
    max_body_bytes: u64,
) -> anyhow::Result<Option<Request>> {
    let mut buf = Vec::new();
    let reading = read_head(stream, &mut buf);
    let Ok(head) = tokio::time::timeout(HEAD_TIMEOUT, reading).await else {
        let (method, path, _) = parse_head(&buf);
        refuse(stream, &method, &path, &too_slow()).await?;
        return Ok(None);
    };
    let Some(head_end) = head? else {
        return Ok(None);
    };

    let (method, path, mut headers) = parse_head(&buf[..head_end]);

    let early = &buf[head_end + 4..]; // past the "\r\n\r\n"
    let incoming = BufReader::new(early.chain(&mut *stream));
    let reading = read_body(&headers, incoming, max_body_bytes);
    let read = tokio::time::timeout(body_timeout(max_body_bytes), reading).await;
    let body = match read.unwrap_or_else(|_| Err(BodyError::Refused(too_slow()))) {
        Ok(body) => body,
        Err(BodyError::Refused(refusal)) => {
            refuse(stream, &method, &path, &refusal).await?;
            return Ok(None);
        }
        Err(BodyError::Lost(error)) => return Err(error),
    };
    let chunked = headers.remove("transfer-encoding").is_some();
    if chunked {
        headers.remove("trailer");
    }
    if chunked || headers.contains_key("content-length") {
        headers.insert("content-length".to_string(), body.len().to_string());
    }

    Ok(Some(Request {
        method,
        path,
        headers,
        body,
    }))
}

/// Read a head into `buf`, with whatever came right behind it, and say where it ends. `None` means
/// that the peer closed without sending anything.
async fn read_head(stream: &mut TcpStream, buf: &mut Vec<u8>) -> anyhow::Result<Option<usize>> {
    let mut chunk = [0u8; 2048];
    loop {
        let n = tokio::time::timeout(READ_TIMEOUT, stream.read(&mut chunk)).await??;
        if n == 0 {
            anyhow::ensure!(buf.is_empty(), "connection closed mid-head");
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(end) = find_head_end(buf) {
            return Ok(Some(end));
        }
        anyhow::ensure!(buf.len() <= MAX_HEAD, "request head too large");
    }
}

/// How long a body may take in all on a relay that takes up to `max_body_bytes` of it. The
/// 256 KiB of a public relay are in time for [`BODY_TIMEOUT`] at 4.3 KiB a second. A higher limit
/// would leave its largest bodies ever less time for each byte, so from 960 KiB on they have as long
/// as they need at [`SLOWEST_BODY`]: 128 s for 2 MiB.
fn body_timeout(max_body_bytes: u64) -> Duration {
    BODY_TIMEOUT.max(Duration::from_secs(max_body_bytes / SLOWEST_BODY))
}

/// Why there is no body to hand on.
#[derive(Debug)]
enum BodyError {
    /// The request is not taken, and this is what its sender is told.
    Refused(Response),
    /// The connection failed, went silent or closed before the whole body had arrived.
    Lost(anyhow::Error),
}

impl From<anyhow::Error> for BodyError {
    fn from(error: anyhow::Error) -> Self {
        Self::Lost(error)
    }
}

fn bad_request(message: &str) -> BodyError {
    BodyError::Refused(err(400, "bad_request", message))
}

fn broken_chunks() -> BodyError {
    bad_request("the request's chunked framing is broken, or longer than this relay reads")
}

fn too_large() -> BodyError {
    BodyError::Refused(err(
        413,
        "payload_too_large",
        "request is over this relay's body limit",
    ))
}

fn too_slow() -> Response {
    err(
        408,
        "request_timeout",
        "the request did not arrive in the time that this relay gives it",
    )
}

/// The body of a request with these `headers`, out of what is `incoming` after its head.
///
/// A length that cannot be told is never taken for zero, nor a body that stops short for a whole
/// one: the webhook would be queued without its payload, or with half of it, and its sender told
/// that all went well. Chunks are decoded, where `adi-webapp-api`'s reader asks for a length
/// instead, because the senders here are other people's services, which nobody can ask to change.
async fn read_body(
    headers: &HashMap<String, String>,
    mut incoming: impl AsyncBufRead + Unpin,
    max_body_bytes: u64,
) -> Result<Vec<u8>, BodyError> {
    let length = headers.get("content-length");
    let coding = headers.get("transfer-encoding");
    match (length, coding) {
        (None, None) => Ok(Vec::new()),
        (Some(length), None) => {
            let length = declared_length(length)
                .ok_or_else(|| bad_request("the request's Content-Length is not one number"))?;
            if length > max_body_bytes {
                return Err(too_large());
            }
            let mut body = Vec::new();
            read_exactly(&mut incoming, length, &mut body).await?;
            Ok(body)
        }
        (None, Some(coding)) if coding.eq_ignore_ascii_case("chunked") => {
            read_chunks(&mut incoming, max_body_bytes).await
        }
        (None, Some(_)) => Err(BodyError::Refused(err(
            501,
            "not_implemented",
            "the only Transfer-Encoding this relay takes is chunked",
        ))),
        (Some(_), Some(_)) => Err(bad_request(
            "the request has both a Content-Length and a Transfer-Encoding",
        )),
    }
}

/// The one length that a `Content-Length` names, however often it repeats it (RFC 9110 §8.6).
fn declared_length(value: &str) -> Option<u64> {
    let mut lengths = value.split(',').map(|length| number(length.trim(), 10));
    let length = lengths.next()??;
    lengths.all(|other| other == Some(length)).then_some(length)
}

/// `digits` in base `radix`, if that is all they are: `from_str_radix` alone would take a `+`. What
/// is too big for a `u64` comes out as the biggest one, which is over any limit as well.
fn number(digits: &str, radix: u32) -> Option<u64> {
    let plain = !digits.is_empty() && digits.chars().all(|c| c.is_digit(radix));
    plain.then(|| u64::from_str_radix(digits, radix).unwrap_or(u64::MAX))
}

/// Decode a chunked body (RFC 9112 §7.1), leaving out its extensions and trailers.
async fn read_chunks(
    incoming: &mut (impl AsyncBufRead + Unpin),
    max_body_bytes: u64,
) -> Result<Vec<u8>, BodyError> {
    let mut body = Vec::new();
    // What the extensions and trailers may take, all of them together. Each chunk gives back what
    // its size line needs, or a body in many small ones would run out without having any of either.
    let mut spare = MAX_HEAD;
    loop {
        let line = framing_line(incoming, &mut spare).await?;
        let size = chunk_size(&line).ok_or_else(broken_chunks)?;
        if size == 0 {
            break;
        }
        if size > max_body_bytes - body.len() as u64 {
            return Err(too_large());
        }
        read_exactly(incoming, size + 2, &mut body).await?;
        if !body.ends_with(b"\r\n") {
            return Err(broken_chunks());
        }
        body.truncate(body.len() - 2);
        spare = MAX_HEAD.min(spare + SIZE_LINE);
    }
    while !framing_line(incoming, &mut spare).await?.is_empty() {}
    Ok(body)
}

/// The size in a chunk's first line, ahead of any extension.
fn chunk_size(line: &[u8]) -> Option<u64> {
    let size = std::str::from_utf8(line.split(|&b| b == b';').next()?).ok()?;
    number(size.trim_end_matches([' ', '\t']), 16)
}

/// The next line of chunked framing, without the CRLF that ends it, paid for out of `spare`.
async fn framing_line(
    incoming: &mut (impl AsyncBufRead + Unpin),
    spare: &mut usize,
) -> Result<Vec<u8>, BodyError> {
    let mut line = Vec::new();
    while !line.ends_with(b"\n") {
        let piece = arrived(incoming).await?;
        let end = piece.iter().position(|&b| b == b'\n');
        let taken = end.map_or(piece.len(), |lf| lf + 1);
        *spare = spare.checked_sub(taken).ok_or_else(broken_chunks)?;
        line.extend_from_slice(&piece[..taken]);
        incoming.consume(taken);
    }
    if !line.ends_with(b"\r\n") {
        return Err(broken_chunks());
    }
    line.truncate(line.len() - 2);
    Ok(line)
}

/// Append the next `length` bytes to `body`.
async fn read_exactly(
    incoming: &mut (impl AsyncBufRead + Unpin),
    length: u64,
    body: &mut Vec<u8>,
) -> anyhow::Result<()> {
    let mut rest = incoming.take(length);
    while rest.limit() > 0 {
        let piece = arrived(&mut rest).await?;
        let taken = piece.len();
        body.extend_from_slice(piece);
        rest.consume(taken);
    }
    Ok(())
}

/// What has arrived of a body that is not over yet, once there is any.
async fn arrived(incoming: &mut (impl AsyncBufRead + Unpin)) -> anyhow::Result<&[u8]> {
    let piece = tokio::time::timeout(READ_TIMEOUT, incoming.fill_buf()).await??;
    anyhow::ensure!(!piece.is_empty(), "connection closed mid-body");
    Ok(piece)
}

/// Log and answer a request that goes no further, then read and drop what its sender is still
/// sending, up to [`MAX_UNREAD`] and [`READ_TIMEOUT`]. Closing a socket with bytes unread resets
/// the connection, and a sender in the middle of its body would see that in place of the answer
/// (RFC 9112 §9.6).
async fn refuse(
    stream: &mut TcpStream,
    method: &str,
    path: &str,
    refusal: &Response,
) -> anyhow::Result<()> {
    // Only at debug, since anybody can have a request refused, and without its query, where a
    // sender may have put a token.
    let route = path.split('?').next().unwrap_or(path);
    tracing::debug!(
        %method,
        path = %route,
        status = refusal.status,
        answer = %refusal.body,
        "refused a request"
    );
    write_json(stream, refusal.status, &refusal.body).await?;
    let mut unread = stream.take(MAX_UNREAD);
    let mut sink = tokio::io::sink();
    let _ = tokio::time::timeout(READ_TIMEOUT, tokio::io::copy(&mut unread, &mut sink)).await;
    Ok(())
}

fn find_head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn parse_head(head: &[u8]) -> (String, String, HashMap<String, String>) {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.split("\r\n");
    let mut request_line = lines.next().unwrap_or_default().split_whitespace();
    let method = request_line.next().unwrap_or_default().to_string();
    let path = request_line.next().unwrap_or("/").to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let name = name.trim().to_ascii_lowercase();
            let value = value.trim();
            // A repeated header keeps its last value. These two say where the body ends, so of them
            // `read_body` has to see every one, as the list that RFC 9110 §5.3 makes of them.
            let value = match headers.get(&name) {
                Some(earlier)
                    if matches!(name.as_str(), "content-length" | "transfer-encoding") =>
                {
                    format!("{earlier}, {value}")
                }
                _ => value.to_string(),
            };
            headers.insert(name, value);
        }
    }
    (method, path, headers)
}

/// Write a JSON response and close the connection — every response this service ever sends.
///
/// # Errors
/// Fails if the socket write fails, or the peer takes too long to read the response.
pub async fn write_json(stream: &mut TcpStream, status: u16, json: &str) -> anyhow::Result<()> {
    write_answer(stream, status, "application/json", json).await
}

/// Write a plain-text response — only `GET /healthz` uses this.
///
/// # Errors
/// Fails if the socket write fails, or the peer takes too long to read the response.
pub async fn write_text(stream: &mut TcpStream, status: u16, text: &str) -> anyhow::Result<()> {
    write_answer(stream, status, "text/plain", text).await
}

/// Write an HTML response — the browser-facing callback-ingress page
/// (`routes::callback_ingress`), the one place this service renders anything for a human to
/// read rather than a machine to parse.
///
/// # Errors
/// Fails if the socket write fails, or the peer takes too long to read the response.
pub async fn write_html(stream: &mut TcpStream, status: u16, html: &str) -> anyhow::Result<()> {
    write_answer(stream, status, "text/html", html).await
}

/// Write one answer, within [`ANSWER_TIMEOUT`], and close the connection.
///
/// How fast an answer goes out is up to whoever reads it. Until then it is held in memory along with
/// the connection, and any key at all can ask a public relay for megabytes and not read them.
async fn write_answer(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &str,
) -> anyhow::Result<()> {
    let reason = reason_phrase(status);
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}; charset=utf-8\r\n\
         Content-Length: {len}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\
         \r\n",
        len = body.len(),
    );
    let writing = async {
        stream.write_all(head.as_bytes()).await?;
        stream.write_all(body.as_bytes()).await?;
        stream.flush().await
    };
    let Ok(written) = tokio::time::timeout(ANSWER_TIMEOUT, writing).await else {
        // After an ordinary close the kernel would keep its part of the answer, up to a few
        // megabytes, and go on offering it to the peer.
        let _ = stream.set_zero_linger();
        anyhow::bail!("the answer was not read in time");
    };
    written?;
    let _ = stream.shutdown().await;
    Ok(())
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        402 => "Payment Required",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        _ => "Unknown",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    /// The bug this guards against: before this, an over-limit `Content-Length` made
    /// `read_request` `bail!`, which `main.rs::handle` propagated as a plain connection close —
    /// no response at all, which a reverse proxy in front (Caddy, in every real deployment)
    /// turns into a bare `502` instead of the `413 payload_too_large` the wire contract promises.
    /// Found deploying ADI-MONO-224's live instances and reproduced here against a real socket,
    /// the same way the relay actually receives a request.
    #[tokio::test]
    async fn an_over_limit_content_length_answers_413_over_the_wire_instead_of_just_closing() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept");
            read_request(&mut stream, 10).await
        });

        let mut client = TcpStream::connect(addr).await.expect("connect");
        client
            .write_all(b"POST /h/wh_x HTTP/1.1\r\nContent-Length: 11\r\n\r\nhello world")
            .await
            .expect("write");

        let mut response = Vec::new();
        client.read_to_end(&mut response).await.expect("read");
        let text = String::from_utf8_lossy(&response);
        assert!(
            text.starts_with("HTTP/1.1 413 Payload Too Large"),
            "got: {text}"
        );
        assert!(text.contains("payload_too_large"), "got: {text}");

        drop(client);
        // The server side sees this as "nothing more to do" (it already answered), not an error.
        assert!(matches!(server.await.expect("task"), Ok(None)));
    }

    /// Both ends of a connection: the sender's, then the relay's.
    async fn connection() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let sender = TcpStream::connect(addr).await.expect("connect");
        let (stream, _) = listener.accept().await.expect("accept");
        (sender, stream)
    }

    /// How `request` is read, and what its sender is answered: one that looks for an answer only
    /// once it has sent everything.
    async fn exchange(request: &str) -> (anyhow::Result<Option<Request>>, String) {
        let (mut sender, mut stream) = connection().await;
        let reading = async move { read_request(&mut stream, 10).await };
        let sending = async move {
            sender.write_all(request.as_bytes()).await.expect("send");
            let mut answer = String::new();
            sender.read_to_string(&mut answer).await.expect("read");
            answer
        };
        tokio::join!(reading, sending)
    }

    /// Closing on a sender in the middle of its body resets its connection, and it reports that
    /// instead of the answer.
    #[tokio::test]
    async fn a_refusal_reaches_a_sender_that_is_still_sending_its_body() {
        // More than the socket buffers hold, so the answer is written before the body is.
        let body = "b".repeat(8 << 20);
        for framing in [
            format!("Content-Length: {}\r\n\r\n", body.len()),
            format!("Transfer-Encoding: chunked\r\n\r\n{:x}\r\n", body.len()),
        ] {
            let request = format!("POST /h/wh_x HTTP/1.1\r\n{framing}{body}");
            let (read, answer) = exchange(&request).await;
            assert!(answer.starts_with("HTTP/1.1 413 "), "got: {answer}");
            assert!(matches!(read, Ok(None)));
        }
    }

    /// Anybody can announce a body that is refused, and then send nothing more, or a byte now and
    /// then. Unlike a body that is wanted, one that is only dropped has [`READ_TIMEOUT`] in all.
    #[tokio::test(start_paused = true)]
    async fn a_refused_sender_cannot_hold_on_to_its_connection() {
        for every in [READ_TIMEOUT * 100, READ_TIMEOUT / 100] {
            let (mut sender, mut stream) = connection().await;
            let request = b"POST /h/wh_x HTTP/1.1\r\nContent-Length: 99999999\r\n\r\n";
            sender.write_all(request).await.expect("send");
            // A paused clock does not wait for what is still on its way, so there must be nothing.
            let mut arrived = [0; 128];
            while stream.peek(&mut arrived).await.expect("peek") < request.len() {
                tokio::task::yield_now().await;
            }

            let staying = async {
                loop {
                    tokio::time::sleep(every).await;
                    sender.write_all(b"b").await.expect("send");
                }
            };
            let reading = read_request(&mut stream, 10);
            let read = tokio::select! {
                read = tokio::time::timeout(READ_TIMEOUT * 2, reading) => read,
                () = staying => unreachable!("it never leaves"),
            };
            let read = read.unwrap_or_else(|_| panic!("still held, a byte every {every:?}"));
            assert!(matches!(read, Ok(None)));
        }
    }

    /// The clock alone would let a fast sender push gigabytes through before it runs out.
    #[tokio::test]
    async fn a_refused_sender_cannot_go_on_sending_for_ever() {
        let (mut sender, mut stream) = connection().await;
        let flood = async {
            let head = b"POST /h/wh_x HTTP/1.1\r\nContent-Length: 134217728\r\n\r\n";
            sender.write_all(head).await.expect("send");
            let mebibyte = vec![b'b'; 1 << 20];
            for _ in 0..128 {
                sender.write_all(&mebibyte).await.expect("send");
            }
        };
        let read = tokio::select! {
            read = read_request(&mut stream, 10) => read,
            () = flood => panic!("the relay read 128 MiB only to drop them"),
        };
        assert!(matches!(read, Ok(None)));
    }

    /// A chunked body never says how long it is going to be. The sender of this one is not done,
    /// and waits for an answer before it goes on.
    #[tokio::test]
    async fn a_chunked_body_is_refused_as_soon_as_its_chunks_add_up_to_too_much() {
        let request = "POST /h/wh_x HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n\
                       6\r\nhello \r\n5\r\nwo";
        let (read, answer) = exchange(request).await;
        assert!(answer.starts_with("HTTP/1.1 413 "), "got: {answer}");
        assert!(answer.contains("payload_too_large"), "got: {answer}");
        assert!(matches!(read, Ok(None)));
    }

    #[tokio::test]
    async fn a_length_given_twice_is_handed_on_once() {
        for lengths in ["5\r\ncontent-length: 5", "5, 5"] {
            let request =
                format!("POST /h/wh_x HTTP/1.1\r\nContent-Length: {lengths}\r\n\r\nhello");
            let (read, _) = exchange(&request).await;
            let request = read.expect("read").expect("a request");
            assert_eq!(request.body, b"hello");
            assert_eq!(request.header("content-length"), Some("5"));
        }
    }

    /// What `wire` decodes to as a chunked body of at most ten thousand bytes that arrives
    /// `at_once` bytes at a time, or the status it is refused with.
    async fn decoded(wire: &str, at_once: usize) -> Result<String, u16> {
        let incoming = BufReader::with_capacity(at_once, wire.as_bytes());
        match read_body(&chunked(), incoming, 10_000).await {
            Ok(body) => Ok(String::from_utf8(body).expect("text")),
            Err(BodyError::Refused(refusal)) => Err(refusal.status),
            Err(BodyError::Lost(error)) => panic!("{wire:.40?}: {error}"),
        }
    }

    fn chunked() -> HashMap<String, String> {
        HashMap::from([("transfer-encoding".to_string(), "chunked".to_string())])
    }

    #[tokio::test]
    async fn a_chunked_body_is_decoded_however_its_bytes_are_cut_into_reads() {
        for (wire, body) in [
            ("0\r\n\r\n", ""),
            ("5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n", "hello world"),
            (
                "005;a=\"b\";c\r\nhello\r\n1 \t\r\n!\r\n00;d\r\n\r\n",
                "hello!",
            ),
            ("1\r\n!\r\n0\r\nX-Sum: 1\r\nX-More: 2\r\n\r\n", "!"),
            // Data that looks like framing, and a second request behind the end of this one.
            ("9\r\n0\r\n\r\n5\r\nx\r\n0\r\n\r\n", "0\r\n\r\n5\r\nx"),
            ("1\r\n!\r\n0\r\n\r\nGET / HTTP/1.1\r\n\r\n", "!"),
        ] {
            for at_once in [1, 2, 3, 5, 8192] {
                assert_eq!(
                    decoded(wire, at_once).await,
                    Ok(body.to_string()),
                    "{wire:?}, {at_once} at once"
                );
            }
        }
    }

    #[tokio::test]
    async fn broken_chunked_framing_is_refused() {
        for (wire, status) in [
            ("\r\nhello\r\n0\r\n\r\n", 400),
            (";5\r\nhello\r\n0\r\n\r\n", 400),
            ("five\r\nhello\r\n0\r\n\r\n", 400),
            ("+5\r\nhello\r\n0\r\n\r\n", 400),
            ("0x5\r\nhello\r\n0\r\n\r\n", 400),
            ("5 5\r\nhello\r\n0\r\n\r\n", 400),
            ("5\nhello\r\n0\r\n\r\n", 400),
            ("5\r\nhello\n0\r\n\r\n", 400),
            ("5\r\nhello world\r\n0\r\n\r\n", 400),
            ("5\r\nhello\r\n0\r\nX-Sum: 1\n\r\n", 400),
            // Sizes that are well-formed, up to one that no integer here can hold.
            ("2711\r\nhello\r\n0\r\n\r\n", 413),
            ("ffffffffffffffff\r\nhello\r\n0\r\n\r\n", 413),
            ("10000000000000005\r\nhello\r\n0\r\n\r\n", 413),
        ] {
            assert_eq!(decoded(wire, 8192).await, Err(status), "{wire:?}");
        }
    }

    /// Extensions and trailers are nothing but bytes to be read for nobody, so there is an end to
    /// them. The framing that a body needs is another matter, however much there is of it.
    #[tokio::test]
    async fn only_framing_that_a_body_does_not_need_can_be_too_much() {
        let small_chunks = "1\r\nx\r\n".repeat(10_000);
        let body = decoded(&format!("{small_chunks}0\r\n\r\n"), 8192).await;
        assert_eq!(body, Ok("x".repeat(10_000)));

        let padding = "p".repeat(100);
        let trailers = format!("X: {padding}\r\n").repeat(200);
        for flood in [
            format!("1;{padding}\r\nx\r\n").repeat(200) + "0\r\n\r\n",
            format!("0\r\n{trailers}\r\n"),
            // Chunks do not save up for trailers.
            format!("{small_chunks}0\r\n{trailers}\r\n"),
            // Lines without an end.
            format!("1;{}", padding.repeat(200)),
            format!("0\r\n{}", padding.repeat(200)),
            "0".repeat(20_000),
        ] {
            assert_eq!(decoded(&flood, 8192).await, Err(400), "{flood:.20?}");
        }
    }

    /// Have a sender write each of `pieces` when it is due on a paused clock, and stay until it has
    /// an answer or the relay is done with it: what is read of its request, how long the relay took
    /// over that, and what the sender is answered.
    async fn paced<'a>(
        pieces: impl Iterator<Item = (Duration, &'a [u8])>,
        max_body_bytes: u64,
    ) -> (anyhow::Result<Option<Request>>, Duration, String) {
        let (sender, stream) = connection().await;
        let stream = stream.into_std().expect("a std socket");
        let relays_end = stream.try_clone().expect("a second handle");
        let mut stream = TcpStream::from_std(stream).expect("a tokio socket");
        let (mut answers, mut sends) = sender.into_split();
        let began = tokio::time::Instant::now();

        let reading = async {
            let read = read_request(&mut stream, max_body_bytes).await;
            let took = began.elapsed();
            let _ = stream.shutdown().await;
            (read, took)
        };
        let sending = async move {
            for (due, piece) in pieces {
                tokio::time::sleep_until(began + due).await;
                sends.write_all(piece).await.expect("send");
                // The clock runs on as soon as nobody has anything to do, and it knows nothing of
                // bytes that are still on their way. So nobody gets a turn until they are there.
                let mut there = vec![0; piece.len()];
                while !matches!(relays_end.peek(&mut there), Ok(n) if n == piece.len()) {
                    std::thread::yield_now();
                }
            }
            std::future::pending::<()>().await;
        };
        let asking = async move {
            let mut answer = String::new();
            tokio::select! {
                read = answers.read_to_string(&mut answer) => read.expect("read the answer"),
                () = sending => unreachable!("it does not leave by itself"),
            };
            answer
        };
        let ((read, took), answer) = tokio::join!(reading, asking);
        (read, took, answer)
    }

    /// A byte now and then is in time for [`READ_TIMEOUT`] every time, and with only that to stop
    /// it, a request can be made to last for weeks.
    #[tokio::test(start_paused = true)]
    async fn a_request_that_trickles_in_is_answered_408_once_its_time_is_up() {
        const HEAD: &str = "POST /h/wh_x HTTP/1.1\r\n";
        for (start, more, limit) in [
            ("X-Note: ", "x", 30),
            ("Content-Length: 10000\r\n\r\n", "x", 60),
            ("Transfer-Encoding: chunked\r\n\r\n", "1\r\nx\r\n", 60),
        ] {
            let pieces = [HEAD, start].into_iter().chain(std::iter::repeat(more));
            let every = Duration::from_millis(100);
            let pieces = (0..)
                .zip(pieces)
                .map(|(i, piece)| (every * i, piece.as_bytes()));
            let (read, took, answer) = paced(pieces, 10_000).await;

            let read = read.map(|request| request.is_some());
            assert!(
                answer.starts_with("HTTP/1.1 408 Request Timeout\r\n"),
                "{start:?}: {answer:?} after {took:?}, {read:?}"
            );
            assert!(answer.contains("request_timeout"), "{answer}");
            assert!(matches!(read, Ok(false)), "{start:?}: {read:?}");
            // The sender may stay a while after its answer, but not for as long as it likes.
            let limit = Duration::from_secs(limit);
            assert!(took >= limit, "{start:?}: only had {took:?}");
            assert!(
                took < limit + READ_TIMEOUT + every * 5,
                "{start:?}: had {took:?}"
            );
        }
    }

    /// A client may open a connection ahead of the request it is for, and would take a 408 for the
    /// answer to that request.
    #[tokio::test(start_paused = true)]
    async fn a_sender_that_goes_silent_is_let_go_without_an_answer() {
        for sent in [
            None,
            Some("POST /h/wh_x HTTP/1.1\r\n"),
            Some("POST /h/wh_x HTTP/1.1\r\nContent-Length: 10\r\n\r\nhell"),
        ] {
            let pieces = sent.map(|sent| (Duration::ZERO, sent.as_bytes()));
            let (read, took, answer) = paced(pieces.into_iter(), 10).await;
            assert!(read.is_err(), "{sent:?}: {read:?}");
            assert_eq!(answer, "", "{sent:?}");
            assert!(took < READ_TIMEOUT * 2, "{sent:?}: held for {took:?}");
        }
    }

    /// `bytes`, a KiB at a time, with the last of them due at `end`.
    fn evenly(bytes: &[u8], end: Duration) -> impl Iterator<Item = (Duration, &[u8])> {
        let pieces = bytes.chunks(1024);
        let gaps = u32::try_from(pieces.len()).expect("a few") - 1;
        (0..).map(move |i| end * i / gaps).zip(pieces)
    }

    /// The limits are there for whoever sends slowly on purpose. A sender on a very slow line is
    /// within them, even with the largest head and the largest body that are allowed.
    #[tokio::test(start_paused = true)]
    async fn a_sender_that_is_slow_but_steady_is_not_cut_off() {
        for (max_body_bytes, limit) in [(256 << 10, 60), (2 << 20, 128)] {
            let head = format!(
                "POST /h/wh_x HTTP/1.1\r\nContent-Length: {max_body_bytes}\r\n{:X<16000}: x\r\n\r\n",
                ""
            );
            let head_sent = Duration::from_secs(29);
            let body = vec![b'b'; max_body_bytes];
            let body_took = Duration::from_secs(limit - 1);
            let body_pieces = evenly(&body, body_took).map(|(due, piece)| (head_sent + due, piece));
            let pieces = evenly(head.as_bytes(), head_sent).chain(body_pieces);

            let (read, took, answer) = paced(pieces, max_body_bytes as u64).await;
            assert_eq!(answer, "", "{max_body_bytes}");
            let request = read.expect("read").expect("a request");
            assert_eq!(request.body.len(), max_body_bytes);
            assert!(took >= head_sent + body_took, "{took:?}");
        }
    }

    #[test]
    fn parses_method_path_and_headers() {
        let head = b"POST /v1/endpoints HTTP/1.1\r\nHost: relay\r\nContent-Length: 3\r\n";
        let (method, path, headers) = parse_head(head);
        assert_eq!(method, "POST");
        assert_eq!(path, "/v1/endpoints");
        assert_eq!(headers.get("host").map(String::as_str), Some("relay"));
        assert_eq!(headers.get("content-length").map(String::as_str), Some("3"));
    }

    fn bare(method: &str, path: &str) -> Request {
        Request {
            method: method.into(),
            path: path.into(),
            headers: HashMap::new(),
            body: Vec::new(),
        }
    }

    #[test]
    fn route_path_strips_query() {
        assert_eq!(bare("GET", "/v1/pull?batch=10").route_path(), "/v1/pull");
    }

    #[test]
    fn query_param_reads_one_value() {
        let req = bare("GET", "/v1/pull?batch=10&x=1");
        assert_eq!(req.query_param("batch"), Some("10"));
        assert_eq!(req.query_param("nope"), None);
    }

    #[test]
    fn finds_the_head_terminator() {
        assert_eq!(find_head_end(b"GET / HTTP/1.1\r\n\r\nBODY"), Some(14));
        assert_eq!(find_head_end(b"GET / HTTP/1.1\r\n"), None);
    }
}
