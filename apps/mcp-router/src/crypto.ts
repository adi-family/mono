/**
 * Web Crypto primitives for OAuth 2.1 (HS256 JWTs, PKCE S256 verification, SHA-256 token hashing,
 * and human-friendly pairing codes).
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function base64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64urlDecode(raw: string): Uint8Array | null {
  const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (raw.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64urlEncode(buf);
}

/** Human-typable 8-character pairing code (e.g. `K7M2-9P4X`), excluding ambiguous glyphs. */
export function randomPairingCode(): string {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const buf = new Uint8Array(8);
  crypto.getRandomValues(buf);
  const chars = Array.from(buf, (b) => alphabet[b % alphabet.length]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

export async function sha256Base64url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(input));
  return base64urlEncode(new Uint8Array(digest));
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyPkceS256(
  verifier: string,
  expectedChallenge: string,
): Promise<boolean> {
  if (verifier.length < 43 || verifier.length > 128) return false;
  const computed = await sha256Base64url(verifier);
  return timingSafeEqual(computed, expectedChallenge);
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signJwt<T extends object>(payload: T, secret: string): Promise<string> {
  const header = base64urlEncode(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = base64urlEncode(enc.encode(JSON.stringify(payload)));
  const input = `${header}.${body}`;
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(input));
  return `${input}.${base64urlEncode(new Uint8Array(sig))}`;
}

export async function verifyJwt<T extends object>(
  token: string,
  secret: string,
): Promise<T | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sigB64] = parts;
  const sig = base64urlDecode(sigB64);
  if (!sig) return null;
  const key = await importHmacKey(secret);
  const valid = await crypto.subtle.verify("HMAC", key, sig, enc.encode(`${header}.${body}`));
  if (!valid) return null;
  const rawBody = base64urlDecode(body);
  if (!rawBody) return null;
  try {
    return JSON.parse(dec.decode(rawBody)) as T;
  } catch {
    return null;
  }
}
