# claude-connect — Design

Remote viewing and control of Claude Code sessions running on your Mac, from a
static web app hosted on GitHub Pages, with no cloud backend.

This document is the agreed design. Every decision below was confirmed in the
design Q&A on 2026-08-09.

---

## 1. Goals

- **See** the live stream of any Claude Code session running on the Mac from a
  phone (or any browser), including tool activity.
- **Reply** to sessions remotely: send messages, answer permission prompts,
  interrupt.
- **Switch** between sessions/projects, see their status, get notified when a
  session finishes or blocks on a question.
- **No cloud backend.** The web client is a static page on GitHub Pages; the
  Mac runs a local bridge; they talk peer-to-peer over WebRTC.
- **Secure by default:** QR-code pairing, end-to-end encryption, per-device
  approval on the Mac.

### Non-goals (v1)

- Typing into the Claude **desktop app's** UI (no public API for that; see
  reply routing below for what we do instead).
- Web Push notifications while the page is fully closed (requires a push
  backend). Notifications fire while the app is open, including backgrounded.
- Multi-user / multi-machine support. One Mac, one user, N personal devices.

---

## 2. Environment facts this design is built on

Verified on the target machine (2026-08-09):

| Fact | Value | Consequence |
|---|---|---|
| Node | v24.19.0 | Modern ESM, `globalThis.crypto` (WebCrypto), native `fetch` |
| Arch / OS | x86_64, macOS Monterey | Prefer pure-JS deps; native prebuilds must cover darwin-x64 |
| tmux | not installed | Setup offers `brew install tmux` |
| claude CLI | not installed | All sessions come from the **desktop app**; setup offers the official CLI installer; the Agent SDK bundles its own CLI so headless resume works regardless |
| Session transcripts | `~/.claude/projects/<path-slug>/<session-uuid>.jsonl` | Confirmed; JSONL lines with types `user`, `assistant`, `system`, `attachment`, `queue-operation`, `custom-title`, `ai-title`, `last-prompt`, `pr-link`, `mode` |
| Global `~/.claude/settings.json` | absent | Hook installer creates it (with confirmation + backup) |
| Repo | github.com/shermam/claude-connect | Pages will serve `docs/` at `https://shermam.github.io/claude-connect/` |

---

## 3. Architecture overview

```
┌─────────────────────────────┐          ┌──────────────────────────────────┐
│  Phone / any browser        │          │  Mac                             │
│  (static app, GitHub Pages) │          │                                  │
│                             │          │  claude-connect bridge (Node)    │
│  UI ── protocol ── WebRTC ──┼──P2P─────┼── WebRTC ── protocol ── router   │
│            │        ▲       │ DataChan │      ▲                   │       │
│            │        │       │          │      │        ┌──────────┼─────┐ │
│         WebCrypto   │       │          │  WebCrypto    │          ▼     │ │
│            │        │       │          │      │   transcripts  tmux     │ │
│            ▼        │       │          │      │   (tail JSONL) (inject) │ │
│      MQTT over WSS ─┴───────┼──────────┼──────┴─┐      ▲          ▲     │ │
│      (signaling only,       │  public  │        │      │          │     │ │
│       E2E-encrypted)        │  broker  │   MQTT over WSS          │     │ │
└─────────────────────────────┘          │        │   Agent SDK  hooks    │ │
                                         │        │   (headless) (HTTP    │ │
                                         │        │      ▲       127.0.0.1)│ │
                                         │        └──────┴──────────┴─────┘ │
                                         │  Claude sessions:                │
                                         │   • desktop app  • terminal/tmux │
                                         │   • headless (bridge-owned)      │
                                         └──────────────────────────────────┘
```

Three pillars:

1. **Static web client** (`docs/`) — pure HTML/CSS/JS, no build step, served by
   GitHub Pages from `main:/docs`. PWA-installable.
2. **Bridge** (`src/`, run as `claude-connect start`) — Node process on the Mac.
   Owns all Claude integration and the Mac side of transport/crypto.
3. **Rendezvous** — a free public MQTT broker over WSS used *only* to exchange
   the E2E-encrypted WebRTC handshake. All application traffic flows over the
   direct WebRTC DataChannel (STUN for NAT traversal, free TURN relay as
   fallback). The broker never sees plaintext, session content, or meaningful
   topic names.

