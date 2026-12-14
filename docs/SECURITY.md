# Security

Postapad makes no external network requests by default: no CDN, external fonts or analytics.

## Content-Security-Policy

Defined once in `apps/web/csp.ts`, injected as a `<meta>` tag at build time (and reusable as an Electron response header).

| Directive | Value | Reason |
| --- | --- | --- |
| default-src | 'self' | Strict fallback, own origin only |
| script-src | 'self' 'wasm-unsafe-eval' 'sha256-<plugin boot>' blob: | No eval. 'wasm-unsafe-eval' lets own-origin WebAssembly compile (the QR scanner and the device crypto) and allows no eval or inline script; it stays in safe mode. **Exception**: sandboxed plugin frames are `srcdoc` documents that inherit this policy, so it admits their one inline boot script (by hash) and the plugin bundle loaded from a `blob:` URL inside the opaque frame (whose own network access is closed). This cannot be narrower while plugin frames are `srcdoc` documents, so the app never turns a `blob:` URL it makes itself into a script, worker or import (a test lists the files that make object URLs and checks that). Safe mode adds a second policy without them |
| style-src | 'self' | No inline styles |
| img-src | 'self' data: blob: | data: for small inline icons, blob: for local object URLs |
| font-src | 'self' | Bundled fonts only |
| connect-src | 'self' https: http://localhost:* http://127.0.0.1:* wss: ws://localhost:* ws://127.0.0.1:* | **Exception**: opt-in AI providers, the opt-in AI web search server, the opt-in git backup (web build), the network origins granted to plugins with the `net` permission, and the user-configured sharing relays (`wss:` and loopback `ws:`; `https:` does not cover `wss:`). A second policy added at startup (the connect lock) narrows it to the origins in use at that moment, so with all of them off only `'self'` is reachable; a new AI, search, backup or relay origin needs a reload. Plugin origins are not in that lock: plugin traffic leaves the page only through its locked net frame (`/plugin-net.html`), whose own policy lists exactly the granted origins and is replaced as soon as a grant or revoke happens. On the desktop app the same policy is sent as a header, but the page only ever contacts the enabled relays (AI, GitHub and updates go through the main process), and the main process lets plugin traffic from the net frame reach only the plugin origins it has been told about (see below). The main process admits relay WebSockets only from the app's own page, never from an embedded video player or a plugin frame |
| worker-src | 'self' blob: | The offline service worker (`/sw.js`, registered at the app scope only); classic `blob:` workers inside plugin frames |
| frame-src | 'self' https://www.youtube-nocookie.com https://player.vimeo.com | **Exception**: opt-in video embeds (Settings > Links and embeds, off by default). Blocked at startup while off, see below |
| manifest-src | 'self' | Web app manifest (`/manifest.webmanifest`) |
| object-src | 'none' | No plugins |
| base-uri, form-action | 'self' | Prevent base/form hijacking |
| frame-ancestors (header only) | 'none' | Not supported in meta tags; applied by the desktop shell |

The exceptions are `frame-src` for opt-in video embeds and for the plugin net frame (`/plugin-net.html`, same origin, no script), `connect-src` for the opt-in network features, `script-src` for own-origin WebAssembly, and `script-src`/`worker-src` for sandboxed plugin frames (`manifest-src` only restates the same-origin default for the installable app).

### Video embeds (frame-src)

A static host (GitHub Pages) can only ship one fixed `<meta>` policy, so the two player origins are listed in it. To keep frames blocked by the browser itself while the setting is off, the app adds a second policy, `frame-src 'none'` (`CSP_FRAMES_OFF` in `csp.ts`), as the first thing at startup. A document enforces every policy it has, so with the setting off no frame can load at all, whatever the app code does. A policy cannot be removed again: turning embeds on in a session that started with them off asks for a reload; turning them off adds the lock at once and removes any player.

With embeds on, a YouTube or Vimeo link in a note gets a placeholder; the player loads only after a click on that placeholder, from `www.youtube-nocookie.com` (privacy-enhanced mode) or `player.vimeo.com` (`dnt=1`), in an iframe with `sandbox="allow-scripts allow-same-origin"` (cross-origin, so it cannot reach the app; no popups or top navigation), `allow="fullscreen; picture-in-picture"` and `referrerpolicy="strict-origin"`. Loading a player contacts that site; the setting says so. The note keeps the plain link; nothing is written to it.

