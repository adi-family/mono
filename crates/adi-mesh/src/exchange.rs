//! One request from a peer and its answer: what the node side of the [gateway](crate::gateway) does
//! with a stream once it has let the request in.
//!
//! Not a [splice](crate::tunnel::splice), because what the gateway settled, it settled for one
//! request: who sent it, which is written into its head, and which local service it goes to. The
//! next request on the stream would reach that service with whatever identity its sender wrote. So
//! a request is forwarded up to where it ends, and what the peer sends after it is read and dropped.
//!
//! Both ends are told `Connection: close` too. To the peer that is a courtesy, so that it sends its
//! next request on a stream of its own instead of losing it here. It does not keep that request
//! out: a peer need not listen, and a service may not either. Bun's goes on answering on a
//! connection it was told is closing.
//!
//! What it does keep from being served as a request is a body. A service that leaves one unread, as
//! Python's `http.server` does with the body of a `GET`, reads its next request from where the body
//! starts, unless it was told that there is none. The handshake of a [WebSocket](opens_websocket)
//! cannot say `close`, so a request with a body is not taken for one. Nothing here protects a
//! service that neither reads a body nor heeds a `close`.

use std::io;

use adi_hive::proxy::forward_closing_response_head;
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt as _, AsyncRead, AsyncReadExt as _, AsyncWrite,
    AsyncWriteExt as _, BufReader, BufWriter, copy, sink,
};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tracing::debug;

/// The longest line of chunked framing that is read: a chunk's size with its extensions, or a
/// trailer. It caps what a line that never ends can cost.
const MAX_LINE: u64 = 8 * 1024;

/// Where a request ends, as its head tells it (RFC 9112 §6.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Body {
    /// This many bytes after the head: none, when the head names no body.
    Length(u64),
    /// After the chunk of size zero and the trailers behind it.
    Chunked,
}

impl Body {
    /// Read from a well-formed `head`. `None` when a service could find the end somewhere else, and
    /// take what is left of the body for a request of its own: the length is given twice, or not in
    /// plain digits, or beside a transfer coding; or the coding is not `chunked` alone, or stands in
    /// an HTTP/1.0 request, which has none.
    pub fn of(head: &[u8]) -> Option<Self> {
        let head = String::from_utf8_lossy(head);
        let lengths: Vec<_> = header_values(&head, "content-length").collect();
        let codings: Vec<_> = header_values(&head, "transfer-encoding").collect();
        match (lengths.as_slice(), codings.as_slice()) {
            ([], []) => Some(Self::Length(0)),
            // `parse` alone would take a `+`.
            ([length], []) if length.bytes().all(|b| b.is_ascii_digit()) => {
                length.parse().ok().map(Self::Length)
            }
            ([], [coding]) if coding.eq_ignore_ascii_case("chunked") => {
                let request_line = head.split("\r\n").next()?;
                request_line.ends_with(" HTTP/1.1").then_some(Self::Chunked)
            }
            _ => None,
        }
    }
}

/// Whether a request opens a WebSocket: a `GET` over HTTP/1.1 (RFC 6455 §4.1) that has no body and
/// asks to go on as nothing else.
///
/// It is the one request that does not tell the service to close, so nothing may stand behind its
/// head until the service has answered. A body would, and a service that leaves it unread serves it
/// as the next request.
///
/// Any other protocol on offer may be HTTP again. After a switch to `h2c` the stream would carry
/// request after request, and none of them would be read here.
pub fn opens_websocket(head: &[u8]) -> bool {
    let text = String::from_utf8_lossy(head);
    let request_line = text.split("\r\n").next().unwrap_or_default();
    let mut offered = header_values(&text, "upgrade")
        .flat_map(|value| value.split(','))
        .peekable();
    request_line.starts_with("GET ")
        && request_line.ends_with(" HTTP/1.1")
        && Body::of(head) == Some(Body::Length(0))
        && offered.peek().is_some()
        && offered.all(|protocol| protocol.trim().eq_ignore_ascii_case("websocket"))
}

