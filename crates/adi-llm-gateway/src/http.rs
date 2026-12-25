//! The client leg: reading one request off a socket, and the two small writes that answer it
//! without an upstream (an error, and the index).
//!
//! Hand-rolled rather than a framework, for the same reason `adi-app` and `adi-hive` are: the
//! surface is one request per connection and the bytes are the point. What this reader must do
//! that theirs need not is keep the header list *in order and unfolded*, because every one of them
//! is about to be replayed at a provider that may well care — and accept a chunked request body,
//! because an SDK streaming a large prompt is entitled to send one.

use std::time::Duration;

use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpStream;

/// Cap the head so a client that never sends the blank line cannot grow memory.
const MAX_HEAD: usize = 64 * 1024;

/// Cap a buffered request body. A prompt carrying images and files is large but bounded; anything
/// past this is refused rather than truncated, so the provider never sees half a document.
const MAX_BODY: usize = 64 << 20;

/// So a silent client cannot hold a connection open forever. This bounds the *client* leg only —
/// how long a provider may take to answer is [`crate::proxy`]'s business, and much longer.
const READ_TIMEOUT: Duration = Duration::from_secs(60);

/// One request as it arrived: method, target, headers in the order and spelling they were sent,
/// and the fully buffered body.
#[derive(Debug)]
pub struct Request {
    pub method: String,
    pub target: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Request {
    /// One header's value, matched case-insensitively as HTTP/1.1 field names are.
    #[must_use]
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(field, _)| field.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

/// A socket being read one request at a time, holding whatever it read past the last one.
#[derive(Debug)]
pub struct Reader<'a> {
    stream: &'a mut TcpStream,
    buf: Vec<u8>,
}

impl<'a> Reader<'a> {
    #[must_use]
    pub fn new(stream: &'a mut TcpStream) -> Self {
        Self {
            stream,
            buf: Vec::new(),
        }
    }

    /// Read one request; `Ok(None)` if the peer closed without starting one.
    ///
    /// # Errors
    /// Fails on a socket error or timeout, an oversized head or body, a body that ends early, a
    /// malformed chunked encoding, or a head that does not say where the body ends or names a coding
    /// other than chunked. Such a head is answered here, with a `400`: a caller has no response left
    /// to write.
    pub async fn request(&mut self) -> anyhow::Result<Option<Request>> {
        let Some(head) = self.head().await? else {
            return Ok(None);
        };
        let (method, target, headers) = parse_head(&head);

        let body = match framing(&headers) {
            Ok(Framing::Chunked) => self.chunked_body().await?,
            Ok(Framing::Length(length)) => {
                anyhow::ensure!(
                    length <= MAX_BODY,
                    "request body of {length} bytes is over the {MAX_BODY}-byte limit"
                );
                self.take(length).await?
            }
            Err(problem) => return Err(self.refuse(problem).await),
        };

        Ok(Some(Request {
            method,
            target,
            headers,
            body,
        }))
    }

    /// Answer a request that will not be forwarded, and return the error that says why.
    ///
    /// Whatever its sender is still sending is read and dropped before this returns, up to
    /// [`MAX_BODY`] and [`READ_TIMEOUT`]. The caller closes the socket next, and closing one with
    /// bytes unread resets the connection: a sender in the middle of its body would get that in
    /// place of the answer (RFC 9112 §9.6).
    async fn refuse(&mut self, problem: &'static str) -> anyhow::Error {
        let body = serde_json::json!({"error": "bad request", "detail": problem}).to_string();
        // A failed write must not replace the reason the request was refused.
        let _ = write_json(self.stream, 400, "Bad Request", &body).await;
        let mut unread = (&mut *self.stream).take(MAX_BODY as u64);
        let mut sink = tokio::io::sink();
        let _ = tokio::time::timeout(READ_TIMEOUT, tokio::io::copy(&mut unread, &mut sink)).await;
        anyhow::anyhow!("answered 400: {problem}")
    }

    /// Read up to and including the blank line, returning the head without it.
    async fn head(&mut self) -> anyhow::Result<Option<Vec<u8>>> {
        loop {
            if let Some(end) = self.buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = self.buf.drain(..end + 4).collect::<Vec<_>>();
                return Ok(Some(head[..end].to_vec()));
            }
            anyhow::ensure!(self.buf.len() <= MAX_HEAD, "request head too large");
            if self.fill().await? == 0 {
                anyhow::ensure!(self.buf.is_empty(), "connection closed mid-head");
                return Ok(None);
            }
        }
    }

    /// Exactly `n` more bytes.
    async fn take(&mut self, n: usize) -> anyhow::Result<Vec<u8>> {
        while self.buf.len() < n {
            anyhow::ensure!(self.fill().await? > 0, "connection closed mid-body");
        }
        Ok(self.buf.drain(..n).collect())
    }

