# Postapad server endpoint

Version 1. How a device talks to a self-hosted Postapad server over the network: the HTTP routes, the direct WebSocket link, who may connect, and what each session channel carries. The server is one more peer in the transport stack of [PROTOCOL.md](PROTOCOL.md) section 8: a link carries the session layers of [SESSION.md](SESSION.md) (L1 secure link, L2 resume, L3 channels), and the `sync`, `awareness` and `policy` channels are those of [SYNC.md](SYNC.md) section 10 with the server as the hub.

Sources of truth:

| What | Where |
| --- | --- |
| Server | `crates/postapad-server-core/src/net/` (feature `net`) |
| Test client | `crates/postapad-server-core/src/net/client.rs` (feature `client`) |
| End-to-end tests | `crates/postapad-server-core/tests/net.rs` |

## 1. Routes

| Route | Answer |
| --- | --- |
| `GET /healthz` | `200 ok` |
| `GET /v1/info` | JSON `{"serverApi": 1, "protocolV": 1, "publicKey": "<64 hex>", "fingerprint": "<fingerprint>"}` |
| `GET /v1/ws` | WebSocket upgrade: one link (section 2) |

`/v1/info` needs no authentication and carries nothing else: no vault names, members or counts. A page can read it only from an allowed origin (`server.allowed_origins`, section 7): the answer echoes that one origin in `Access-Control-Allow-Origin` and always carries `Vary: Origin`; for any other origin there is no such header, so the browser withholds the answer. The answer is public and the request carries no credentials, but the fingerprint is a stable id of the installation, and any website could otherwise probe a loopback or LAN server to learn that its visitor runs Postapad. A request without an `Origin` header (a native app, `curl`) is answered as before. The public key is public by nature; a client pins it when it is first paired (from an invite or a setup screen that shows the fingerprint, [CRYPTO.md](CRYPTO.md) section 3) and refuses a server that presents another key.

When the server is at its connection limits (section 7) the upgrade is answered with HTTP `429`. An upgrade that carries an `Origin` header that is not allowed (`server.allowed_origins`) is answered with HTTP `403` before it takes a connection slot or an invite attempt; native clients send no `Origin` and are not affected.

A link has one overall deadline: the opening message, the handshake and the client's session `hello` must all be done within 12 s of the upgrade. A link that stays silent, or sends only frames that are not a `hello`, is closed with `4408 handshake-timeout`, so it cannot hold its connection slot.

Every connection carries one HTTP request (no keep-alive) whose header must arrive within 10 s. A connection is counted against the limits of section 7 from the moment it is accepted: one that would go over them is closed before its request is read.

## 2. Links

A link is one WebSocket connection. Every WebSocket message after the first is binary and is one secure-link envelope of SESSION.md section 2.1 (at most 16,384 bytes; a larger message ends the link).

### 2.1 Opening message

The first message is text, at most 1,024 bytes, and arrives within 10 s. Exactly one of:

| Message | Meaning |
| --- | --- |
| `{"t":"hello","v":1,"key":"<64 hex>"}` | A paired device with this Noise public key. |
| `{"t":"hello","v":1,"invite":true}` | A device with an invite code (section 2.3). |

Unknown fields, another version or anything else close the link with `4400 bad-opening`. A key that is not a current member closes it with `4401 unknown-device` before any handshake.

### 2.2 Members: Noise KK

A member runs Noise KK (CRYPTO.md section 4) with its own static key and the pinned server key; the initiator is the side with the byte-wise lower public key (SESSION.md section 2.2). A server key that is not the one the device expects fails the handshake.

### 2.3 Invites: Noise XXpsk3 bound to the server key

An owner creates an invite code (section 5.4) and gives it, with the server address and fingerprint, to the person joining. The joining device opens a link with the invite opening and runs Noise XXpsk3 as the initiator, with

```
psk = SHA-256("postapad-server-invite-v1" || server public key)
```

so a client that expects another server fails the handshake. That alone authenticates nobody, though: anyone can compute the pre-shared key from the public server key. What proves which server answered is the key the server presents in the handshake, and a device must compare it with the key it expects (the one it was shown and confirmed) as soon as the handshake is done, and before it sends the code; a mismatch ends the link. The code itself is never part of the handshake: the server stores only a keyed MAC of each code, so it could not run a password-authenticated exchange with it. The device sends the code inside the encrypted session, in the `redeem` request (section 5.3). One session may try one code: a rejected code ends the session (`1000 invite-rejected`), and any further `redeem` of that session, even one that arrived together with the first, is rejected without being checked. A `redeem` refused for its name, person or key (`bad-params`) checks no code and does not use up the try. Invite links per address are limited (section 7).