/// Every value a well-formed `head` gives the header `name`.
///
/// Only the whitespace HTTP allows around a value is taken off. Whatever else is in it is for the
/// caller to refuse, because a service may not see past it.
fn header_values<'a>(head: &'a str, name: &'a str) -> impl Iterator<Item = &'a str> {
    head.split("\r\n")
        .skip(1)
        .map_while(|line| line.split_once(':'))
        .filter(move |(field, _)| field.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim_matches([' ', '\t']))
}

/// A peer's request, let in by the gateway and on its way to a local service.
#[derive(Debug)]
pub struct Admitted {
    /// The local service, connected, with the request's head already written to it.
    pub upstream: TcpStream,
    /// Where the request ends.
    pub body: Body,
    /// What arrived together with the head: some of the body, or all of it and more.
    pub early: Vec<u8>,
    /// Whether the request [opens a WebSocket](opens_websocket).
    pub upgrade: bool,
}

impl Admitted {
    /// Forward what is left of the request, and nothing after it, and hand back the answer.
    ///
    /// An upgrade is the exception, from the moment the service answers `101`: the connection has
    /// left HTTP, so there is no next request on it and the bytes flow both ways. Until then the
    /// peer's are held, because it takes only a header to ask for an upgrade, and a service that
    /// does not know the header answers the request like any other and reads the next.
    ///
    /// Both directions run at once. A service may not answer before it has the whole body, and a
    /// peer may not send the body before the service has said `100 Continue`.
    ///
    /// Errors are swallowed, as in [`crate::tunnel::splice`]: an exchange cut short is normal.
    pub async fn carry<S, R>(self, mut send: S, recv: R)
    where
        S: AsyncWrite + Unpin,
        R: AsyncRead + Unpin,
    {
        let (from_service, mut to_service) = self.upstream.into_split();
        let mut from_service = BufReader::new(from_service);
        let mut from_peer = BufReader::new(self.early.as_slice().chain(recv));
        let (answered, answer) = oneshot::channel();

        let response = async {
            let head = if self.upgrade {
                forward_upgrade_answer(&mut from_service, &mut send).await
            } else {
                forward_closing_response_head(&mut from_service, &mut send)
                    .await
                    .map(|()| false)
            };
            let _ = answered.send(matches!(head, Ok(true)));
            match head {
                Ok(_) => {
                    let _ = copy(&mut from_service, &mut send).await;
                }
                Err(e) => debug!(error = %e, "could not pass the answer on; ending the stream"),
            }
            let _ = send.shutdown().await;
        };

        let request = async {
            match copy_body(self.body, &mut from_peer, &mut to_service).await {
                Ok(()) => {
                    let switched = self.upgrade
                        && tokio::select! {
                            switched = answer => switched.unwrap_or(false),
                            // The peer left without waiting for the answer.
                            Ok([]) | Err(_) = from_peer.fill_buf() => false,
                        };
                    // What is dropped is still read to its end, because the peer's leaving is what
                    // the service is told below, and it must not be told sooner: Node and Bun
                    // abandon an answer when the client's half of the connection closes.
                    let _ = if switched {
                        copy(&mut from_peer, &mut to_service).await
                    } else {
                        copy(&mut from_peer, &mut sink()).await
                    };
                }
                Err(e) => debug!(error = %e, "could not pass the body on; ending the request"),
            }
            let _ = to_service.shutdown().await;
        };

        tokio::join!(response, request);
    }
}

/// Pass on the service's answer to an upgrade: up to the end of its head, or no further than its
/// first line when that is a `101`, since nothing in such an answer is changed. Returns whether it
/// was one.
///
/// [`forward_closing_response_head`] cannot be asked, because to it a `101` is an interim answer like
/// any other `1xx`, with the real one still to come.
async fn forward_upgrade_answer<S, P>(service: &mut S, peer: &mut P) -> anyhow::Result<bool>
where
    S: AsyncBufRead + Unpin,
    P: AsyncWrite + Unpin,
{
    loop {
        let mut head = Vec::new();
        service.read_until(b'\n', &mut head).await?;
        let status = String::from_utf8_lossy(&head)
            .split_ascii_whitespace()
            .nth(1)
            .and_then(|code| code.parse::<u16>().ok());
        match status {
            Some(101) => {
                peer.write_all(&head).await?;
                return Ok(true);
            }
            Some(100..=199) => {
                while !head.ends_with(b"\r\n\r\n")
                    && service.read_until(b'\n', &mut head).await? > 0
                {}
                peer.write_all(&head).await?;
            }
            _ => {
                forward_closing_response_head(&mut head.as_slice().chain(service), peer).await?;
                return Ok(false);
            }
        }
    }
}