The link preview (also off by default) needs no exception: it shows the link text written in the note and the URL's host, and fetches nothing.

## Offline cache

The service worker only handles same-origin GET requests under its scope, only creates and deletes Cache Storage entries named `postapad-*`, and never uses the global `caches.match()`. It makes no network requests other than fetching the app's own files. Any future opt-in feature that needs an external origin must add one commented line in `csp.ts` and a row here.

## Desktop app (Electron)

The desktop shell loads the same web build from its own `app://postapad` origin with context isolation and the sandbox on. Details are in [DESKTOP.md](DESKTOP.md): window and navigation isolation (section 5), validation of every IPC call in the main process (section 7), no network by default (section 13), the Electron fuses plus the unsigned installer (section 14), plugins (section 17), and the opt-in embedded server, the app's only listening socket (section 18; see "Remote access from the desktop app" below). The fuses of the packaged `Postapad.exe` are read back and compared with the build config in CI (`scripts/check-fuses.mjs`).

## Desktop update check (opt-in network request)

The desktop app's main process asks GitHub Releases (`https://api.github.com`, and, only in a packaged app while the API is rate limited, the exact URL `https://github.com/postapad/postapad/releases.atom`; nothing else) for a newer installer only when the user chooses Help > Check for updates, or at start when Settings > Updates > "Check for updates on start" is on (off by default). The renderer makes no part of this request. The installer is never downloaded by the app; "Download installer" opens the Release page in the browser. Details: [DESKTOP.md](DESKTOP.md) sections 13 and 15.

### Signed app content updates

Since the same check also asks `https://postapad.isaack.dev` for `release.json` and `release.json.sig`, a newer web build can be downloaded by the desktop app, after the user presses Download. This is the one code-update path in the app, so it is fail closed:

- The signature (ed25519) covers the exact bytes of `release.json`; the shell verifies it with public keys built into the app (two keys: active and standby) before reading the manifest. No valid signature, no update. A compromised website, CDN or network cannot make the app run other code.
- Every file is checked against the signed SHA-256 and size when downloaded and again before each response is served.
- Only strictly newer versions are accepted, against a stored floor that never decreases (no replay of an old signed release). A layer that needs a newer shell or a different CSP is never run.
- The CSP, network policy and file-type table belong to the shell and do not change with the downloaded layer.
- Requests come from the main process only, on a user-started check (or the opted-in start check), https only, one allowed host, no redirects, no cookies, no identifiers beyond the user agent `Postapad-desktop`.
- Reload flushes every window's notes before switching; a layer that fails to start is rolled back automatically and not offered again.
- The signing key lives only in the protected `web-release` environment of the CI; see [RELEASING.md](../RELEASING.md). A leaked key is replaced by switching to the standby key and shipping a shell that drops the old one; shells that have not updated yet still trust the leaked key until they do.
- Known limit: a host that withholds updates (or keeps serving the current release) cannot be detected from the app, since manifests carry no expiry.

## Plugins can leak what they read

A plugin frame has no network access of its own: its policy has `connect-src 'none'`, `frame-src 'none'` and `form-action 'none'`, and requests go through the app, which checks the origin the user approved. That does not make it a secrecy boundary. WebRTC (ICE servers: STUN and TURN) and the DNS lookups behind it are not governed by `connect-src` in Chromium or WebKit, so script that can read note text could encode it into an ICE server host name. The app takes these steps, all best effort:

