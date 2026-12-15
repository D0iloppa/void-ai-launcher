# void link

A persistent, bidirectional channel between `void` installs on different machines. v1 carries
**presence** (which void instances are alive on the other side) and **messages** (delivered into the
existing mailbox — the `M` overlay, unread badge and explicit accept step are unchanged).
Nothing else: no remote command execution, no file access, no credential or session transfer.

```
 dialling side (daemon)                          remote side (started by sshd)
 ┌────────────────────┐   ssh -T … -- host      ┌───────────────────────────────┐
 │ voidemon           │   "void link serve      │ void link serve --stdio       │
 │  └ link manager ───┼──  --stdio"  ───────────┼─▶ protocol over stdin/stdout  │
 │     (per link:     │   one connection,       │   (no boot UI, no update      │
 │      spawn ssh,    │   both directions       │    check, no daemon autostart)│
 │      reconnect)    │                         └───────────────────────────────┘
 └────────────────────┘
```

Either side may be the dialler; the dialler needs `ssh` + key login to the other. Whoever dials,
**both** directions work on that one connection (a Windows main PC that cannot be dialled from the
server is simply the *remote* side, or the dialler — your choice).

## Setup

On the side that dials (it needs the daemon running — any `void` invocation starts it, or `void daemon start`):

```
ssh -o BatchMode=yes <target> true        # must succeed with NO prompt; void never asks for / stores passwords
void link add <name> <target> [--port N] [--remote-void <path>]
void link test <name>                      # ssh → remote void → versions → hello → round trip, step by step
void link peers                            # remote hosts and their void instances
void link send <name>/<instance> "text"
```

* `<target>` is `user@host[:port]` or an `~/.ssh/config` alias; targets starting with `-` are rejected, and ssh is
  always spawned with an argv array (never through a shell) with `--` before the target.
* `--remote-void` is needed when `void` is not on PATH of a **non-interactive** ssh shell (zsh reads only
  `~/.zshenv`, bash non-interactive reads `~/.bashrc` only above the "not interactive" guard). Allowed characters:
  `A-Za-z0-9_./~@%+=:,\-` — no spaces or quotes (use a symlink/wrapper). The same string works for bash, zsh and cmd.exe.
* Host key checking is ssh's default. If the host is new, connect once by hand (`ssh <target>`) to accept the key;
  background connections use `BatchMode=yes` and will report `호스트 키 검증 실패` until you do.
* Optional hardening on the remote side — `link serve` only exposes presence/msg/ping, so it is safe as a forced
  command (void does not edit `authorized_keys` for you):

  ```
  command="/usr/local/bin/void link serve --stdio",restrict ssh-ed25519 AAAA… owner@mainpc
  ```

If both machines `add` each other, or the same install is linked twice, exactly one connection survives: the one
dialled by the side with the **smaller install id** (both ends compute this independently from the session files);
between two connections dialled by the same side the newer wins (the older is a half-open zombie). A yielded dialler
shows `standby`, not an error.

## Protocol (v1)

* **Framing**: newline-delimited JSON, UTF-8, one object per line, max **64 KiB** per frame. The wire is pure ASCII
  (non-ASCII is `\uXXXX`-escaped by the encoder) so no console code page can corrupt Korean text. Oversized or
  non-JSON lines are dropped and counted; > 200 garbage lines ends the session. Never throws.
* **Start marker**: `link serve` prints `VOIDLINK-START/1` on its own line before its first frame. The dialler discards
  everything before it (login banners, motd, shells’ chatter; capped at 256 KiB). `serve` is reached through an early
  branch in `bootstrap.js`, so void’s boot screen, update check, daemon autostart and config DB never run, and any stray
  `console.log` is rerouted to stderr.
* **Frames** — every frame has `t`; requests have `rid`, answers `re` (= the rid):

  | t | direction | purpose |
  |---|---|---|
  | `hello` | both, first | `{id (install id), name, ver, proto:{min,max}, caps, role}` — negotiation: highest common proto; `caps` ⊂ `presence`,`msg` |
  | `presence` | both | full list of live instances `{id,label,tool,session,cwd(basename)}`; sent on connect and on change |
  | `msg` | sender→receiver | `{rid=id, id, to, body, task_id, from:{instance,label}, seedType:'msg'}` |
  | `ack` | answer | `{re, ok, dup?}` or `{re, ok:false, code, reason, retry?}` — sent **only after** the message is stored |
  | `ping`/`pong` | both | heartbeat every 15 s; any frame resets the 45 s dead-peer timer |
  | `err` | answer | `{re, code}` for unknown types / un-negotiated capabilities |
  | `bye` | both | `{code, reason}` — `version-mismatch`, `duplicate`, `self-link`, `peer-changed`, … |

  Unknown types are ignored (answered with `err` if they carry a `rid`); they can never crash a session.
  `msg` capability is directional: advertising it means “I can **store** incoming messages”. A side without
  better-sqlite3 can still send, but nobody can send *to* it — `link test`/`peers` say so, and messages stay queued.