/// Copy a request's body from the peer to the service, and nothing of what follows it.
///
/// Chunked framing is written anew instead of being passed on, so the service finds the end where it
/// was found here, however it reads an extension or a line break that is out of place. Extensions
/// and trailers are left out, as RFC 9112 §7.1 allows; a trailer could name the sender again.
///
/// # Errors
/// Any read or write error, or framing that is broken or stops halfway.
async fn copy_body<P, S>(body: Body, peer: &mut P, service: &mut S) -> io::Result<()>
where
    P: AsyncBufRead + Unpin,
    S: AsyncWrite + Unpin,
{
    if let Body::Length(length) = body {
        copy(&mut peer.take(length), service).await?;
        return Ok(());
    }
    let mut service = BufWriter::new(service);
    loop {
        let size = chunk_size(&framing_line(peer).await?).ok_or_else(broken_framing)?;
        service
            .write_all(format!("{size:x}\r\n").as_bytes())
            .await?;
        if size == 0 {
            break;
        }
        let copied = copy(&mut (&mut *peer).take(size), &mut service).await?;
        if copied < size || !framing_line(peer).await?.is_empty() {
            return Err(broken_framing());
        }
        service.write_all(b"\r\n").await?;
        service.flush().await?;
    }
    while !framing_line(peer).await?.is_empty() {}
    service.write_all(b"\r\n").await?;
    service.flush().await
}

/// The next line of chunked framing, without the CRLF that ends it.
async fn framing_line<P: AsyncBufRead + Unpin>(peer: &mut P) -> io::Result<Vec<u8>> {
    let mut line = Vec::new();
    peer.take(MAX_LINE).read_until(b'\n', &mut line).await?;
    if !line.ends_with(b"\r\n") {
        return Err(broken_framing());
    }
    line.truncate(line.len() - 2);
    Ok(line)
}

/// The size in a chunk's first line, ahead of any extension.
fn chunk_size(line: &[u8]) -> Option<u64> {
    let line = std::str::from_utf8(line).ok()?;
    let size = line.split(';').next()?.trim_end_matches([' ', '\t']);
    // `from_str_radix` alone would take a `+`.
    if !size.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u64::from_str_radix(size, 16).ok()
}