- The frame's boot script removes the WebRTC globals before any plugin code runs, and refuses the ways it knows to make a child frame, which would be a fresh set of globals with WebRTC: the element factories refuse frame tags, `customElements.define` refuses a customized built-in frame element, every Trusted Types policy's `createHTML` and the parsers that also take a string refuse markup with a frame tag or a declarative shadow root, and `XSLTProcessor` is removed. A frame that appears anyway, in the document or in a shadow root, has its WebRTC globals deleted and is removed. A route not known yet is not covered. `frame-src 'none'` does not stop a child frame by itself (it governs URLs, not an `about:blank` or `srcdoc` child). The browser also gives such a child its own opaque origin, so a plugin cannot read its globals or load its own `blob:` scripts into it. Plugin code shares the JavaScript realm with these checks, so they are hardening, not a boundary.
- The frame's policy has no `webrtc` directive: Chromium reports it as unrecognized, so the boot script's removal is what blocks WebRTC.
- WebRTC inside a plugin's own `blob:` workers is not closed by these steps.
- The desktop app does not change the WebRTC handling of the main page: Electron's setting covers the whole page, and sharing needs it.

So: a plugin with `notes.read` or `notes.read.text` can leak what it reads. A plugin that is "Not verified" is trusted code and the install dialog says so. Plugins without those permissions see no note data. Exporters need `notes.read.text` and get only the notes the user picks for each export. Keys a plugin forwards are replayed only while its frame has the keyboard and never reach commands that write notes or accept suggestions.

## Plugins on the desktop app

Plugins run in the same sandbox as on the web ([PLUGINS.md](PLUGINS.md) section 7): an opaque-origin frame with no network access of its own and no access to the app's storage. As on the web, that does not stop a plugin that can read notes from leaking them through WebRTC or DNS, which no page policy governs; see "Plugins can leak what they read" above. The desktop app adds:

- Plugin frames never get the desktop bridge: it is attached to the top frame only, and the main process refuses every call from a frame.
- A plugin frame may load only its own `srcdoc` document; the main process refuses any other navigation of a frame (embeds aside), the app's own pages included.
- Network: plugin requests are made by the page's net frame, whose own policy lists only the origins granted to enabled plugins. The page tells the main process the same list once as it starts, and main lets only that frame's requests to exactly those origins through, until the page loads again; it accepts the list from the main window only. A grant made while the app runs needs a yes in an OS dialog that main shows, which the page cannot answer. With no grants, the desktop page still cannot reach the network.
- `--safe-mode` on the command line starts the app in safe mode (no plugins), like `?safe-mode` on the web.
- Installing from a link: the main process first asks you in a system dialog that names the address, then downloads the file over https without cookies or saved sign-ins, up to 11 MiB. Nothing is installed until the app has checked the file and you have confirmed its name, publisher and permissions.

## Links in notes

Rules in [FORMAT.md §6.3](FORMAT.md). Only `http://`, `https://` and `mailto:` URLs can be opened (`isOpenableUrl` in `packages/core/src/links/`); they open outside the app (a new tab with `noopener`/`noreferrer`, or the system browser on desktop) and never navigate the app window. Note links open the note inside the app. Postapad fetches nothing a note points to (no page titles, icons or remote images; `img-src` above already blocks remote images). The optional link preview cards use only the note's own text; links on them open outside the app like any other.

## AI (optional)

- Off by default. Until you turn AI on and add a provider, the app makes no AI requests and shows no AI controls.
- Keys stay on this device. On the desktop app a key is stored in the OS keychain and only the main process uses it; on the web app a key lives in memory for the session, and is kept (sealed in IndexedDB) only if you tick "remember key". Keys are never written to settings, logs, exports, debug information or URLs.
- Requests go only to the providers you configure: the desktop app reaches only the origins of your providers, and the web app's content security policy only allows connections to them.
- On the desktop app, each page tells the main process once, as it starts, which provider origins it may use (none while AI is off); main ignores any later attempt to add one until the page loads again. The page's start is marked by the preload's first message, in the same ordered stream as the page's own messages, so the order of navigation events cannot leave a new page with the old page's list or with none; messages from an older document of the same window are refused. A window opened by a page never gets an origin that page did not have, and app windows can only show the app page itself. What stays possible, by design: the origins you had configured when the page started stay reachable until it reloads, even if you remove a provider meanwhile (a key is still only sent to the address it was saved for); and a script that could change your saved settings and then reload the page would be trusted like your own settings. A provider name on the internet must use https, so the certificate check stops a name that is redirected (DNS rebinding) to a machine on your network; plain http is accepted only for this computer (`localhost`, `127.0.0.1`, `[::1]`; other `*.localhost` names count as internet names on the desktop, since the system may look them up in DNS) and local network names, which you chose yourself.
- The Antigravity CLI provider (a local program the desktop app starts) only gives text answers. Started plainly, the CLI is an agent that can edit files, read outside its folder, run commands and search the web, so text injected through a note could make it act. Each run therefore uses an agent with no tools, written into a new empty temporary folder, plus settings for that run only that deny every file, command, URL and MCP permission; the prompt goes to the CLI (on stdin, never on the command line) only after the CLI confirms that agent and its strict permission mode, and any tool step or unknown event ends the run. The CLI still offers one tool that cannot start work (listing and stopping its own background tasks, of which a run has none). The limits were checked with a specific agy version; the AI settings warn when a different version is installed. Nothing from the page reaches the command line or the environment, the process starts without a shell and with a minimal environment, at most 2 runs per window and 4 in total, and its error text is redacted before it reaches the page. The provider must still be added in the AI settings, and runs only when the program is installed; `POSTAPAD_AI_AGY=0` switches it off. What you send is kept in the CLI's own conversation history, as when you use the CLI directly.