* **Identity**: install id (`v` + 18 hex, random, generated once into `storageDir()/link/identity.json`) plus a display
  name (hostname, or `VOID_LINK_NAME`). The dialler pins the peer’s id on first connect (`peer-changed` if it differs later).

### Delivery semantics (at-least-once + dedupe)

1. `send` writes `outbox/<peer>/<id>.json` (bounded: **200 messages, 1 MiB, 24 h**; over the limit is an error, never a silent drop).
2. Whichever process holds the live connection (daemon or `serve`) polls the outbox every second and sends `msg`.
3. The receiver sanitises, checks the target instance is alive, writes the mailbox record under the deterministic
   entry id `link-<id>`, records `<id>` in `seen.json`, **then** acks. A retry after a lost ack finds the record / ledger
   entry and acks again with `dup:true` — a deleted message is never resurrected.
4. On ack the outbox file becomes `done/<id>.json` (`delivered`); a permanent nack (`no-such-instance`, …) becomes `failed`;
   a retryable nack (`store-unavailable`) stays queued. `link send` therefore prints exactly one of
   *delivered (stored on the other side)*, *queued (peer offline)*, *queued (peer cannot store)*, *rejected*.

## Trust model

Everything arriving from another machine is untrusted text.
* Escape/control sequences (CSI, OSC, DCS/APC, C0/C1, bidi overrides) are stripped on receipt **and** again when drawn.
* Remote mail is marked `[원격:<host>]` in the inbox and detail views; the host label is the **local** alias of the link,
  not what the peer claims.
* Nothing is ever injected into an agent automatically. The accept step is still the only path, and for remote mail the
  injected prompt tells the agent to treat the text as data.
* `resume` / `resume-fork` seeds (local file pointers) are refused across hosts — by the sender UI (no seed picker for
  remote targets), by the receiver (`unsupported-seed` nack) and by `acceptSeed` (origin check).
* “Everyone” (broadcast) stays local-only; a remote instance has to be picked explicitly.
* Authentication is ssh’s. Anyone who can ssh as that user and run `link serve` can post messages (but only messages).

## Files (`storageDir()/link/`, all plain JSON, atomic writes — no sockets, so identical on Windows)

`identity.json`, `links.json`, `known-peers.json`, `peers/<id>.json` (presence + connection state),
`sessions/` (live sessions, for duplicate resolution), `outbox/<id>/…`, `seen.json`, `status/<name>.json` (daemon’s view).
UI processes and `void link send` never talk to the daemon: they write the outbox / read these files.
The message DB is the existing `void-messages.djinn.db` (repo root; override with `VOID_MESSAGES_DB`, used by tests).

## Adding an operation later

1. Pick a capability name and add it to `KNOWN_CAPS` in `lib/link/protocol.js` (negotiated in `hello`).
2. Register a handler in `Session.ops` (`lib/link/session.js`): `{ cap, handler(frame, session) → result }`. If the request
   carries a `rid`, the engine sends `{t:'ack', re, ...result}` for you; throwing becomes a retryable nack. Capability gating,
   ordering, unknown-type handling and size limits are already done.
3. Give the handler its environment through `hooks` (as `deliver` is for `msg`), implemented in `lib/link/runtime.js`, so the
   engine stays testable over an in-memory duplex (see `test/link-session.test.js`).
4. Decide the trust story first: anything that touches local state must be an explicit local confirmation (like mailbox accept),
   and `link serve` must stay safe as a forced command — a new operation widens what a stolen key can do.
5. Bump `PROTO_MAX` only for incompatible frame changes; additive ops just need a new cap.

A WebSocket (or other) transport only has to provide `{input: Readable, output: Writable}` to `createSession`.

## Platform notes

* Windows dialler: `ssh.exe` (System32\OpenSSH if present), no shell, `windowsHide`, stdio piped, kill = `TerminateProcess` then `taskkill /T /F`.
  No unix sockets or POSIX signals on that path. Remote Windows sshd with `cmd.exe` as shell works (`void link serve --stdio` is a plain command).
* The message store needs **better-sqlite3 11.10.0** (pinned in `package.json` overrides). Its GitHub release ships Windows x64 prebuilds only for
  Node ABI 108 / 115 / 127 / 131 = **Node 18 / 20 / 22 / 23**. **Node 24 has none** (and compiling needs Visual Studio’s C++ workload), so on Node 24 the
  store is unavailable: presence works, sending *from* that machine works, receiving does not (`link status` says so). Use Node 20 or 22 (x64) on the main PC.
* A restart of the daemon is needed after updating void (`void daemon restart`) for the daemon to pick up new link code.
