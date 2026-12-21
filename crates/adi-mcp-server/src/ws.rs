//! Minimal pure-Rust RFC 6455 WebSocket client for the `mcp-router` outbound tunnel
//! (adapted from `adi-channels/src/ws.rs` with a 4 MiB frame cap for rich MCP tool payloads).

use base64::Engine as _;
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};

use crate::error::{Error, Result};

const GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_PAYLOAD: usize = 4 * 1024 * 1024;

const OP_CONTINUATION: u8 = 0x0;
const OP_TEXT: u8 = 0x1;
const OP_BINARY: u8 = 0x2;
const OP_CLOSE: u8 = 0x8;
const OP_PING: u8 = 0x9;
const OP_PONG: u8 = 0xA;

/// Complete reassembled WebSocket message or control frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Frame {
    Text(String),
    Ping(Vec<u8>),
    Pong,
    Close,
}

fn random_bytes<const N: usize>() -> [u8; N] {
    use rand::TryRng as _;
    let mut bytes = [0u8; N];
    rand::rngs::SysRng
        .try_fill_bytes(&mut bytes)
        .expect("OS random source unavailable");
    bytes
}

fn generate_key() -> String {
    base64::engine::general_purpose::STANDARD.encode(random_bytes::<16>())
}

#[must_use]
pub(crate) fn accept_key(key: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(sha1(format!("{key}{GUID}").as_bytes()))
}

/// Perform the HTTP/1.1 WebSocket upgrade handshake with `Authorization: Bearer <bearer>`.
pub(crate) async fn connect<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    host: &str,
    path_and_query: &str,
    bearer: &str,
) -> Result<Vec<u8>> {
    let key = generate_key();
    let request = format!(
        "GET {path_and_query} HTTP/1.1\r\n\
         Host: {host}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: {key}\r\n\
         Sec-WebSocket-Version: 13\r\n\
         Authorization: Bearer {bearer}\r\n\
         \r\n"
    );
    stream.write_all(request.as_bytes()).await?;
    stream.flush().await?;

    let (head, leftover) = read_head(stream).await?;
    let head = String::from_utf8_lossy(&head);
    let status_line = head.lines().next().unwrap_or_default();
    if !status_line.contains(" 101 ") {
        return Err(Error::Protocol(format!(
            "mcp-router did not upgrade websocket: {status_line}"
        )));
    }
    let accept = head.lines().find_map(|line| {
        let (k, v) = line.split_once(':')?;
        k.trim()
            .eq_ignore_ascii_case("sec-websocket-accept")
            .then(|| v.trim().to_string())
    });
    if accept.as_deref() != Some(accept_key(&key).as_str()) {
        return Err(Error::Protocol("Sec-WebSocket-Accept mismatch".into()));
    }
    Ok(leftover)
}

async fn read_head<S: AsyncRead + Unpin>(stream: &mut S) -> Result<(Vec<u8>, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            return Ok((buf[..at].to_vec(), buf[at + 4..].to_vec()));
        }
        if buf.len() > 64 * 1024 {
            return Err(Error::Protocol("handshake response too large".into()));
        }
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Err(Error::Protocol("router closed mid-handshake".into()));
        }
        buf.extend_from_slice(&chunk[..read]);
    }
}

#[derive(Debug)]
pub(crate) struct Reader {
    buf: Vec<u8>,
    fragment: Vec<u8>,
    fragment_op: u8,
}

impl Reader {
    #[must_use]
    pub(crate) fn new(prefix: Vec<u8>) -> Self {
        Self {
            buf: prefix,
            fragment: Vec::new(),
            fragment_op: 0,
        }
    }

    pub(crate) async fn next<R: AsyncRead + Unpin>(&mut self, r: &mut R) -> Result<Option<Frame>> {
        loop {
            let Some((fin, opcode, payload)) = self.read_frame(r).await? else {
                return Ok(None);
            };
            match opcode {
                OP_PING => return Ok(Some(Frame::Ping(payload))),
                OP_PONG => return Ok(Some(Frame::Pong)),
                OP_CLOSE => return Ok(Some(Frame::Close)),
                OP_TEXT | OP_BINARY | OP_CONTINUATION => {}
                other => {
                    return Err(Error::Protocol(format!(
                        "unknown websocket opcode {other:#x}"
                    )));
                }
            }
            if opcode != OP_CONTINUATION {
                self.fragment.clear();
                self.fragment_op = opcode;
            }
            if self.fragment.len() + payload.len() > MAX_PAYLOAD {
                return Err(Error::Protocol("websocket message too large".into()));
            }
            self.fragment.extend_from_slice(&payload);
            if !fin {
                continue;
            }
            let message = std::mem::take(&mut self.fragment);
            if self.fragment_op != OP_TEXT {
                return Ok(Some(Frame::Close));
            }
            let text = String::from_utf8(message)
                .map_err(|e| Error::Protocol(format!("non-utf8 text frame: {e}")))?;
            return Ok(Some(Frame::Text(text)));
        }
    }

