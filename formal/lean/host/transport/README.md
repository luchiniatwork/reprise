# Lean HTTP/WebSocket feasibility gate

**Passed on x86_64-linux, not a v1 host.** One native Lean executable calls a small [Beast adapter](transport.cpp) and supplies all [handlers](Transport.lean). The [probe](Probe.lean) uses synthetic markers, a public dummy token and byte counts, never actor decisions. Do not expose the probe or reuse its authentication. The private CLI, Lake targets and inspector are not involved.

## Reproduce from the repository root

In `toolsFor`, include `pkgs.stdenv.cc` once (shared with SQLite) and append `++ (import ./formal/lean/host/transport/packages.nix pkgs)` to the package list. With those packages in the shell:

```sh
nix develop --no-update-lock-file --ignore-environment --command bash formal/lean/host/transport/check.sh
```

Before shell integration, use a temporary copy of the base flake (`f6ba2f5`), not a new pin. These commands run the same script against the current sources, with no ambient compiler, libraries or client packages:

```sh
set -eu
scratch=$(mktemp -d)
d=formal/lean/host/transport
mkdir -p "$scratch/$d"
cp flake.lock package.json "$scratch/"
cp formal/lean/lean-toolchain "$scratch/formal/lean/"
cp "$d/packages.nix" "$scratch/$d/"
awk '/\[ pkgs.bun pkgs.nodejs_24 lean \];/ {
  print "        [ pkgs.bun pkgs.nodejs_24 lean pkgs.stdenv.cc ] ++ (import ./formal/lean/host/transport/packages.nix pkgs);"; next
} { print }' flake.nix > "$scratch/flake.nix"
nix develop --no-update-lock-file --ignore-environment "path:$scratch" --command bash "$d/check.sh"
```

`check.sh` builds into a disposable directory, creates a one-day EC test certificate with the OpenSSL CLI, runs [real clients](check.py) and removes its directory. Both listeners use 127.0.0.1 and port zero. The clean build and all seven groups passed; the client suite also passed three consecutive reruns. `nix eval --no-update-lock-file --raw "path:$scratch#devShells.$system.default.drvPath"` succeeded for all original systems: `x86_64-linux`, `aarch64-linux`, `aarch64-darwin`. Only the first was built and run. No cross-platform runtime claim.

## Dependency and maintenance check