### 2.4 Opening the session

After the handshake the server sends a session `ping` frame (SESSION.md section 4) at once. A client that wrote the last handshake message opens on that first frame; a session ignores a ping that arrives before the peer's `hello`. The server then waits for the client's `hello` frame and attaches the link to that session (section 3).

### 2.5 Close codes

| Code | Reason text | When |
| --- | --- | --- |
| `1000` | `closed`, `invite-rejected` | The session ended normally, or after a rejected invite code. |
| `4400` | `bad-opening` | Bad opening message, or text after it. |
| `4401` | `unknown-device` | The key is not a member. |
| `4403` | `removed` | The device was removed while connected. |
| `4408` | a secure-link reason | The handshake or the secure link failed. |
| `4409` | `replaced` | A newer link took over this session. |
| `4429` | `rate-limited`, `too-many-sessions`, `slow-consumer` | Too many invite attempts from the address, too many sessions of the device, or the client does not read what it is sent. |

The reason text never carries detail beyond the code word.

## 3. Sessions and resume

A session is identified by the device key and the session id in the client's `hello`. A new link with the same key and session id continues that session (SESSION.md section 4): messages in flight on the old link are delivered on the new one. A session without a link is kept for 60 s, then ends. One device has at most 16 sessions at a time; a link that would start a 17th is closed with `4429 too-many-sessions`. A link that attaches to a session that still has a link closes the older one with `4409 replaced`.

The session has the channels `rpc`, `sync`, `awareness` and `policy` and no others.

## 4. Membership

Members are devices; each has a role per vault: `owner`, `editor` or `viewer`. Owners manage members, invites, the vault policy and permanent deletion; editors read and write; viewers read. A vault always keeps at least one owner. Role changes and removals apply to open sessions at once: a lower role is applied to every open note (a hub sends the new effective policy, SYNC.md section 10.5), losing a vault unbinds the session from it, and a device with no vault left is disconnected with `4403`.

Relayed devices (desktop only, off by default): the embedded server can also serve a paired device whose session the desktop app carries over a relay room. The device's identity is its Noise key from the pairing record, authenticated by the pairing handshake, and it is handled exactly like a direct link with that key: a member gets its role, any other key can only redeem an invite. So pairing alone grants no access; the device must be a member, by invite (the code is entered on the device, "Connect to vault" > paired computer, and goes through the relay) or because the owner made it one. The messages are the same `rpc`, `sync`, `awareness` and `policy` messages; the device session carries them on the channels `vault-rpc`, `vault-sync`, `vault-awareness` and `vault-policy`.

A note may be blocked by an owner ("block others' edits"); then only owners write it, through storage calls and live sync alike. Group calls (`trashGroup`, `renameGroup`) name no note: for a non-owner they are refused as a whole (`denied`) when any note in the group or below it is blocked; nothing is skipped. Note ids in blocks are compared upper-case.

## 5. The `rpc` channel

### 5.1 Framing

A session message carries at most 16,256 bytes, so `rpc` messages are split into fragments. Each fragment is one session message: a first byte `1` (more fragments follow) or `0` (last fragment), then the next bytes of the message. A message is UTF-8 JSON. A request whose fragments add up to more than `limits.max_message_bytes` is dropped and answered with an error `too-large` and `id: null`; the session goes on.

### 5.2 Messages

| Message | Direction |
| --- | --- |
| `{"id": <int>, "method": "<name>", "params": {...}}` | client → server |
| `{"t": "res", "id": <int or null>, "ok": true, "result": ...}` | server → client |
| `{"t": "res", "id": <int or null>, "ok": false, "error": {"code": "...", "message": "..."}}` | server → client |
| `{"t": "evt", "origin": "local" or "external", "event": {...}}` | server → client |

Ids are integers from 0 to 2^53 − 1, chosen by the client. Events are the storage events of [SIDECAR.md](SIDECAR.md), sent to every session of the vault; `local` marks the session whose request caused them. The events of a request arrive before its response.

### 5.3 Session methods

| Method | Params | Result |
| --- | --- | --- |
| `hello` | `{}` | `{"serverApi", "protocolV", "fingerprint", "deviceId", "name", "invite", "vaults": [{"id", "role"}], "vault", "maxMessageBytes"}` |
| `redeem` | `{"code", "name", "person"?}` | `{"deviceId", "vaults": {"<vault>": "<role>"}}`; invite sessions only |
| `open` | `{"vault"}` | `{"vault", "role", "mode", "readOnly", "capabilities", "limits"}` |