    async fn read_frame<R: AsyncRead + Unpin>(
        &mut self,
        r: &mut R,
    ) -> Result<Option<(bool, u8, Vec<u8>)>> {
        if !self.fill(r, 2).await? {
            return Ok(None);
        }
        let fin = self.buf[0] & 0x80 != 0;
        let opcode = self.buf[0] & 0x0F;
        let masked = self.buf[1] & 0x80 != 0;
        let short_len = usize::from(self.buf[1] & 0x7F);

        let (len, len_bytes) = match short_len {
            126 => {
                if !self.fill(r, 4).await? {
                    return Err(Error::Protocol("frame ended mid-length".into()));
                }
                let mut wide = [0u8; 2];
                wide.copy_from_slice(&self.buf[2..4]);
                (usize::from(u16::from_be_bytes(wide)), 2)
            }
            127 => {
                if !self.fill(r, 10).await? {
                    return Err(Error::Protocol("frame ended mid-length".into()));
                }
                let mut wide = [0u8; 8];
                wide.copy_from_slice(&self.buf[2..10]);
                (
                    usize::try_from(u64::from_be_bytes(wide)).unwrap_or(usize::MAX),
                    8,
                )
            }
            n => (n, 0),
        };
        if len > MAX_PAYLOAD {
            return Err(Error::Protocol(format!("frame too large ({len} bytes)")));
        }

        let mask_bytes = if masked { 4 } else { 0 };
        let header = 2 + len_bytes + mask_bytes;
        if !self.fill(r, header + len).await? {
            return Err(Error::Protocol("frame ended mid-payload".into()));
        }
        let mut payload = self.buf[header..header + len].to_vec();
        if masked {
            let mut mask = [0u8; 4];
            mask.copy_from_slice(&self.buf[header - 4..header]);
            for (i, byte) in payload.iter_mut().enumerate() {
                *byte ^= mask[i % 4];
            }
        }
        self.buf.drain(..header + len);
        Ok(Some((fin, opcode, payload)))
    }

    async fn fill<R: AsyncRead + Unpin>(&mut self, r: &mut R, n: usize) -> Result<bool> {
        let mut chunk = [0u8; 4096];
        while self.buf.len() < n {
            let read = r.read(&mut chunk).await?;
            if read == 0 {
                return Ok(false);
            }
            self.buf.extend_from_slice(&chunk[..read]);
        }
        Ok(true)
    }
}

pub(crate) async fn write_text<W: AsyncWrite + Unpin>(w: &mut W, text: &str) -> Result<()> {
    write_frame(w, OP_TEXT, text.as_bytes()).await
}

pub(crate) async fn write_ping<W: AsyncWrite + Unpin>(w: &mut W, payload: &[u8]) -> Result<()> {
    write_frame(w, OP_PING, payload).await
}

pub(crate) async fn write_pong<W: AsyncWrite + Unpin>(w: &mut W, payload: &[u8]) -> Result<()> {
    write_frame(w, OP_PONG, payload).await
}

pub(crate) async fn write_close<W: AsyncWrite + Unpin>(w: &mut W) -> Result<()> {
    write_frame(w, OP_CLOSE, &1000u16.to_be_bytes()).await
}

async fn write_frame<W: AsyncWrite + Unpin>(w: &mut W, opcode: u8, payload: &[u8]) -> Result<()> {
    let mask = random_bytes::<4>();
    let mut head = Vec::with_capacity(14 + payload.len());
    head.push(0x80 | opcode);
    let len = payload.len();
    if len < 126 {
        #[allow(clippy::cast_possible_truncation)]
        head.push(0x80 | len as u8);
    } else if let Ok(len) = u16::try_from(len) {
        head.push(0x80 | 0x7E);
        head.extend_from_slice(&len.to_be_bytes());
    } else {
        head.push(0x80 | 0x7F);
        head.extend_from_slice(&(len as u64).to_be_bytes());
    }
    head.extend_from_slice(&mask);
    let start = head.len();
    head.extend_from_slice(payload);
    for (i, byte) in head[start..].iter_mut().enumerate() {
        *byte ^= mask[i % 4];
    }
    w.write_all(&head).await?;
    w.flush().await?;
    Ok(())
}

#[allow(clippy::many_single_char_names)]
fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [
        0x6745_2301,
        0xEFCD_AB89,
        0x98BA_DCFE,
        0x1032_5476,
        0xC3D2_E1F0,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = data.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.chunks_exact(64) {
        let mut w = [0u32; 80];
        for (i, word) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }

    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}
