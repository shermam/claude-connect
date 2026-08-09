# claude-connect

Watch and drive your local Claude Code sessions from your phone — through a
static web page on GitHub Pages, with **no cloud backend of your own**.

When you step away from your Mac mid-session, open the web app on your phone to
see Claude's live output, answer permission prompts, send follow-ups, or kick
off a new session. Traffic is peer-to-peer over WebRTC and end-to-end
encrypted; a public MQTT broker is used only to exchange the (encrypted)
connection handshake.

> **Design details:** see [DESIGN.md](DESIGN.md) for the full architecture,
> threat model, and protocol.

## How it works

```
 phone (GitHub Pages)  ⇄  encrypted WebRTC DataChannel  ⇄  bridge (your Mac)
        │                                                        │
   QR / paste pairing                                     ~/.claude/projects
   E2E encrypted                                          tmux · Agent SDK · hooks
        └──────── public MQTT broker (handshake only) ─────────┘
```

- **Watching** works for **every** session — desktop app, terminal, or
  web-started — by tailing the transcript files Claude Code already writes to
  `~/.claude/projects`. No configuration inside your sessions, no token cost.
- **Replying** routes automatically: into a live `tmux` terminal session
  (keystroke injection), into a web-started session (Agent SDK), or — for an
  idle desktop/terminal session — by *taking it over* or *forking* it headless.
- **Permission prompts** ("Claude wants to run…") can be answered from the
  phone. **Notifications** fire when Claude finishes or gets blocked (while the
  app is open, including backgrounded).

## Requirements

- macOS with [Claude Code](https://claude.com/claude-code) (desktop app and/or
  the terminal CLI)
- Node.js ≥ 20
- A Chromium-based browser on the phone (Chrome on Android recommended). The
  app uses `getUserMedia` + `BarcodeDetector` for QR scanning and shows an
  explicit message if an API is missing.
- Optional, for live terminal control: `tmux` and the `claude` terminal CLI
  (the setup command offers to install both).

## Quick start

```bash
git clone https://github.com/shermam/claude-connect
cd claude-connect
npm install
node bin/claude-connect setup     # optional: alias, tmux, hooks (all prompted)
node bin/claude-connect start     # keep this running; prints the pairing QR
```

Then on your phone:

1. Scan the QR in your terminal with the **camera app** — it's a link that
   opens the web app and starts pairing automatically. (Alternatively: open
   the web app yourself and use the in-app scanner, or paste the code.)
2. Approve the device back in the terminal when prompted.

The pairing code travels in the link's `#fragment`, which never leaves your
browser — it is not sent to GitHub's servers.

That's it — you'll see your sessions and can open any one to watch it live.

### Installing as a command

```bash
npm link            # makes `claude-connect` available globally
claude-connect start
```

## Hosting the web app on GitHub Pages

The web client is the static `docs/` folder. In your fork's repo settings →
**Pages**, set **Source: Deploy from a branch**, **Branch: `main` / `docs`**.
It will be served at `https://<you>.github.io/claude-connect/`. No build step.

To try it locally instead:

```bash
npm run serve-web   # http://localhost:8420
```

## Commands

| Command | Purpose |
|---|---|
| `claude-connect start` | Run the bridge (foreground). Prints the pairing QR, handles device approvals. |
| `claude-connect pair [--rotate]` | Show the pairing QR/code again (`--rotate` makes a new secret and revokes all devices). |
| `claude-connect devices [revoke <id>]` | List or revoke paired devices. |
| `claude-connect hooks install\|remove` | Add/remove the Claude Code hooks that give instant "finished/waiting" signals. |
| `claude-connect login\|logout` | Log the bundled CLI in/out for headless use (remote sending). `start` offers this automatically. |
| `claude-connect setup` | Interactive: offer tmux + CLI installs, add the `claude` alias, install hooks. |
| `claude-connect service install\|remove` | Optional launchd agent to auto-start the bridge at login. |

## Live terminal control (optional)

To send input into an **interactive terminal** session (including answering its
permission dialogs), that session must run inside `tmux`. `claude-connect setup`
can add a shell alias so every interactive `claude` you type does this
transparently. Without it, terminal sessions are watch-only, but you can still
take them over or fork them from the web app when they're idle.

## Sending into desktop-app sessions

The Claude **desktop app** has no input API, so while a desktop session is
actively producing output it's watch-only. Once it's idle, replying from the
web app offers **Take over** (continue the same session headless — the desktop
view may go stale) or **Fork** (branch into a new session, original untouched).

> **Headless replies need a one-time login.** The desktop app's login is
> separate from the CLI the bridge uses. `claude-connect start` checks this at
> boot and offers to log you in on the spot; `claude-connect login` does the
> same any time. Watching is unaffected either way.

## Security

- Pairing derives per-device keys; every payload is AES-256-GCM encrypted with
  replay protection. The broker only ever sees ciphertext on random topics.
- New devices require a one-time approval **in the Mac terminal** — a stolen QR
  screenshot alone is not enough.
- Anyone with an approved device can drive Claude on your Mac. Revoke lost
  devices with `claude-connect devices revoke <id>`, or rotate everything with
  `claude-connect pair --rotate`.
- The hook listener binds to `127.0.0.1` only.

## Limitations

- Desktop-app sessions are watch-only while active (take-over/fork when idle).
- Streaming is per transcript block (near-real-time), not per token.
- Notifications require the web app to be open (no push backend by design).
- The public broker and TURN relay are third-party best-effort services; E2E
  encryption means they only ever carry ciphertext.
- Chromium-first: missing browser APIs produce explicit messages, not fallbacks.