## Self-hosted server

The self-hosted server (contract in [SERVER.md](SERVER.md)) keeps your vaults on a machine you run, so you can reach them from other devices. What it protects, and what it does not:

- **Who can connect.** Only devices that are members. A device is known by its own key pair, not by a password or an account. Every connection runs an encrypted Noise handshake; a member's device checks the server's key against the one it saved when it joined, so a different server is refused, and the server checks the device's key against its member list. TLS in front of the server (a reverse proxy or Tailscale) only adds transport encryption; the proxy sees encrypted bytes.
- **Joining with an invite.** An owner creates a one-time code (10 characters, valid 10 minutes by default, at most 7 days). The code travels inside the encrypted session, never in a URL. The server stores only a keyed hash of each code, with the key in a separate file, so a copy of the invite list does not reveal or help guess codes. A connection gets one try: a wrong code ends it. Invite connections are limited per address and hour (`limits.invite_attempts_per_hour`, 20 by default). Codes are compared without early exit, and used or expired codes stay in the list as history but can never be used again.
- **What a member can do.** Roles are per vault: viewers read, editors also write and trash, owners also manage members, invites, the vault's editing mode and permanent deletion. The role is checked at every entry point (storage calls, live editing, presence, policy); a role change or removal applies to open connections at once, and a removed device is disconnected. An owner can block a note so that only owners edit it.
- **What the server holds.** The vault in plain files, like a home computer holds them. Encrypting the disk is the job of the machine's operator. The server's private key and the invite key are files readable only by the server's user; back them up with the data folder.
- **Limits against overload.** Connections per address and in total, including connections that have not finished their HTTP request (each must send its header within 10 seconds); IPv6 addresses are counted by their /64 network. Sessions per device, message and document sizes, participants per note, live edits per second, and what may wait for a client that does not read. A client that stops reading loses its link (its session can resume). Untrusted bytes from the network (session frames, requests, live edits, presence) are checked before they are decoded, so oversized counts, broken text encoding or deep nesting are refused instead of exhausting memory or crashing the server; fuzz tests cover these parsers.
- **Behind a reverse proxy.** All connections then come from the proxy. List it in `server.trusted_proxies` so the limits count the real client address from `X-Forwarded-For`; only do this when clients cannot reach the server around the proxy. The deploy kit sets this for both of its setups.
- **Which web pages may connect.** `/v1/info` is readable from a page, and `/v1/ws` can be opened by a page, only from the origins in `server.allowed_origins` (by default the Postapad app and, on a loopback bind, local development pages). Without this any website could probe a loopback or LAN server for its stable fingerprint, or burn its invite budget. Native clients send no `Origin` header and are not affected; this is not an access control for members, whose keys still decide everything.
- **A link that never starts a session.** The opening message, the handshake and the session `hello` must finish within 12 s, so a silent client cannot hold a connection slot.
- **Invite and member files.** Every change of `invites.json` and `members.json` runs under a file lock (`invites.json.lock`, `members.json.lock`) shared by the server and the command line, so `serve invite` next to a running server can never write back an older copy that makes a used invite valid again. A device that is removed, or that stops being an owner, loses its open invites; a vault has at most 100 open invites.
- **Default settings.** The server listens on `127.0.0.1` only until you choose another address in `server.toml`.
- **Logs.** The server logs no note text, keys, invite codes or client addresses.