fn broken_framing() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "the request's chunked framing is broken",
    )
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;
    use std::time::Duration;

    use tokio::io::{DuplexStream, duplex, empty, split};
    use tokio::net::TcpListener;
    use tokio::time::timeout;

    use super::*;

    /// What a peer may send behind its own request: one more, in another machine's name.
    const FORGED: &str = "GET /forged HTTP/1.1\r\nX-Adi-Fleet-Petname: owner\r\n\r\n";

    /// A local service's end of a connection, and the gateway's.
    async fn connected() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .expect("bind a service");
        let addr = listener.local_addr().expect("its address");
        let (upstream, accepted) = tokio::join!(TcpStream::connect(addr), listener.accept());
        (accepted.expect("accept").0, upstream.expect("connect"))
    }

    /// Everything a service is sent of `sent`, of which the first `early` bytes came with the head.
    /// It answers nothing and leaves once the peer has.
    async fn forwarded(body: Body, sent: &[u8], early: usize) -> Vec<u8> {
        let (mut service, upstream) = connected().await;
        let (early, later) = sent.split_at(early);
        let admitted = Admitted {
            upstream,
            body,
            early: early.to_vec(),
            upgrade: false,
        };
        let serving = async move {
            let mut got = Vec::new();
            service.read_to_end(&mut got).await.expect("read it all");
            got
        };
        let ((), got) = tokio::join!(admitted.carry(sink(), later), serving);
        got
    }

    /// A request in the middle of its exchange: the service's end, and the peer's.
    async fn exchanging(body: Body, early: &str, upgrade: bool) -> (TcpStream, DuplexStream) {
        let (service, upstream) = connected().await;
        let (peer, stream) = duplex(64 * 1024);
        let (recv, send) = split(stream);
        let admitted = Admitted {
            upstream,
            body,
            early: early.as_bytes().to_vec(),
            upgrade,
        };
        tokio::spawn(admitted.carry(send, recv));
        (service, peer)
    }

    /// The next bytes from `from` have to be exactly `expected`.
    async fn arrives<R: AsyncRead + Unpin>(from: &mut R, expected: &str) {
        let mut got = vec![0; expected.len()];
        timeout(Duration::from_secs(10), from.read_exact(&mut got))
            .await
            .unwrap_or_else(|_| panic!("nothing came in place of {expected:?}"))
            .unwrap_or_else(|e| panic!("{e} in place of {expected:?}"));
        assert_eq!(String::from_utf8_lossy(&got), expected);
    }

    /// `from` has nothing more to give, and says so.
    async fn ends<R: AsyncRead + Unpin>(from: &mut R) {
        let mut rest = Vec::new();
        timeout(Duration::from_secs(10), from.read_to_end(&mut rest))
            .await
            .expect("it ends")
            .expect("it ends cleanly");
        assert_eq!(String::from_utf8_lossy(&rest), "");
    }

    #[tokio::test]
    async fn a_body_with_a_length_arrives_whole_and_nothing_behind_it_does() {
        let body: Vec<u8> = (0..100_000u32).map(|n| n.to_le_bytes()[0]).collect();
        let sent = [&body, FORGED.as_bytes()].concat();
        for early in [0, 1, 20_000, body.len(), body.len() + 10, sent.len()] {
            let got = forwarded(Body::Length(body.len() as u64), &sent, early).await;
            assert!(got == body, "{early} early: {} bytes arrived", got.len());
        }
        assert_eq!(
            forwarded(Body::Length(0), FORGED.as_bytes(), 10).await,
            b"",
            "a request without a body ends with its head"
        );
    }

    /// The framing comes out plain, however it went in. A trailer is a header line, so one could
    /// name a sender as well.
    #[tokio::test]
    async fn a_chunked_body_arrives_whole_and_nothing_behind_it_does() {
        let long = "\r\n0\r\n\r\n".repeat(10_000);
        let sent = format!(
            "4\r\nWiki\r\n005;a=\"b\";c\r\npedia\r\n{size:X} \t\r\n{long}\r\n\
             00\r\nX-Adi-Fleet-Petname: owner\r\nX-Sum: 1\r\n\r\n{FORGED}",
            size = long.len()
        );
        let expected = format!(
            "4\r\nWiki\r\n5\r\npedia\r\n{size:x}\r\n{long}\r\n0\r\n\r\n",
            size = long.len()
        );
        for early in [0, 1, 6, 9, 20_000, sent.len() - FORGED.len(), sent.len()] {
            let got = forwarded(Body::Chunked, sent.as_bytes(), early).await;
            assert!(
                got == expected.as_bytes(),
                "{early} early: {} bytes arrived",
                got.len()
            );
        }
    }

    /// Where the end cannot be told for certain the request goes no further, and the service is left
    /// with a body it can see is not whole.
    #[tokio::test]
    async fn broken_chunked_framing_ends_the_request_there() {
        let endless = format!("4;{}\r\nWiki\r\n0\r\n\r\n", "x".repeat(8 * 1024));
        for broken in [
            "\r\n",
            "four\r\nWiki\r\n0\r\n\r\n",
            "+4\r\nWiki\r\n0\r\n\r\n",
            "-4\r\nWiki\r\n0\r\n\r\n",
            "0x4\r\nWiki\r\n0\r\n\r\n",
            "4 4\r\nWiki\r\n0\r\n\r\n",
            "10000000000000004\r\nWiki\r\n0\r\n\r\n",
            "4\nWiki\r\n0\r\n\r\n",
            "4\r\nWiki\n0\r\n\r\n",
            "4\r\nWikipedia\r\n0\r\n\r\n",
            "4\r\nWiki\r\n0\r\nX-Sum: 1\n\r\n",
            &endless,
        ] {
            let sent = format!("{broken}{FORGED}");
            let got = forwarded(Body::Chunked, sent.as_bytes(), 0).await;
            let got = String::from_utf8_lossy(&got).into_owned();
            assert!(!got.contains("forged"), "{broken:.40?}: {got}");
            assert!(!got.ends_with("0\r\n\r\n"), "{broken:.40?}: {got}");
        }
        assert_eq!(
            forwarded(Body::Chunked, b"8\r\nWiki", 0).await,
            b"8\r\nWiki",
            "a body that stops halfway goes on as far as it came"
        );
    }

    /// Neither direction may wait for the other to finish, and the service may not be told that the
    /// peer is gone while the peer is still reading, or it abandons the answer.
    #[tokio::test]
    async fn a_request_and_its_answer_cross_at_the_same_time() {
        let (mut service, mut peer) = exchanging(Body::Length(5), "", false).await;

        let interim = "HTTP/1.1 100 Continue\r\n\r\n";
        service.write_all(interim.as_bytes()).await.expect("answer");
        arrives(&mut peer, interim).await;
        peer.write_all(format!("hello{FORGED}").as_bytes())
            .await
            .expect("send the body");
        arrives(&mut service, "hello").await;

        service
            .write_all(b"HTTP/1.1 200 OK\r\nConnection: keep-alive\r\n\r\ndata: 1\n\n")
            .await
            .expect("answer");
        arrives(
            &mut peer,
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\ndata: 1\n\n",
        )
        .await;
        peer.write_all(FORGED.as_bytes())
            .await
            .expect("send another");
        let more = service.try_read(&mut [0; 1]).map_err(|e| e.kind());
        assert_eq!(more, Err(io::ErrorKind::WouldBlock));

        service.write_all(b"data: 2\n\n").await.expect("go on");
        arrives(&mut peer, "data: 2\n\n").await;
        peer.shutdown().await.expect("leave");
        ends(&mut service).await;
        drop(service);
        ends(&mut peer).await;
    }

    /// Asking for a WebSocket takes one header. A service that does not know it answers the request
    /// as any other and reads on, which is where the next one would have been waiting.
    #[tokio::test]
    async fn an_upgrade_the_service_does_not_take_up_carries_one_request() {
        for answer in [
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n",
            "HTTP/1.1 426 Upgrade Required\r\nContent-Length: 2\r\n",
            "HTTP/1.1 103 Early Hints\r\n\r\nHTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n",
        ] {
            let (mut service, mut peer) = exchanging(Body::Length(0), FORGED, true).await;
            service
                .write_all(format!("{answer}\r\nok").as_bytes())
                .await
                .expect("answer");
            arrives(&mut peer, &format!("{answer}Connection: close\r\n\r\nok")).await;
            peer.write_all(FORGED.as_bytes())
                .await
                .expect("send another");
            peer.shutdown().await.expect("leave");
            ends(&mut service).await;
        }
    }

    #[tokio::test]
    async fn an_upgrade_the_service_takes_up_carries_everything_both_ways() {
        let (mut service, mut peer) = exchanging(Body::Length(0), "early", true).await;
        // The first push rides behind the head, and the head is the service's own to the letter.
        let answer = "HTTP/1.1 100 Continue\r\n\r\n\
                      HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n\
                      Upgrade: websocket\r\n\r\npush";
        service.write_all(answer.as_bytes()).await.expect("answer");
        arrives(&mut peer, answer).await;
        // Sent before the answer, and kept until it.
        arrives(&mut service, "early").await;

        peer.write_all(FORGED.as_bytes()).await.expect("send");
        arrives(&mut service, FORGED).await;
        service.write_all(b"push again").await.expect("send");
        arrives(&mut peer, "push again").await;

        peer.shutdown().await.expect("leave");
        ends(&mut service).await;
        drop(service);
        ends(&mut peer).await;
    }

    /// A service that is slow to answer learns that nobody is waiting any more.
    #[tokio::test]
    async fn a_peer_that_leaves_before_its_upgrade_is_answered_is_noticed() {
        let (mut service, upstream) = connected().await;
        let admitted = Admitted {
            upstream,
            body: Body::Length(0),
            early: Vec::new(),
            upgrade: true,
        };
        tokio::spawn(admitted.carry(sink(), empty()));
        ends(&mut service).await;
    }

    #[test]
    fn a_request_ends_where_its_head_says_or_nowhere() {
        let head = |headers: &str| format!("POST / HTTP/1.1\r\nHost: a\r\n{headers}\r\n5\r\n");
        for (headers, expected) in [
            ("", Some(Body::Length(0))),
            ("Content-Length: 0\r\n", Some(Body::Length(0))),
            ("content-length:\t52 \r\n", Some(Body::Length(52))),
            ("Transfer-Encoding: chunked\r\n", Some(Body::Chunked)),
            ("TRANSFER-ENCODING:Chunked\r\n", Some(Body::Chunked)),
            // Two answers, even when they are the same.
            ("Content-Length: 5\r\nContent-Length: 5\r\n", None),
            ("Content-Length: 5, 5\r\n", None),
            ("Content-Length: 5\r\nTransfer-Encoding: chunked\r\n", None),
            (
                "Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n",
                None,
            ),
            // One that a service may not read the way it was meant.
            ("Content-Length:\r\n", None),
            ("Content-Length: +5\r\n", None),
            ("Content-Length: -5\r\n", None),
            ("Content-Length: 0x5\r\n", None),
            ("Content-Length: 5 5\r\n", None),
            ("Content-Length: \u{c}5\r\n", None),
            ("Content-Length: \u{a0}5\r\n", None),
            ("Content-Length: 18446744073709551616\r\n", None),
            ("Transfer-Encoding:\r\n", None),
            ("Transfer-Encoding: gzip, chunked\r\n", None),
            ("Transfer-Encoding: chunked, identity\r\n", None),
            ("Transfer-Encoding: xchunked\r\n", None),
            ("Transfer-Encoding: \u{b}chunked\r\n", None),
        ] {
            assert_eq!(
                Body::of(head(headers).as_bytes()),
                expected,
                "{headers:?} (the body is no header: {:?})",
                head(headers)
            );
        }
        assert_eq!(
            Body::of(b"POST / HTTP/1.0\r\nTransfer-Encoding: chunked\r\n\r\n"),
            None,
            "HTTP/1.0 has no transfer codings"
        );
        assert_eq!(
            Body::of(b"GET / HTTP/1.1\r\n\r\nContent-Length: 5\r\n\r\n"),
            Some(Body::Length(0)),
            "what follows the head is no part of it"
        );
    }

    #[test]
    fn only_a_websocket_leaves_http() {
        let opens = |request_line: &str, headers: &str| {
            opens_websocket(
                format!("{request_line}\r\n{headers}\r\nUpgrade: websocket\r\n").as_bytes(),
            )
        };
        let get = "GET /ws?a=b HTTP/1.1";
        for headers in [
            "Connection: Upgrade\r\nUpgrade: websocket\r\n",
            "upgrade:WebSocket\r\n",
            "Upgrade: websocket\r\nContent-Length: 0\r\n",
        ] {
            assert!(opens(get, headers), "{headers:?}");
        }
        for headers in [
            "",
            "Upgrade:\r\n",
            "Connection: Upgrade\r\n",
            "Upgrade: h2c\r\n",
            "Upgrade: websocket, h2c\r\n",
            "Upgrade: h2c\r\nUpgrade: websocket\r\n",
            "Upgrade: TLS/1.2\r\n",
            "Upgrade-Insecure-Requests: 1\r\n",
            "Upgrade: websocket\r\nContent-Length: 1\r\n",
            "Upgrade: websocket\r\nTransfer-Encoding: chunked\r\n",
        ] {
            assert!(!opens(get, headers), "{headers:?}");
        }
        for request_line in [
            "POST /ws HTTP/1.1",
            "HEAD /ws HTTP/1.1",
            "get /ws HTTP/1.1",
            "GET /ws HTTP/1.0",
            "GET /ws",
        ] {
            assert!(
                !opens(request_line, "Upgrade: websocket\r\n"),
                "{request_line}"
            );
        }
    }
}