    /// One CRLF-terminated line, without the terminator.
    async fn line(&mut self) -> anyhow::Result<String> {
        loop {
            if let Some(end) = self.buf.windows(2).position(|w| w == b"\r\n") {
                let line = self.buf.drain(..end + 2).collect::<Vec<_>>();
                return Ok(String::from_utf8_lossy(&line[..end]).into_owned());
            }
            anyhow::ensure!(self.buf.len() <= MAX_HEAD, "chunk header too large");
            anyhow::ensure!(self.fill().await? > 0, "connection closed mid-chunk");
        }
    }

    /// RFC 9112 §7.1 chunked decoding, flattened into the same buffer a `Content-Length` body
    /// lands in — the upstream leg re-frames it either way, so the encoding is not carried across.
    async fn chunked_body(&mut self) -> anyhow::Result<Vec<u8>> {
        let mut body = Vec::new();
        loop {
            let header = self.line().await?;
            // A chunk size may carry extensions after a `;`, which nothing here needs.
            let size_text = header.split(';').next().unwrap_or_default().trim();
            let size = usize::from_str_radix(size_text, 16)
                .map_err(|_| anyhow::anyhow!("invalid chunk size {size_text:?}"))?;
            if size == 0 {
                // Trailers, then the blank line that ends them.
                while !self.line().await?.is_empty() {}
                return Ok(body);
            }
            anyhow::ensure!(
                body.len() + size <= MAX_BODY,
                "chunked request body is over the {MAX_BODY}-byte limit"
            );
            body.extend_from_slice(&self.take(size).await?);
            anyhow::ensure!(self.take(2).await? == b"\r\n", "chunk not CRLF-terminated");
        }
    }

    /// Read more bytes into the buffer; `0` means the peer closed.
    async fn fill(&mut self) -> anyhow::Result<usize> {
        let mut chunk = [0u8; 8192];
        let n = tokio::time::timeout(READ_TIMEOUT, self.stream.read(&mut chunk)).await??;
        self.buf.extend_from_slice(&chunk[..n]);
        Ok(n)
    }
}

/// How a request says where its body ends.
enum Framing {
    Length(usize),
    Chunked,
}

/// How the body of a request with these `headers` is framed.
///
/// A length that cannot be told is never taken for zero: the provider would get the request without
/// its body, and blame the client for leaving out what it did send. Nor is one of two lengths, or of
/// a length and chunks, picked over the other (RFC 9112 §6.3): the wrong one cuts the body short or
/// loses it whole. And `chunked` has to be the only coding, because no other is undone here and the
/// header is not forwarded: the provider would get compressed bytes with nothing to say so.
///
/// # Errors
/// The reason to refuse the request with.
fn framing(headers: &[(String, String)]) -> Result<Framing, &'static str> {
    let mut lengths = values(headers, "content-length");
    let length = lengths.next();
    if lengths.any(|other| Some(other) != length) {
        return Err("the request has two Content-Length headers that disagree");
    }
    let codings: Vec<_> = values(headers, "transfer-encoding").collect();
    match (codings.as_slice(), length) {
        ([], None) => Ok(Framing::Length(0)),
        ([], Some(length)) => length
            .parse()
            .map(Framing::Length)
            .map_err(|_| "the request's Content-Length is not a number of bytes"),
        (_, Some(_)) => Err("the request has both a Content-Length and a Transfer-Encoding"),
        ([coding], None) if coding.eq_ignore_ascii_case("chunked") => Ok(Framing::Chunked),
        (_, None) => Err("the request has a Transfer-Encoding other than chunked"),
    }
}

/// Split the raw head into method, target and headers, keeping the field names as sent.
fn parse_head(head: &[u8]) -> (String, String, Vec<(String, String)>) {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.split("\r\n");
    let mut request_line = lines.next().unwrap_or_default().split_whitespace();
    let method = request_line.next().unwrap_or_default().to_string();
    let target = request_line.next().unwrap_or("/").to_string();

    let headers = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(field, value)| (field.trim().to_string(), value.trim().to_string()))
        .collect();

    (method, target, headers)
}