What is out of scope: someone with access to the server machine or its data folder can read the vaults and add devices (the host is the root of trust). A member can read everything in the vaults they belong to, and editors can change it; removal stops further access but cannot take back what they already copied.

### Remote access from the desktop app

The desktop app can run the same server for the vault it has open (Settings > Remote access; details in [DESKTOP.md](DESKTOP.md) section 18). Everything above applies to it; in addition:

- **Listening sockets.** None by default. Only after the user turns remote access on for a vault does the app listen, on one TCP port, and only on `127.0.0.1` unless the user picks "Tailscale address" (this computer's Tailscale address only) or "All networks", each confirmed in an operating-system dialog that the web page cannot answer. The storage engine itself refuses any other kind of address. Turning it off, closing the app or switching vaults closes the port.
- **What is exposed.** Exactly the server routes: `/v1/info` (the server's public key and fingerprint, nothing about the vault) and the encrypted session for members and invite holders. Members reach only this one vault. There is no web page, no file listing and no admin route on the port.
- **Administration stays local.** Invites and members are managed by the desktop app through its storage engine's standard input, never over the network, and no owner key exists that could be copied off the computer. The desktop user is the only owner; invites are for editors or viewers.
- **Keys.** The server's private key and invite key are kept in the app's own data folder (one folder per vault), never inside the vault folder, which may be synced or shared. Turning remote access off keeps them, so the fingerprint stays the same.
- **Plain HTTP only on this computer.** The port speaks plain HTTP around the encrypted session. Devices other than this computer need HTTPS in front of it: `tailscale serve` (shown in the settings) or a reverse proxy.
- **No change to the desktop page's limits.** Its content security policy and the main process's request filter are the same with remote access on: the page manages the server through the main process and never connects to it.

#### Through paired devices' relay (opt-in)

By default the app joins a paired device's relay room only while a sharing dialog is open. Settings > Remote access has one opt-in exception, "Also reachable through paired devices' relay" (off by default): while remote access runs, the app stays in the relay rooms of its paired devices, so a paired device can open the vault without any network address.

- **Pairing alone grants nothing.** The paired device's session ends in the same server session a direct connection gets, keyed by the device's Noise key from the pairing record (authenticated by the pairing handshake, not claimed by the device). A key that is a member of the vault gets exactly its role. Any other paired key can do one thing: redeem a one-time invite that the owner made in Settings > Remote access (a code, 10 minutes by default, one try per session; the same limits as for a direct invite). Removing the member, or changing its role, applies to its next message.
- **No bypass, no second writer.** The page only carries the encrypted session's messages to the storage engine, which runs the server's own session code: the same role and block checks, the same single writer. Nothing about the vault is decided in the page.
- **What the relay sees.** The same as for any paired-device session: ciphertext and room sizes. The home app and the engine see the plaintext, as for any server.
- **Off means off.** Turning the option off, stopping remote access or closing the app leaves the rooms and ends every relayed session. The shell lets only the main window carry these messages, and only while the server runs.

## Sharing and relay

Sharing notes between your own devices, and pairing them, can use a **relay**: a small server that introduces two devices and passes opaque messages between them. Postapad has no relay of its own and the app contains no relay address; you add one you trust (Settings > Sharing), and it stays off until you turn it on. Formats and message rules are in [SHARE.md](SHARE.md), [PROTOCOL.md](PROTOCOL.md), [SESSION.md](SESSION.md) and [CRYPTO.md](CRYPTO.md); this section is what that means for your privacy.

**Before anything connects.** A relay is contacted only if it is in your list and switched on, the page's content security policy admits its address (a relay added after the page started needs one reload), and you agreed to "Connect to <host>?" (asked once per host, or implied by "Receive while the app is open", which you turn on knowing it connects). A relay address from a QR invite is never trusted on its own: it is used only if you already have that relay enabled. Addresses must be `wss://` (plain `ws://` only for this computer), with no password or query in them.

**What a relay can see.**

- Your network address, and when and for how long a device is connected.
- Opaque room names and who sits in them. Pairing by short code uses a public number (1 to 9999) the relay hands out; sessions between already paired devices use a room name derived from the pairing key and the UTC day, so the relay cannot link two days, and a third party cannot find or join a room.
- How many messages move, how big they are and when. Message sizes are limited (16 KiB per signal, 64 KiB per forwarded frame), which also bounds what the sizes say.
- Nothing else. Pairing messages are a password-authenticated key exchange (the code never leaves the two devices); everything after it is encrypted end to end between the two devices' keys. The relay cannot read note text, titles, labels, file names, attachment bytes, device names, the short code or a passphrase, and it cannot change a message without the receiver noticing. The connection set-up of a direct (WebRTC) link travels inside those encrypted messages, so the relay cannot redirect it. The relay's software prints no message content, room names, tokens or addresses to its log.

**What a relay cannot stop.** It can refuse service, delay or drop messages, and see the metadata above. It cannot pair two devices by itself or impersonate a paired device: a device is known by its own key, and a session checks both devices' keys.

**One guess per code.** A short code is the public number plus six digits. Only the two devices know the digits, and one run of the exchange tests exactly one guess: a wrong code pairs nothing on either side, and trying again needs a new pairing attempt. The relay also limits how fast one address can ask for codes and join rooms. After pairing, both screens show a **fingerprint** of the other device; if you want to be sure it is the right device, compare them.

**The forwarder.** When a direct connection is not possible, a relay may offer to carry the encrypted frames itself (the "forwarder"). It is off in a relay unless its operator turns it on, and Postapad asks once per session before using it. It sees the same as above plus the volume of data.

**No global revocation.** Removing a paired device removes it on this device only. The other device still holds your keys until you remove it there too, and nothing tells it. If a device is lost, remove it on every device you still use and pair again where needed.

**Limits a relay applies.** So that one client cannot use it up for everyone: connections per address, messages per second per connection, codes and joins per address per minute, codes per minute over all addresses once most code numbers are taken, rooms and seats per connection and per address (IPv6 addresses are counted by their /56 network), a few open codes per connection and per address (a code that nobody joined is released when its owner leaves), separate caps for pairing rooms and session rooms, a cap on signals waiting for an absent device, and, for the forwarder, a daily byte budget per room and per address. Over a limit the relay answers `rate-limited` with a wait, and the app says that the relay is busy. The defaults are in [PROTOCOL.md](PROTOCOL.md) section 9 and are configurable.

**Access token mode.** A relay can require an access token (`auth = "token"`). The relay keeps only the SHA-256 hash of each accepted token and compares them without early exit. In Postapad you type the token next to the relay in Settings > Sharing; it is sealed in this device's key store (the same one as AI keys), is not part of the settings and is not exported with them, and is sent only in the first message on the connection, never in the address, a log or a URL. Token mode keeps strangers from using your relay; it does not change what the relay can see.

**Running your own relay.** Two ways are described in the deploy kit (Docker with automatic TLS, or Cloudflare Workers on the free plan):

- The relay holds rooms in memory. On Cloudflare it saves what has to survive a restart (who holds which seat, with a short-lived resume token, and the code table) to the platform's storage a few seconds after a change; it does not save message bodies, queued messages, times, counters or addresses. A restart can lose the last few seconds of that, and clients then reconnect and rejoin.
- The Cloudflare worker accepts only the origins you list in `RELAY_ALLOWED_ORIGINS` (if set), so other websites cannot make their visitors spend your quota; native clients without an `Origin` header always pass, so it is not authentication (use token mode for that). The native relay has the same option (`allowed_origins`).
- Behind a reverse proxy, name the header that carries the client address (`client_ip_header`) only when clients cannot reach the relay around the proxy; otherwise per-address limits would trust a header anyone can send.
- Anyone who can read the machine's memory or the platform's storage sees the metadata above. They still cannot read your notes.

## Testing

End-to-end tests fail on any CSP violation, console error or uncaught page error (`apps/web/e2e/fixtures.ts`).

## Reporting

Please report vulnerabilities privately via GitHub security advisories.