- [Root lock](../../../../flake.lock): nixpkgs `76157f8d405e0f945221a6de0e2ee9609e888be1`. [Lean 4.37.1](https://github.com/leanprover/lean4/blob/v4.37.1/LICENSE) (Apache-2.0), Nix GCC 16.2.0 on the tested platform. No dependency on a pre-release Lean WS library or a different toolchain.
- [Boost 1.91.0](https://www.boost.org/releases/1.91.0/), [Beast](https://www.boost.org/library/latest/beast/) and Asio headers, [BSL-1.0](https://www.boost.org/LICENSE_1_0.txt). Retain notices and license when distributing source/derivatives; the license includes an object-code exception. The [pinned changelog](https://github.com/boostorg/beast/blob/boost-1.91.0/CHANGELOG.md) records HTTP limits and WebSocket fixes; [upstream work after that release](https://github.com/boostorg/beast/commit/94fc9398f64bf049195e0d9ec5be8a7602c660fb) and the [development changelog](https://github.com/boostorg/beast/blob/develop/CHANGELOG.md) show continued maintenance, not an LTS or support guarantee. Beast owns HTTP parsing, upgrade computation, framing, UTF-8 checks, [aggregate message limits](https://www.boost.org/doc/libs/1_91_0/libs/beast/doc/html/beast/ref/boost__beast__websocket__stream/read_message_max/overload1.html) and control frames. No custom cryptography.
- Test only: Python 3.14.10 (PSF), [websockets 17.0.1](https://websockets.readthedocs.io/en/stable/project/license.html) (BSD-3-Clause), [OpenSSL 3.5.9](https://github.com/openssl/openssl/blob/openssl-3.5.9/LICENSE.txt) (Apache-2.0). No pip, npm or network services required after Nix downloads.

## Host integration

Use `import Transport` in the host entry point. In the shell, from the repository root, build the two transport objects once, then compile and link the application. For example, substitute a real host entry point and its objects for the probe:

```sh
d=formal/lean/host/transport
out=$(mktemp -d)
bash "$d/build.sh" "$out" library
export LEAN_PATH="$out${LEAN_PATH:+:$LEAN_PATH}"
(cd "$d" && lean -c "$out/Main.c" Probe.lean)
cc -I"$(lean --print-prefix)/include" -c "$out/Main.c" -o "$out/Main.o"
bash "$d/link.sh" "$out" "$out/server" "$out/Main.o"
```

Add other `.olean` directories to `LEAN_PATH` and pass the matching application/SQLite objects and libraries after `Main.o`. Link with [link.sh](link.sh), not Lean's bundled C++ sysroot. Keep the Nix runtime paths. On Linux the system `libgcc_s` **must precede** `libleanshared`: a minimal caught C++ throw aborted (134) with the other link order because Lean also exports unwinder symbols. The probe exercises a deliberately invalid origin and requires a caught error before starting. Outside this shell the editor may not resolve `websockets`; the parent Lake project also does not supply the scratch `Transport.olean`. The clean build checks both imports.

Call `Reprise.Transport.serve handler origin port` from Lean (`port := 0` by default). The single event loop invokes the following handlers serially on the calling thread. Return promptly: long decisions, blocking database waits or externally dispatched work here would delay **all** peers. This gate demonstrates isolation of network stalls, not arbitrary blocking application callbacks.

1. `listening` reports the bound port. `authenticate id tokenBytes` receives the token without `Bearer `. Resolve authority server-side and retain it by opaque `Peer`, not by ref, header claims or client data. `closed id` must be idempotent for every peer, including rejected handshakes and HTTP requests.
2. `post id bytes` returns `Response` (HTTP status and public JSON). `opened id` starts a feed. `message id bytes` receives one complete text message; return `none` to continue or `some closeCode`. Inputs are bytes, not pre-parsed JSON.
3. `next id` returns `.idle`, `.text json` or `.close code`. The adapter asks again after a completed write, or after 20 ms when idle. It never pulls a second frame during a write. Read committed changes on demand or use bounded queues; do not enqueue unbounded callbacks. `Outbox.push?` reserves 128 KiB for the one in-flight message and caps the waiting FIFO at 896 KiB and 256 entries. On overflow the feed owner must reset the affected sub or close 1013 if reset cannot be sent. Reauthorize each disclosure, including queued data; clear pending data on revocation. Bytes already handed to a socket cannot be recalled.
4. `heartbeat id` rechecks policy and returns false to close 1008. Default ping interval 30 s; the test uses 500 ms. Require matching pong by the next interval. SIGINT/SIGTERM stops accepts, closes feeds with 1001, releases incomplete requests and lets already-started HTTP responses finish within their deadlines. Stalled closes get one second before forced disconnect. The service returns to Lean for application cleanup.

## Tested boundaries and remaining work

- HTTP/1.1 only, one request per connection, exact targets, numeric Content-Length for POST, no transfer or content encodings, no Expect, no folded headers or pipelining. Reject ambiguous framing or close. `application/json` with optional UTF-8 charset, `no-store`, 401 Bearer challenge, 403 Origin, 400 subprotocol. Require WebSocket 13 and exact `reprise.v1.view1` in the offers. No compression. Missing Origin is allowed only with bearer auth; a present Origin must exactly match the single configured value. Empty configuration disables present Origins. Cookies and forwarded headers grant no authority.
- Eight concurrent connections including handshakes; listen backlog requested as eight. Five-second HTTP/upgrade deadline. 16 KiB header and 16 KiB body or reassembled text limits; 128 KiB output. A rejected HTTP body could previously reset TCP before the error arrived; half-close and bounded discard now allow reading the error. Beast needs spare staging capacity for an empty final continuation at the exact input limit. Tests check both sides of that limit, binary 1003, UTF-8 1007, 1009 **before and at FIN**, queue overflow 1013 and callback oversize (WS 1011, HTTP 503 `unknownCommit`). An iterable client appended an extra empty continuation after an over-limit fragment, occasionally racing close with a broken pipe. Explicit library fragments test both FIN cases without that write; 400 alternating iterations passed.
- Two concurrent feeds plus POST; receiver paused with a small receive buffer while a healthy feed and POST finish. Tests require the Lean queue-full marker, heartbeat timeout, simulated expiry, reconnect, slot reuse, shutdown with two responsive clients, an unresponsive peer and a partial HTTP request. No durability or resume semantics are inferred.
- HTTPS/WSS tested through a loopback Python `ssl` terminator forwarding bytes only; untrusted certificate rejected, explicit temporary trust and IP verification required. The listener itself is plaintext: use only isolated tests or a trusted private hop. For browser reads, serve the inspector from the **same** trusted HTTPS origin and route `/v1/actors` there to Lean. Use a short-lived scoped bearer supplied at runtime, kept only in memory and sent by `fetch` in Authorization; no credentials in files, logs, URLs, browser storage, cookies or WS protocols. No direct browser WS authentication here.
- The [v1 contract](../../../../specs/protocol.md) remains authoritative. The public lane must check strict HTTP UTF-8, BOM, JSON grammar/depth, duplicate decoded keys, Unicode, exact numbers and schemas **before lossy parsing**. Implement actual credentials, grants, tenant/environment isolation, reauthorization at commit/resume/delivery/heartbeat, audit redaction, 16-sub limit, control validation, resets, durable cursors, transactions and recovery separately. A callback exception is not proof of failed commit. No policy store, TLS deployment, worker service or persistence is part of this gate.
