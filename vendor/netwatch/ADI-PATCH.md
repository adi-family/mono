# netwatch patch

Source: crates.io `netwatch` 0.19.3, upstream repository
https://github.com/n0-computer/net-tools at commit
`0030e57fc70981895bb86212ff0f059cc41c8a4e` (the `netwatch/` directory).
`.cargo_vcs_info.json` preserves the published crate's provenance.

There are two functional changes, independent of each other: one in `Cargo.toml`
and one in `src/udp.rs`. No other file is modified. When updating, carry over each
change that upstream still lacks, and remove the patch once it lacks neither. Keep
the Windows networking build and the existing native/browser mesh checks passing.

## `Cargo.toml`: WMI without Chrono

The normalized `Cargo.toml` sets `default-features = false` for the Windows-only
`wmi` dependency. `Cargo.toml.orig` is retained unchanged as the upstream manifest.

The Windows implementation queries only `Win32_IP4RouteTable.Name`, a string.
It uses no `WMIDateTime` values and needs no Chrono date parsing. Disabling that
optional feature removes the otherwise unused, unmaintained Chrono dependency
(RUSTSEC-2026-0543) without changing network monitoring or route discovery.

This change can go when a compatible upstream netwatch release disables WMI's
default Chrono feature or otherwise removes the dependency.

## `src/udp.rs`: try again after a failed rebind

### Problem

`UdpSocket::rebind` closes the old socket before it binds the new one. If the bind
fails, the socket stays closed, but it is not marked as broken. Sends and receives
rebind only a broken socket, so none of them tries again: each fails with
`socket closed` until somebody calls `rebind` once more. A bind can fail for a
passing reason, for example with `AddrInUse` while a child process between `fork`
and `exec` still holds a copy of the old descriptor.

An iroh 1.0.3 endpoint calls `rebind` only at the next major network change. Until
then it has nothing but its relay. One endpoint ran like that for 5.5 hours and
logged `socket closed` 311,940 times. An endpoint without a relay shuts down,
because all of its transports fail to receive.

### Change

- `rebind` and `maybe_rebind` leave the socket marked as broken if the bind fails,
  so that the next send or receive tries again.
- A send makes one attempt and returns the error of the bind if it fails, as it
  already did for a socket that an I/O error had marked as broken. Sends are not
  paced: iroh drops a datagram that it cannot send, and does not repeat it at once.
- A receive (`poll_recv_noq`, `recv`, `recv_from`) no longer returns that error. It
  waits and tries again every 500 ms, or goes on as soon as a send has rebound the
  socket (`poll_recv_socket`, `retry_delay`, `REBIND_RETRY_DELAY`). iroh cannot use
  the error. If every transport has failed, it polls again at once and shuts the
  endpoint down after 8 rounds. Otherwise it ignores the error, and then nobody
  tries again unless something is sent.
- `rebind` and `maybe_rebind` always wake the waiting tasks, not only after a
  successful bind. A task that was waiting on the old socket, or that had found the
  lock taken, could sleep for ever.
- `close` clears the mark, so that no send or receive reopens a socket that was
  closed on purpose.
- `UdpSender::poll_send` takes the read lock after it has waited for the socket to
  become writable, not before. That wait can include a rebind, which needs the write
  lock and would wait for ever for the read lock of its own caller.

### What callers notice

No signature changes. While the socket cannot be bound, `is_broken` returns true,
sends fail with the error of the bind instead of `socket closed` (and no longer log
that warning each time), and receives are pending instead of failing. A receive that
finds the socket broken needs a tokio runtime with its timer enabled.

### Tests

The last five tests in `src/udp.rs`: `test_send_retries_failed_rebind`,
`test_recv_retries_failed_rebind`, `test_every_attempt_wakes_receiver`,
`test_closed_socket_is_not_rebound` and `test_poll_send_waits_without_lock`. If any
part of the change is missing, at least one of them fails, so run them after
carrying it over. This crate is not a member of the workspace, so no `cargo test` in
the repository runs them. Copy `vendor/netwatch` out of the repository, put the root
`Cargo.lock` next to its `Cargo.toml`, and run `cargo test` there.

### When it can go

When an upstream release tries again by itself after a failed rebind. 0.20.2 does
not. To check a release, copy the five tests, their helpers `hold_port`, `in_time`
and `Woken`, and the constant `REBIND_RETRY_DELAY` into it. The release has to pass
all five; without this change all five fail.

## License

The upstream code remains licensed under MIT OR Apache-2.0; both license texts
are preserved alongside it. The registry's generated Cargo.lock and cache marker
are omitted because this package is resolved by the root Cargo.lock.