`maxMessageBytes` is `limits.max_message_bytes` (section 7): a client does not send a larger request. `open` binds the session to a vault it is a member of; storage methods and the live channels act on the bound vault. Opening another vault leaves the first. `name` and `person` are at most 100 bytes each.

### 5.4 Owner methods

On the bound vault, for owners (checked against the members file at each call):

| Method | Params | Result |
| --- | --- | --- |
| `invites.create` | `{"role", "ttlMinutes"?}` | `{"code", "expiresAt", "fingerprint"}` |
| `invites.list` | `{}` | The vault's invites: `id`, `vault`, `role`, `createdBy`, `createdAt`, `expiresAt`, `usedAt`, `usedBy` (never the code or its MAC) |
| `invites.revoke` | `{"id"}` | `{}` |
| `members.list` | `{}` | The vault's members: `deviceId`, `name`, `person`, `role`, `fingerprint`, `addedAt` |
| `members.setRole` | `{"deviceId", "role"}` | `{}` |
| `members.remove` | `{"deviceId"}` | `{}` (removes the device from this vault only) |

Codes are 10 characters of Crockford base32 shown as `XXXXX-XXXXX`; case, separators and look-alike letters are ignored when typed. Invites live 10 minutes by default (`limits.invite_ttl_minutes`), at most 7 days, and are used once.

### 5.5 Storage methods

The storage methods of SIDECAR.md with the same params and results, on the bound vault, each with the action it needs:

| Action | Methods |
| --- | --- |
| read | `list`, `read`, `readMany`, `listGroups`, `getBlob`, `listBlobs`, `readVaultFile`, `listVaultFiles`, `listRevisions`, `readRevision` |
| write | `create`, `createMany`, `write`, `move`, `restore`, `createGroup`, `renameGroup`, `deleteGroup`, `putBlob`, `restoreBlob`, `writeVaultFile`, `saveRevision`, `restoreRevision` |
| trash | `trash`, `trashGroup`, `trashBlob`, `trashVaultFile` |
| owners only | `purge` |