---

## 4. Claude integration (the bridge's right-hand side)

### 4.1 Watching — transcript tailing (works for every session type)

Every Claude Code session — desktop app, terminal, or headless — appends JSONL
to `~/.claude/projects/<slug>/<uuid>.jsonl`. The bridge:

- Indexes all project dirs and session files at startup; watches for new files
  (`fs.watch` on the projects tree, with polling fallback).
- Tails watched session files incrementally (byte offset + line splitting).
- Normalizes raw lines into **UI events** with monotonically increasing
  per-session sequence numbers:

| Raw | UI event |
|---|---|
| `user` with human text | `user` bubble |
| `user` with `tool_result` content | folded into the matching tool card |
| `assistant` text block | `assistant_text` |
| `assistant` `tool_use` block | `tool_use` card (name + truncated input) |
| `assistant` `thinking` block | `thinking` marker (no content) |
| `custom-title` / `ai-title` | session title update |
| `system`, `queue-operation`, `pr-link`, etc. | ignored or status hints |

- Event payloads are truncated at 8 KB with a truncation note; backfill on
  watch sends the **last 200 events**, older pages served on request.

Zero cooperation needed from the session. This is why the originally proposed
global CLAUDE.md is **skipped** (confirmed decision): no per-session
instructions, no token cost, no reliability problem.

### 4.2 Session status

Per session: `active` (producing output), `waiting` (blocked on a permission /
question), `idle`, plus a **route**: `desktop` / `terminal` / `web` /
`inactive`.

- Primary signals (when hooks are installed, §4.6): `Notification` hook →
  `waiting`; `Stop` hook → `idle`.
- Fallback heuristics: transcript mtime within 20 s → `active`; tmux pane alive
  → `terminal`; bridge-owned SDK session → `web`.

### 4.3 Reply routing (the decision matrix)

`send_message {sessionId, text}` routes:

| Session state | Route |
|---|---|
| Live in a tmux pane (terminal) | **tmux injection**: `tmux send-keys -l <text>` + `Enter`. Works mid-run (Claude Code queues it). |
| Bridge-owned headless session | Push into the Agent SDK streaming-input queue. |
| Desktop session, **active** | Rejected → client shows "watch-only while the desktop app is driving". |
| Desktop or terminal session, **idle / not running** | Client must choose (confirmed decision): **Take Over** — resume the same session id headlessly via the Agent SDK (desktop app may show a stale view afterwards) — or **Fork** — resume with `forkSession` into a new branch session id, original untouched. The client auto-switches its watch to the new id on fork. |
| `new_session {cwd, text}` | Start a fresh bridge-owned headless session in a chosen project directory. Fully interactive from the web. |

**Take-back rule:** while a bridge-owned headless instance runs a session, the
bridge watches the tailed transcript for lines stamped with any entrypoint
other than the SDK's own (`sdk-ts`). The first foreign line newer than the
headless start means another app (desktop, terminal) took the session back:
the bridge interrupts and stops its stale instance automatically, flips the
route to the new writer, logs it in the terminal, and notifies web clients —
preventing an outdated in-memory conversation from interleaving writes. The
next web send simply performs a fresh take-over from the current transcript.

Headless sessions use `@anthropic-ai/claude-agent-sdk` (which bundles its own
copy of the Claude Code CLI — no global install required). Auth comes from the
CLI's own login (separate from the desktop app's). `claude-connect start`
checks `auth status` at boot via the bundled CLI binary
(`@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude`) and offers the
interactive `auth login` flow right there; `claude-connect login`/`logout`
expose the same flow standalone. If credentials are still missing when a
headless send is attempted, the client gets an error pointing at
`claude-connect login`.

`interrupt {sessionId}`: tmux route sends `Escape`; headless route calls the
SDK's interrupt. Desktop-active sessions: not supported (notification only).

### 4.4 Permission prompt relay

- **Headless sessions** (first-class): the SDK's `canUseTool` callback pauses
  the tool call, the bridge sends `permission_request {toolName, inputPreview}`
  to watching devices, and the user's Allow / Deny answer resolves it. Timeout
  5 min → deny.
