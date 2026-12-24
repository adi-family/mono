# adi-hive

The adi-family **reverse proxy** — an nginx-style, hostname-routed HTTP proxy. It
accepts HTTP on one or more local addresses and forwards each connection to a local
upstream chosen by the request's `Host` header.

It is built as a foreground daemon on the exact same pattern as
[`adi-dns`](../adi-dns): a supervisor owns its lifecycle, it reads its config, logs
to stdout/stderr, writes a JSON status file, and shuts down cleanly on SIGTERM.

## The single config

adi-hive reads **one** config: a `hive.yaml` at

```
~/.adi/mono/hive/hive.yaml        # honoring $ADI_DIR; the mono-app namespace
```

(or an explicit path passed as the first argument, for testing). If the file is
missing, adi-hive falls back to built-in defaults — bind `127.0.0.1:8080`, no routes —
so the daemon still runs.

The file is the nakit-yok **hive spec** format (see
`~/projects/nakit-yok/.adi/hive.yaml`). adi-hive reads two slices and ignores the rest:

- **Proxy:** `proxy.bind` (addresses to listen on) and, per service, `proxy.host`
  (+ an optional `proxy.path`) with its HTTP port (`rollout.recreate.ports.http`) →
  one rule `Host: <host>[<path>] → 127.0.0.1:<http port>`.
- **Run:** per service, a `runner` — either a `runner.script` (`run` + optional
  `working_dir`) or a `runner.docker` container (see below) — plus `environment.static`
  and `restart`: what to launch and how to keep it alive.

Everything else (healthcheck, hooks, depends_on, defaults, observability, …) is
accepted-but-ignored. A service without a `proxy:` block is simply not routed; one
whose `runner` has neither a `script` nor a `docker` block is simply not launched. See
[`hive.yaml`](./hive.yaml) for a worked example.

## One host, several services (`proxy.path`)

A service may claim a **path prefix** on another service's host, so a dashboard is one
origin rather than two:

```yaml
services:
  frontend:
    proxy: { host: nosh.adi }              # owns the host
  backend:
    proxy: { host: nosh.adi, path: /api }  # owns /api on it
```

- **Longest prefix wins**, and a service with no path is the host's fallback — so
  `/api/things` is the backend's and `/assets/app.js` is the frontend's.
- **Prefixes match on segment boundaries.** `/api` claims `/api` and `/api/x`, never
  `/apifoo`, which is a different resource that merely starts with the same letters.
- `path: /` means the same as no path at all (it is the fallback either way), so every
  config written before prefixes did anything behaves exactly as it did.
- **Nothing is rewritten.** The backend sees `/api/things`, not `/things`. Both the path
  and the `Host` header reach the upstream as the client wrote them.
- **A connection carries one request** on such a host, because the next one may be for the
  other service. Both ends are told `Connection: close`; an upgrade (a WebSocket) is the
  exception. That takes the whole request head, so one longer than 32 KiB, which is nearly
  always cookies, is answered with a `431`. A host one service owns passes it on. Being told
  is all there is: a client that sends its next request without waiting for the answer still
  gets it answered by the first one's service, if that ignores `close` as Bun does.

The point is that the page never learns its own address: it uses relative URLs only, and
therefore works unchanged under `nosh.adi`, under `nosh.laptop-b.n.adi` over the mesh,
and under a real customer domain later.

## Remote nodes (`*.n.adi`)

`n.adi` is a **reserved** namespace: `<service>.<node>.n.adi` addresses a service on
another adi machine. Point `proxy.mesh_gateway` at the local mesh gateway's loopback
address and every such host is forwarded there, head verbatim — one rule for the entire
fleet, because turning a hostname into a peer key is the gateway's job, not the front
door's. No service may claim a name in the zone; adi-hive refuses such a route at load.