Other methods (the desktop's own methods, `verify`) are `unknown-method`. A write to a blocked note by a non-owner is `denied`.

**Flush first.** Before any storage call the server writes the pending live-sync text of every open note, so a call sees the latest text and its expected revision is checked against it. A storage call that changes an open note rebases that note's hub onto the stored text (SYNC.md section 6); trashing or deleting it ends its live session with `refused` `unknown-note`.

### 5.6 Error codes

The storage codes of SIDECAR.md, plus:

| Code | Meaning |
| --- | --- |
| `denied` | The role or the note's block does not allow it, or the device is not a member of that vault. |
| `no-vault` | A storage or owner method before `open`. |
| `not-allowed` | An invite session that has not redeemed yet, or `redeem` on a member session. |
| `invite-rejected` | The code is unknown, expired or used (deliberately the same answer). |
| `last-owner` | The change would leave the vault without an owner. |

## 6. Live channels

`sync`, `awareness` and `policy` carry the frames and messages of SYNC.md section 10 for the bound vault. The server runs one hub per open note; the first `subscribe` opens it from the vault file (and the hub's saved state, section 6.1), and it closes when nobody is subscribed and its text is written.

- The member's role is the hub role; the vault policy (mode and blocks) is the hub policy. A member's identity in awareness states is set by the server from the members file (device id and name); a claimed identity is replaced.
- Owners change the policy with `set-mode` and `block` on the `policy` channel; anyone else gets an `error` `not-owner`.
- A device has at most one open `takeover-request` per note: a new one replaces the older, which is answered with `takeover-result` `granted: false`.
- Before any part of a guest's update or step 1 state vector is decoded, the hub checks it (`crates/postapad-sync/src/guard.rs`): every count must fit the bytes that follow, every string must be UTF-8, nested values may be at most 64 deep, and item kinds a note never uses (moves, weak links) are not accepted. Anything else is refused as `malformed`.
- The hub's text goes to the vault file through the vault's single writer: changes are coalesced and written before any storage call, with the note's expected revision. A revision conflict merges the other change by lines; text that cannot be merged is kept as a new note `Conflict: <title>`. Nothing is overwritten unseen.
- A `sync` or `awareness` message must fit one session message (16,256 bytes): a subscriber whose outgoing frame would not fit is unsubscribed with `refused` `too-large` and joins again.

### 6.1 Saved hub state

Each hub keeps its CRDT state outside the vault, in the server's data directory (`state/<vault>/ydocs/<noteId>.<lineage>.bin`). It is a cache: losing it costs only a new lineage when the note is next opened (SYNC.md section 9).

The file also holds the text the hub knew to be on disk, whether it has a change the file lacks, and (Rust-only, not part of any shared format) the text of the file write about to start. The hub stores the state with that text before each write, so a stop between the write and the next state file is not read as an outside change: when the note is opened and the file equals that text, it is the hub's own disk text. A state file without it (older server) opens as before. The file format is `PXH2`; an older server that reads a `PXH2` file treats it as damaged and starts a new lineage (downgrade only, accepted before release). The rule is pinned by `fixtures/sync/writing.json`, which the TypeScript and Rust hubs both run.

## 7. Limits and configuration

`server.toml` in the data directory:

| Key | Default | Meaning |
| --- | --- | --- |
| `server.bind` | `127.0.0.1:8787` | Listen address |
| `server.public_url` | | The address shown to devices |
| `server.trusted_proxies` | `[]` | Reverse proxies (addresses or `address/prefix` networks) whose `X-Forwarded-For` names the client address |
| `server.allowed_origins` | the app's origins | Web origins (`scheme://host[:port]`, no path; `"*"` for any) that may read `/v1/info` from a page and open `/v1/ws` from a page. Default: `app://postapad` (the desktop app), `https://postapad.isaack.dev` and `https://postapad.github.io` (the hosted web app), and, only while `server.bind` is a loopback address, pages served from `http://localhost`, `http://127.0.0.1` or `http://[::1]` on any port (development builds and test runs). Setting the key replaces the defaults entirely: list every origin the web app is served from, such as your own copy of the app |
| `limits.max_connections` | 256 | Open WebSocket connections in total; also HTTP connections not yet upgraded, in total |
| `limits.max_connections_per_ip` | 16 | The same per client address |
| `limits.invite_attempts_per_hour` | 20 | Invite links per client address and hour |
| `limits.invite_ttl_minutes` | 10 | Default invite lifetime |
| `limits.max_message_bytes` | 1 MiB | Largest `rpc` request |
| `limits.max_participants` | 8 | Subscribers per note (`refused` `full` beyond) |
| `limits.max_doc_bytes` | 8 MiB | Largest hub state (`refused` `too-large` beyond) |
| `limits.max_updates_per_second` | 100 | Updates per subscriber and second (`refused` `rate-limited` beyond) |
| `policy.default_mode` | `co-edit` | The vault mode when the vault has none (`co-edit`, `exclusive`, `view`) |

A client address is an IPv4 address, or the /64 network of an IPv6 address (an IPv4 address written as IPv6 counts as IPv4). Behind a reverse proxy every connection comes from the proxy, so all clients would share one budget: list the proxy in `server.trusted_proxies` and the server counts the address the proxy appended to `X-Forwarded-For` instead (the rightmost entry that is not itself a trusted proxy; without a usable header, the proxy's own address). Only list proxies that set the header themselves, and do not let clients reach the server around them. A connection from a trusted proxy is not limited per address before its request is read, only in total.

Which proxies to list:

- **Caddy in a compose network** (the deploy kit): the proxy is another container, so the network needs a fixed subnet, and that subnet is the entry (the kit uses `172.29.80.0/24`). Caddy replaces any `X-Forwarded-For` a client sends with the client address it saw. The server's port is not published, so nothing reaches it around Caddy.
- **`tailscale serve` on the same machine** (`server.trusted_proxies = ["127.0.0.1"]`): the proxy connects from loopback and adds the tailnet address of the device. This is safe only because nothing else can connect to the loopback address of the server's machine, or, in the deploy kit, of its container, which shares the network namespace of the Tailscale container. Do not list `127.0.0.1` when other users or programs on the machine can reach the port: any local connection could then claim another address.
- **The desktop app's embedded server** lists `127.0.0.1` and `::1` while it listens on loopback, which is what `tailscale serve --bg <port>` needs; on the Tailscale or all-networks bind there is no proxy and nothing is trusted.

Devices that reach the server through the relay (the desktop's embedded server only) all arrive from this computer. They are not counted under one address: each paired device has its own invite budget, keyed by its Noise key (and its own limit on sessions).

On Windows the key files are protected by the permissions the data folder inherits, not by a file mode as on Unix: keep the data directory in a folder only the server's user can read.

A session that leaves more than 8,192 outgoing messages or 32 MiB unacknowledged is closed with `4429 slow-consumer`. A WebSocket message the server cannot hand to the network within 20 s (the client stopped reading) ends the link; the session then waits for the client to come back as after any lost link (section 3).

## 8. Privacy

The endpoint logs nothing about traffic: no payloads, note text, keys, invite codes, tokens or client addresses. Addresses are held only in memory, for the limits of section 7. The server's private key and the invite MAC key are files in `keys/` readable only by the server's user.

## 9. Running the server

The `postapad` command line tool runs the server when it is built with the `server` feature (`cargo build --release -p postapad-cli --features server`); the container image `ghcr.io/postapad/postapad-server` is that build. A ready-made Docker setup with HTTPS (Caddy) or Tailscale is in the `postapad-server` repository.

```
postapad serve init [--data DIR] [--bind ADDR] [--public-url URL]
postapad serve [--data DIR] [--config FILE]
postapad serve invite --vault ID [--role owner|editor|viewer] [--ttl-minutes N] [--data DIR] [--config FILE]
```

- The data directory is `--data` or the `POSTAPAD_SERVER_DATA` environment variable, and must exist or be creatable. `init` creates it with the server's keys and a `server.toml` (section 7) and prints the server fingerprint. It is safe to repeat: keys and an existing config are kept, and `--bind` or `--public-url` against an existing config is refused. The generated config contains a `public_url` only when `--public-url` was given: addresses are configuration, never part of the program.
- `serve` listens on `server.bind` until it is stopped. It needs TLS in front of it (a reverse proxy, or Tailscale) for any address other than loopback, and says so at start-up. It prints the listen address and the fingerprint, and nothing else.
- `invite` creates the vault when it does not exist, then one invite and prints the code once, with the server address (if configured) and fingerprint. Without `--role` the invite is for an owner while the vault has no owner, and for an editor afterwards. The lifetime defaults to `limits.invite_ttl_minutes` and is at most 7 days. It works while the server runs. Only a keyed MAC of the code is stored, so a lost code cannot be shown again; create another.
- A stopped server needs no special shutdown: every file is written atomically.
- Back up the whole data directory (it holds `keys/`); keep the copy private.

The desktop app can also run this endpoint for the one vault it has open (Settings > Remote access, [DESKTOP.md](DESKTOP.md) section 18). It is the same server inside the desktop's storage engine (the sidecar's `$serve`, [SIDECAR.md](SIDECAR.md) section 7.3), with these differences: the vault is the open folder, written by the engine's single writer, and its id is the vault's own id; the data directory (keys, members, invites, live-note state) is in the app's user data, one per vault, never inside the vault; the desktop user is the only owner and manages invites and members locally, not as a member device, so invites are for editors and viewers only; it listens on loopback unless the user chooses the Tailscale address or all networks and confirms it; the default configuration of section 7 applies.

## 10. Clients

The web app's client is `apps/web/src/storage/remote-backend.ts`, with the link in `packages/protocol/src/links/ws-direct.ts` and the browser socket in `apps/web/src/net/server/`. Another client follows the same rules:

- **Addresses are configuration.** The user types the server's address (`https://host[/prefix]`, or `http://localhost:<port>` for a server on the same machine); the client derives `/v1/info` and `wss://.../v1/ws` from it. Addresses with credentials, a query or a fragment are refused. Nothing secret is ever part of a URL.
- **Pinning.** Before the first contact the client reads `/v1/info`, checks `serverApi` and `protocolV`, computes the fingerprint from `publicKey` itself and compares it with the one given with the invite. The key is then pinned; a server with another key fails the handshake.
- **Joining.** One link with the invite opening, `XXpsk3` as initiator, then `redeem` with the code, the device name and, optionally, the person. `invite-rejected` ends that attempt; `not-allowed` means the device is a member already. A link lost before the answer leaves the outcome unknown: connecting as a member tells.
- **Identity.** The device's Noise key pair is the same one it pairs with other devices; the server knows the device by it.
- **Session.** Members connect with `hello` (key), Noise KK, then `hello` and `open` on the `rpc` channel. The storage methods are the sidecar's, so the desktop's sidecar client runs over the `rpc` channel unchanged; methods the server does not serve (`listAllBlobs`, the ledger, text search, foreign files) are left out of the remote backend and its capabilities.
- **Lost links.** A lost link is replaced after 0.5 s × 2ⁿ (at most 30 s, with jitter) and the session resumes. Close codes `4400`, `4401` and `4403` end the connection; others are retried. When the server no longer has the session (section 3), the client starts a new one, opens the vault again, ends requests that were in flight as "outcome unknown" (resolved by reading, never by sending them again blindly) and tells its listeners to reload (`reset`). Requests made while no session is open fail at once as `unavailable`.
- **Errors.** `denied` on a storage method (a viewer, or a blocked note) is the storage error `read-only`.
