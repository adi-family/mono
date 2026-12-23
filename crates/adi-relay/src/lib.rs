//! Client half of the relay's wire contract — both the inbound webhook relay (ADI-MONO-220)
//! and the OAuth callback relay (ADI-MONO-248), which share one identity, one signing/sealing
//! scheme, and one HTTP client shape, and differ only in [`register`] vs [`callback`]'s own
//! route family.
//!
//! Five things live here, used by both sides of either relay despite the crate's name: a node
//! signs with [`keys`]/[`sign`] and seals nothing (it only *opens*, via [`seal::open`]); the
//! relay verifies with [`sign::verify`] and seals with [`seal::seal`], and never calls
//! [`keys::load_or_create`] — the one function in this crate that touches `~/.adi/mono/`, so
//! depending on this crate never makes either self-hostable relay binary assume that layout
//! exists.
//!
//! * [`keys`] — a node's own ed25519 signing key and X25519 sealing key, `load_or_create`d as two
//!   raw files, the same shape `adi-mesh::identity`/`devicekey` already use — shared by both
//!   relay capabilities; a node has one relay identity, not one per capability.
//! * [`openssh`] — rendering an ed25519 public key as the one-line `ssh-ed25519 AAAA…` format
//!   (and parsing it back, and an `authorized_keys` file of them), with no new dependency: the
//!   format is a 4-byte-length-prefixed pair of strings, not worth a crate for.
//! * [`sign`] — the canonical string every node→relay request signs, and both directions of
//!   it: `sign` (the node) and `verify` (the relay).
//! * [`seal`] — the sealed-box envelope at rest: `seal` (the relay, to a node's long-lived
//!   public key) and `open` (the node, with its own secret).
//! * [`register`] — the webhook relay's node-side HTTP calls (`register`,
//!   `spawn_delete_best_effort`) and the `relay`/`relay_endpoint` bookkeeping
//!   ([`register::plan`], [`register::register_on_save`]) a trigger save or delete makes against
//!   them, shared by `adi-app`'s `/api/triggers/save` handler and `adi-mono triggers save`
//!   (ADI-MONO-227) — one implementation, not a copy.
//! * [`callback`] — the OAuth callback relay's node-side HTTP calls (ADI-MONO-248):
//!   `register` (idempotent by name, unlike a webhook endpoint), `pull`, `delete_best_effort`.
//!   Used by `adi-oauth`, never directly by `adi-app`/`adi-cli` — see that crate's own doc
//!   comment for why the orchestration sits one layer up from here.

pub mod callback;
pub mod keys;
pub mod openssh;
pub mod register;
pub mod seal;
pub mod sign;

pub use keys::RelayIdentity;
pub use openssh::Fingerprint;
pub use seal::Sealed;
pub use sign::{SignedRequest, VerifyError};