/// Every value of one header, a line each and in order, its name matched case-insensitively.
fn values<'a>(headers: &'a [(String, String)], name: &str) -> impl Iterator<Item = &'a str> {
    headers
        .iter()
        .filter(move |(field, _)| field.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

/// Answer with a JSON document and close — the gateway's own replies, never a provider's.
///
/// # Errors
/// Fails if the socket write fails.
pub async fn write_json(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    body: &str,
) -> anyhow::Result<()> {
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {len}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\
         \r\n",
        len = body.len(),
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    /// Serve one request from a socket fed `raw`, so the reader is exercised over a real stream.
    async fn read_one(raw: &'static [u8]) -> Request {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let mut client = TcpStream::connect(addr).await.unwrap();
            client.write_all(raw).await.unwrap();
            client.flush().await.unwrap();
        });
        let (mut server, _) = listener.accept().await.unwrap();
        Reader::new(&mut server).request().await.unwrap().unwrap()
    }

    #[tokio::test]
    async fn reads_a_content_length_body_and_keeps_header_order() {
        let req = read_one(
            b"POST /anthropic/v1/messages HTTP/1.1\r\nHost: llm.adi\r\nX-Api-Key: k\r\n\
              Content-Length: 7\r\n\r\n{\"a\":1}",
        )
        .await;
        assert_eq!(req.method, "POST");
        assert_eq!(req.target, "/anthropic/v1/messages");
        assert_eq!(req.body, b"{\"a\":1}");
        assert_eq!(req.headers[0].0, "Host");
        assert_eq!(req.header("x-api-key"), Some("k"));
    }

    #[tokio::test]
    async fn decodes_a_chunked_body_into_the_same_buffer() {
        let chunks = "4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n";
        for coding in ["chunked", "Chunked"] {
            let (read, _) = send(&format!("Transfer-Encoding: {coding}\r\n"), chunks).await;
            assert_eq!(read.unwrap().unwrap().body, b"{\"a\":1}", "{coding}");
        }
    }

    /// How a request with `framing` for its headers and `body` behind them is read, and what its
    /// sender is answered once all of it is sent.
    async fn send(framing: &str, body: &str) -> (anyhow::Result<Option<Request>>, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut client = TcpStream::connect(addr).await.unwrap();
        let (mut server, _) = listener.accept().await.unwrap();
        let reading = async move { Reader::new(&mut server).request().await };
        let raw = format!("POST /anthropic/v1/messages HTTP/1.1\r\n{framing}\r\n{body}");
        let sending = async move {
            client.write_all(raw.as_bytes()).await.unwrap();
            let mut answer = String::new();
            client.read_to_string(&mut answer).await.unwrap();
            answer
        };
        tokio::join!(reading, sending)
    }

    #[tokio::test]
    async fn a_request_whose_length_cannot_be_told_is_refused_and_not_read_as_empty() {
        let plain = r#"{"a":1}"#;
        let chunks = "7\r\n{\"a\":1}\r\n0\r\n\r\n";
        let mut wrong = Vec::new();
        for (framing, body) in [
            ("Content-Length: abc\r\n", plain),
            ("Content-Length:\r\n", plain),
            ("Content-Length: -7\r\n", plain),
            ("Content-Length: 99999999999999999999\r\n", plain),
            ("Content-Length: 7\r\nContent-Length: 0\r\n", plain),
            ("Content-Length: 0\r\ncontent-length: 7\r\n", plain),
            (
                "Content-Length: 7\r\nTransfer-Encoding: chunked\r\n",
                chunks,
            ),
            (
                "Transfer-Encoding: chunked\r\nContent-Length: 7\r\n",
                chunks,
            ),
            ("Transfer-Encoding: gzip\r\n", plain),
            ("Transfer-Encoding: gzip, chunked\r\n", chunks),
            ("Transfer-Encoding: chunked, gzip\r\n", chunks),
            ("Transfer-Encoding: chunked, chunked\r\n", chunks),
            (
                "Transfer-Encoding: gzip\r\nTransfer-Encoding: chunked\r\n",
                chunks,
            ),
            (
                "Transfer-Encoding: chunked\r\ntransfer-encoding: gzip\r\n",
                chunks,
            ),
            ("Transfer-Encoding: x-chunked\r\n", chunks),
            ("Transfer-Encoding:\r\n", chunks),
        ] {
            let (read, answer) = send(framing, body).await;
            let answer = answer.lines().next().unwrap_or("no answer").to_string();
            // An error is what stops `Gateway::handle` before it looks for a provider.
            if answer != "HTTP/1.1 400 Bad Request" || read.is_ok() {
                let read = read.map(|request| request.map(|r| String::from_utf8(r.body).unwrap()));
                wrong.push(format!("{framing:?}: {answer}, body read as {read:?}"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// A sender does not look for an answer before it has sent everything, and a prompt is more
    /// than the socket holds. With what is left of it unread, closing would reset the connection.
    #[tokio::test]
    async fn a_refusal_reaches_a_sender_that_is_still_sending_its_body() {
        let prompt = "x".repeat(16 << 20);
        let (read, answer) = send("Content-Length: abc\r\n", &prompt).await;
        assert!(read.is_err());
        assert!(answer.starts_with("HTTP/1.1 400 "), "{answer}");
    }

    #[tokio::test]
    async fn a_length_that_leaves_no_doubt_is_read_as_before() {
        for (framing, body) in [
            ("Content-Length: 7\r\ncontent-length: 7\r\n", r#"{"a":1}"#),
            ("Content-Length: 0\r\n", ""),
            ("", ""),
        ] {
            let (read, answer) = send(framing, body).await;
            let request = read.unwrap().unwrap();
            assert_eq!(request.body, body.as_bytes(), "{framing:?}");
            assert_eq!(answer, "", "{framing:?}");
        }
    }
}