With no gateway configured (or one that won't answer) the request gets a dedicated
`502` page saying the name addresses a remote node and that the node has to be paired —
distinct from the `404` for an unknown host and the `502` for a local upstream that died.

For HTTPS, `proxy.mesh_nodes` lists the petnames the leaf should cover. A wildcard label
matches exactly one level, so `*.n.adi` reaches `laptop-b.n.adi` but not
`nosh.laptop-b.n.adi`; the four-label name needs a `*.<node>.n.adi` per node, which is
what this list produces.

## Running services

For each service that declares a `script` runner, adi-hive launches the command and
supervises it, so the port it proxies to is actually serving — no manual `bun run dev`:

- Runs `run` via `sh -c` in `working_dir` (relative to the hive.yaml's directory).
- Injects the ports as env: `PORT` = the service's http/sole port, plus a
  `PORT_<KEY>` for every named port. `{{runtime.port.<key>}}` placeholders in `run`
  and env values are expanded too. The service's `environment.static` is merged last,
  so an explicit value wins.
- On exit it relaunches per `restart` (`always` | `on-failure` (default) | `no`) with
  an exponential backoff. An on-demand service (any with a `proxy.host` that does not say
  `start: always`) waits for its next visitor instead.
- Each runner runs in its own process group, so on SIGTERM adi-hive tears down the
  whole tree (the shell, the dev server, and anything it forked) — no orphans holding
  a port.
- A runner inherits adi-hive's limit on open files. launchd would leave that at 256, so
  adi-hive raises it at start to 10,240, or to the hard limit if that is lower, and logs
  it as `fd_limit`.

## Docker runners

A service can run as a **container** instead of a host process — an "irregular Docker
Compose": one container, declared with familiar compose-ish keys, but started and
restarted by adi-hive rather than by `docker compose`.

```yaml
services:
  web:
    proxy: { host: web.adi }
    rollout: { recreate: { ports: { http: 8080 } } }   # host port — leased by adi-hive
    start: always
    restart: always
    environment: { static: { LOG_LEVEL: info } }
    runner:
      docker:
        image: nginx:1.27
        ports: { http: 80 }          # host port key → container port
        volumes: ['./site:/usr/share/nginx/html:ro']
        environment: { LOG_LEVEL: debug }   # overrides environment.static
        pull: missing                # always | missing | never
        args: ['--memory=512m']      # raw `docker run` flags — the escape hatch
        command: ['nginx', '-g', 'daemon off;']   # overrides the image CMD
```

It compiles to a single command, which the ordinary supervisor runs like any script:

```sh
if docker container inspect adi-web >/dev/null 2>&1
then docker start adi-web >/dev/null
else docker run -d --name adi-web …
fi || exit $?
code=$(docker wait adi-web) || exit $?; exit "${code:-1}"
```

- **Host ports stay adi-hive's job.** `rollout.recreate.ports` are the leased host ports
  (auto-leased for a proxied service, exactly as for a script). `docker.ports` maps each
  host **port key** to the container port it forwards to, published on loopback
  (`-p 127.0.0.1:<host>:<container>`) — so the container is reachable only through the
  front door. The container also gets `PORT` / `PORT_<KEY>` (the *container* ports), so a
  `$PORT`-aware image works either way.
- **An existing container is attached to, not recreated.** The first launch creates it, a
  later one starts it again if it is stopped and leaves it alone if it is running.
- **adi-hive supervises the wait, not the container.** Whatever stops the runner (adi-hive
  exiting, a reload, an idle stop) ends the `docker wait` and leaves the container running,
  so it survives a restart of adi-hive. Stopping it takes a `docker stop <name>`.
- **The container's exit code is the runner's**, so `restart` goes by it, and a relaunch
  starts the same container again. The code does not say who ended the container, so while
  the runner is up, a `docker stop` is undone under `always`, and under `on-failure` too
  unless the container ended with 0.
- **Ports, volumes, environment and `args` are fixed when the container is created.** A
  changed `docker:` block takes effect once `docker rm -f <name>` has removed the container
  and the next launch creates it anew.
- **Bind mounts** use compose `host:container[:mode]` syntax; a relative host path resolves
  against the hive.yaml's directory, an absolute path and a named volume pass through.
- **`args`** is a raw passthrough for anything not modelled first-class (`--network host`,
  `-w /app`, `--user 1000`, `--gpus all`, …).
- The container name defaults to `adi-<service>` (unsafe characters mapped to `-`);
  override with `docker.name`.

## How it fits

adi-hive is the HTTP **front door** for the `.adi` zone:

1. **adi-dns** resolves `*.adi` to `127.0.0.53` (the front-door address).
2. **adi-hive** binds `127.0.0.53:80` and fans those hostnames out to per-service
   ports — `app.adi → 127.0.0.1:8010`, `api.adi → 127.0.0.1:8009`, …
3. A hostname that matches no service gets an animated `4XX` page (the same page
   adi-dns used to serve), so `http://anything.adi/` shows something real, not a bare
   connection error.

## Run

```sh
# reads ~/.adi/mono/hive/hive.yaml
adi-hive

# explicit config (testing)
adi-hive ./hive.yaml
```

The path is the only argument. `--help` and `--version` print and exit, and anything else is
refused with exit code 2. A config that does not exist is no error: adi-hive warns, and has
nothing to route or to launch until there is one.

The front-door `127.0.0.53:80` needs root — to bind `:80`, and on macOS to alias
`127.0.0.53` onto `lo0` first (adi-hive runs `ifconfig lo0 alias` for you). Each bind
is independent and non-fatal: a failure is logged and skipped, so an unprivileged run
still serves on the addresses it could bind (e.g. the `127.0.0.1:8080` dev fallback).
Run under a privileged supervisor to bind the front door.

## How it works

Hand-rolled L7 proxy, no HTTP framework. Per connection it reads the request head,
parses just the `Host` header and the request target to pick an upstream, forwards the
original bytes unchanged (upstream sees the real `Host` and the real path), then splices
bytes both ways for the life of the connection. A connection is pinned to one upstream
(the first request's host and path), which matches how browsers open a separate
connection per hostname, and [ends with its first request](#one-host-several-services-proxypath)
where services share a host. A host that matches no route gets the animated `404` page; a
matched host whose upstream is unreachable gets a small self-contained `502`; a `*.n.adi`
host this machine can't reach gets the mesh page — different failures, different pages.

The routing table and the config loader are also a **library** (`adi_hive`), so the mesh
gateway resolves a service against the same table the front door serves from rather than
reimplementing the lookup and drifting from it.