- **tmux sessions**: the `Notification` hook fires when Claude shows a
  permission dialog → bridge runs `tmux capture-pane -p` on the session's pane
  → extracts the dialog text + numbered options → sends
  `permission_request {raw: true, text, options[]}` → the chosen option's
  digit is injected as a keystroke.
- **Desktop sessions**: relay is notification-only ("Claude is waiting for
  approval in <project> — open the desktop app, or take the session over").

### 4.5 tmux wrapper (confirmed: alias, installed by setup)

`claude-connect setup` appends a marked block to `~/.zshrc` aliasing `claude`
to the wrapper `bin/cw`:

- Generates a session UUID and runs `claude --session-id <uuid>` inside a new
  tmux session (or in the current pane when already inside tmux), so the
  transcript-file ↔ tmux-pane mapping is **exact**. The mapping
  `{sessionId, paneId, cwd}` is written to `~/.claude-connect/tmux-map/`.
- Pass-through flags that conflict with `--session-id` (`--resume`,
  `--continue`, `-p`) skip the explicit id; the bridge then matches pane ↔
  transcript heuristically (pane cwd + newest active transcript).
- If tmux isn't installed, the wrapper degrades to plain `claude`.

Setup also detects missing tmux / claude CLI and **offers** (confirmed):
`brew install tmux` and the official CLI installer
(`curl -fsSL https://claude.ai/install.sh | bash`). Both optional; everything
except tmux injection works without them.

### 4.6 Hooks (optional, installed only with explicit confirmation)

`claude-connect hooks install` merges into `~/.claude/settings.json` (backup
written first):

```json
{
  "hooks": {
    "Notification": [{ "hooks": [{ "type": "command",
      "command": "curl -m 3 -s -X POST http://127.0.0.1:4757/hook/notification -H 'content-type: application/json' --data-binary @-" }] }],
    "Stop": [{ "hooks": [{ "type": "command",
      "command": "curl -m 3 -s -X POST http://127.0.0.1:4757/hook/stop -H 'content-type: application/json' --data-binary @-" }] }]
  }
}
```

The bridge listens on `127.0.0.1:4757` (configurable). Hooks make
waiting/finished detection instant and power notifications; without them the
bridge falls back to mtime heuristics (slower, best-effort). Hook posts carry
`session_id` so events map directly to sessions. If the bridge is down, `curl
-m 3` fails silently and Claude is unaffected.

---

## 5. Transport & security (the left-hand side)

### 5.1 Identity & keys

- **Install secret `S`**: 32 random bytes, generated at first `start`, stored
  in `~/.claude-connect/config.json` (mode 600). Shown only inside the pairing
  QR / pairing string. Rotatable with `claude-connect pair --rotate`
  (invalidates all devices).
- **Device key `K_d`**: 32 random bytes per approved device, generated by the
  bridge at approval time, delivered once over the pairing channel, stored in
  the browser's `localStorage` and in `~/.claude-connect/devices.json`.
- All symmetric crypto uses WebCrypto on both sides (Node 24 `globalThis.crypto`
  and the browser): HKDF-SHA256 for key derivation, AES-256-GCM for
  encryption, HMAC-SHA256 for topic derivation.

### 5.2 Envelope format (everything published to MQTT)

`{ iv, ct }` where `ct = AES-GCM(key, iv, JSON payload)`; every payload carries
`ts` (ms) and a random `nonce`. Receivers reject `|now − ts| > 120 s` and
replayed nonces (LRU cache). The broker sees ciphertext on random-looking
topics only.

### 5.3 Pairing flow (QR, at the desk — confirmed decisions)

1. Bridge prints a QR (terminal-rendered) encoding a **pairing link**:
   `<webAppUrl>#code=ccv1.<base64url of { s: S, b: brokerUrl }>`. The code
   rides the URL *fragment*, never a query param — fragments stay in the
   browser, while query strings would be sent to (and logged by) the Pages
   server. The bare `ccv1.…` code is also printed for copy/paste.
2. Phone scans the QR with the **native camera app** → the link opens the web
   app, which reads the code from the fragment, scrubs it from the URL and
   history (`history.replaceState`), and starts pairing automatically (with a
   re-pair confirmation if the device is already paired). Alternatively the
   **in-app scanner** (`getUserMedia` + `BarcodeDetector`; confirmed:
   Chrome-only APIs are fine, and a missing API produces an explicit message
   naming it) or the paste field accept the link or the bare code.
3. Phone derives `pairKey = HKDF(S, "pair")`, topic `HMAC(S, "topic:pair")`,
   publishes `pair_request { deviceId, name }`.
4. Bridge prompts in the terminal: `Approve device "Pixel 8 · Chrome"? [y/N]`
   (confirmed: per-device approval). On `y`, replies `pair_approved
   { deviceKey }`; the phone stores `{deviceId, K_d, brokerUrl}` and discards
   `S`.

### 5.4 Connect flow (from anywhere)

1. Phone connects to the broker over WSS, publishes `connect_request` on
   `d/<HMAC(K_d,"topic:p")>` encrypted with `HKDF(K_d,"enc")`.
2. Bridge (subscribed to every approved device's topic) verifies and answers;
   both sides create an `RTCPeerConnection`
   (ICE: Google STUN + Open Relay TURN fallback for hostile NATs, both
   overridable in config) and exchange offer/answer/ICE through the encrypted
   topics.
3. DataChannel `cc` opens → application protocol (§6). SDP integrity is
   protected by the encrypted signaling channel, and WebRTC's DTLS verifies the
   fingerprints from that SDP — a MITM on the broker learns and alters
   nothing.
4. Heartbeat every 15 s; reconnect with exponential backoff; page
   `visibilitychange` triggers a connection check.

### 5.5 Threat notes

- Broker outage → fallback broker list in config (EMQX public → Mosquitto →
  HiveMQ). Worst case: can't *establish* new connections; established P2P
  links are unaffected.
- Stolen device → `claude-connect devices revoke <id>` (or the prompt in the
  bridge terminal). Revocation removes the key; its topics go silent.
- Stolen QR screenshot → useless without a device approval on the Mac.
- The bridge's HTTP hook listener binds to 127.0.0.1 only.

## 6. Application protocol (over the DataChannel)

JSON messages; strings > 15 KB are chunked (`C|<id>|<i>|<n>|<part>`) and
reassembled. Requests carry `id` for correlation; events are unsolicited.

Client → bridge: `hello`, `sessions_list`, `session_watch {sessionId,
backfill}`, `session_unwatch`, `session_load_earlier {beforeSeq, count}`,
`send_message {sessionId, text, mode?: takeover|fork}`, `new_session {cwd,
text}`, `projects_list`, `permission_answer {requestId, decision}`,
`interrupt {sessionId}`, `ping`.

Bridge → client: `hello_ok {capabilities}`, `sessions_list_result`,
`session_events {sessionId, events[]}`, `session_status {sessionId, status,
route}`, `send_result {ok, route, newSessionId?}` (or `needs_choice` for the
idle-desktop case), `permission_request`, `permission_closed`,
`notify {kind: done|waiting|permission|error, sessionId, title, body}`,
`sessions_changed`, `error {code, message}`, `pong`.

## 7. Web client (docs/ — confirmed: GitHub Pages from main:/docs)

Pure HTML/CSS/JS ES modules, no build step. The only vendored library is
`mqtt.min.js` (MQTT-over-WebSocket needs a client implementation; vendoring
avoids CDN flakiness). Everything else is platform APIs: `RTCPeerConnection`,
WebCrypto, `getUserMedia`, `BarcodeDetector`, `Notification`, `localStorage`.
Feature detection shows a plain message naming any missing API (confirmed).

Views:

- **Pair** — scan (camera viewfinder) or paste; then "waiting for approval on
  your Mac…".
- **Sessions** — grouped by project; status chip (`active` / `waiting` /
  `idle`), route badge (`Desktop` / `Terminal` / `Web`), title, last-activity
  time; "New session" button (pick project dir + first message).
- **Chat** — event stream (user bubbles, assistant text, collapsible tool
  cards, thinking markers), permission banner with Allow/Deny (or captured
  dialog options), composer with Send / Stop, Take-Over-or-Fork dialog when
  required, load-earlier control, connection state in the header.
- **Settings** — device name, notifications toggle (requests permission),
  broker override, unpair (wipes localStorage), debug log.

PWA: `manifest.webmanifest` + minimal service worker (network-first for shell
files so updates land; installable on Android). Notifications fire via the
`Notification` API when a `notify` event arrives and the tab is hidden —
covers "app open in background"; a closed browser gets nothing (documented
limitation, no push backend by design).

## 8. Repository layout

```
claude-connect/
├── DESIGN.md
├── README.md               # setup + usage
├── package.json            # the bridge (ESM, Node ≥ 20)
├── bin/
│   ├── claude-connect      # CLI entry
│   └── cw                  # tmux wrapper (zsh-compatible sh)
├── src/                    # bridge modules
│   ├── index.js            # CLI dispatch: start | pair | setup | devices | hooks | service
│   ├── config.js  crypto.js  signaling.js  rtc.js  protocol.js
│   ├── sessions.js  transcript.js  tmux.js  headless.js
│   ├── hooks.js  notify.js  setup.js
└── docs/                   # web client → GitHub Pages
    ├── index.html  manifest.webmanifest  sw.js
    ├── css/app.css
    ├── js/ main.js store.js crypto.js signaling.js rtc.js protocol.js qr.js notify.js
    │      views/ pair.js sessions.js chat.js settings.js
    ├── vendor/mqtt.min.js
    └── icons/
```

Bridge dependencies (kept minimal): `mqtt`, `node-datachannel` (WebRTC; N-API
prebuilds for darwin-x64 — if install fails on Monterey, fall back to the
pure-JS `werift`), `qrcode-terminal`, `@anthropic-ai/claude-agent-sdk`.

State on the Mac: `~/.claude-connect/{config.json, devices.json, tmux-map/,
logs/}` (all mode 600/700).

## 9. CLI

| Command | Does |
|---|---|
| `claude-connect start` | Run the bridge in the foreground: broker signaling, WebRTC, transcript watching, hook listener, pairing-approval prompts. Prints the QR on first run. |
| `claude-connect pair [--rotate]` | Print the pairing QR + string (rotate = new secret, revokes all devices). |
| `claude-connect devices [revoke <id>]` | List / revoke approved devices. |
| `claude-connect hooks install\|remove` | Manage the `~/.claude/settings.json` hooks (with backup + confirmation). |
| `claude-connect login\|logout` | Headless auth via the bundled CLI (`auth login`/`auth logout`); `start` runs the same check/offer at boot. |
| `claude-connect setup` | Interactive: check/offer tmux + claude CLI installs, add the `claude` alias to `~/.zshrc`, offer hooks install, init config. |
| `claude-connect service install\|remove` | Optional launchd agent (auto-start at login). Pairing approvals still require a foreground `start`. |

## 10. Limitations (accepted)

- Desktop-app sessions are watch-only **while active**; interaction is via
  take-over/fork when idle, or web-started sessions.
- Transcript granularity is per content block, not per token (near-real-time,
  not typewriter).
- Notifications require the web app to be open (possibly backgrounded).
- Public broker + public TURN are third-party best-effort services (E2E
  encryption means they only ever carry ciphertext).
- Browser support is Chromium-first (confirmed); missing APIs produce explicit
  UI messages rather than fallbacks.

## 11. Verification plan

1. Transcript parser exercised against the real files in `~/.claude/projects`
   (read-only).
2. Full loopback E2E on the Mac: bridge running, web client served locally,
   pairing via paste, signaling through the real public broker, WebRTC
   established, real session list rendered, live watch of an active session.
3. Headless route: start a scratch web-owned session in a temp dir, confirm
   round trip + permission relay (requires Claude auth on the Mac).
4. tmux route: after `brew install tmux` + CLI install, wrapper-launched
   session, remote injection + capture-pane permission answer.
5. Pages deploy: push `docs/`, enable Pages (main → /docs), pair the Android
   phone with the in-app scanner over the real internet.

## 12. Implementation milestones

1. **Bridge core** — config, crypto, signaling, WebRTC, protocol skeleton.
2. **Read path** — session index, tailing, normalization; list/watch/backfill.
3. **Web client** — shell, pairing, connection, session list, chat rendering.
4. **Write path** — headless resume/fork/new, tmux injection, permissions,
   interrupt.
5. **Signals** — hook server + installer, notifications end-to-end.
6. **Polish** — setup command, wrapper, service, README, Pages deploy.
