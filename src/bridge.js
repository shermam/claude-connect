// Bridge orchestration (DESIGN.md §3–§6): ties signaling, WebRTC links,
// the session index, tmux, headless sessions, and hooks into the protocol
// the web client speaks.

import readline from "node:readline";
import { EventEmitter } from "node:events";
import { Signaling } from "./signaling.js";
import { PeerLink } from "./rtc.js";
import { SessionIndex } from "./sessions.js";
import { HeadlessSession, HeadlessRegistry, HEADLESS_ENTRYPOINT } from "./headless.js";
import * as tmux from "./tmux.js";
import { createHookServer, hooksInstalled } from "./hooks.js";

const ACTIVE_WINDOW_MS = 20_000;

let tmuxPermId = 1;

export class Bridge extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.sessions = new SessionIndex();
    this.headless = new HeadlessRegistry();
    this.signaling = new Signaling(cfg);
    this.links = new Map(); // deviceId -> {link, watched:Set, name}
    this.tmuxAvailable = false;
    this.livePanes = new Map(); // sessionId -> paneId (refreshed periodically)
    this.tmuxPermissions = new Map(); // requestId -> {paneId, sessionId, options}
  }

  log(msg) {
    this.emit("log", msg);
  }

  async start() {
    this.tmuxAvailable = await tmux.hasTmux();
    this.sessions.start();
    this.sessions.on("session_events", (sessionId, events) => {
      this.broadcastToWatchers(sessionId, { t: "session_events", sessionId, events });
      // Activity clears a stale "waiting" flag.
      const meta = this.sessions.get(sessionId);
      if (meta?.waiting) this.sessions.setWaiting(sessionId, false);
    });
    this.sessions.on("session_status", (meta) => {
      if (meta) this.broadcastToWatchers(meta.id, { t: "session_status", session: this.withRoute(meta) });
    });
    this.sessions.on("sessions_changed", () => this.broadcast({ t: "sessions_changed" }));
    this.sessions.on("session_writer", (sessionId, writer) => this.onSessionWriter(sessionId, writer));

    this.headless.on("permission_request", (_session, req) => {
      this.broadcastToWatchers(req.sessionId, { t: "permission_request", ...req }, true);
      if (req.sessionId) this.sessions.setWaiting(req.sessionId, true);
      this.notify("permission", req.sessionId, "Claude asks permission", req.toolName || "");
    });
    this.headless.on("permission_closed", (_session, requestId, reason) => {
      this.broadcast({ t: "permission_closed", requestId, reason });
    });
    this.headless.on("result", (session, result) => {
      const sessionId = session.actualSessionId;
      if (sessionId) this.sessions.setWaiting(sessionId, false);
      if (session.suppressNotify) return;
      this.notify(
        result.ok ? "done" : "error",
        sessionId,
        result.ok ? "Claude finished" : "Claude session error",
        result.ok ? "" : String(result.error || ""),
      );
    });
    this.headless.on("error", (session, err) => {
      if (session.suppressNotify) return;
      this.notify("error", session.actualSessionId, "Headless session failed", String(err?.message || err));
    });

    if (this.tmuxAvailable) {
      this.paneTimer = setInterval(() => this.refreshPanes(), 5000);
      await this.refreshPanes();
    }

    this.hookServer = createHookServer(this.cfg.hookPort, (event) => this.onHook(event));
    this.hooksActive = hooksInstalled(this.cfg.hookPort);

    this.signaling.on("status", (s) => this.log(`[signaling] ${s}`));
    this.signaling.on("pair_request", (info, respond) => this.emit("pair_request", info, respond));
    this.signaling.on("device_message", (device, payload, reply) =>
      this.onDeviceMessage(device, payload, reply),
    );
    await this.signaling.start();
  }

  async refreshPanes() {
    try {
      const live = await tmux.listLiveSessionPanes();
      this.livePanes = new Map(live.map((e) => [e.sessionId, e.paneId]));
    } catch {
      this.livePanes = new Map();
    }
  }

  // ---- device connections -------------------------------------------------

  async onDeviceMessage(device, payload, reply) {
    const entry = this.links.get(device.id);
    switch (payload.type) {
      case "connect_request": {
        this.log(`[rtc] connect request from ${device.name} (${device.id.slice(0, 8)})`);
        if (entry) entry.link.close();
        const link = new PeerLink(this.cfg, device, reply);
        const state = { link, watched: new Set(), name: device.name };
        this.links.set(device.id, state);
        link.on("open", () => this.log(`[rtc] channel open: ${device.name}`));
        link.on("message", (msg) => {
          this.handleClientMessage(state, msg).catch((err) => {
            link.send({ t: "error", id: msg.id, code: "internal", message: String(err?.message || err) });
          });
        });
        link.on("close", () => {
          if (this.links.get(device.id) === state) this.links.delete(device.id);
          this.log(`[rtc] closed: ${device.name}`);
        });
        await reply({ type: "connect_ok" });
        break;
      }
      case "offer":
        if (entry) await entry.link.onOffer(payload.sdp);
        break;
      case "ice":
        if (entry) await entry.link.onIce(payload.candidate, payload.sdpMid);
        break;
    }
  }

  broadcast(msg) {
    for (const { link } of this.links.values()) link.send(msg);
  }

  // toAll=true sends to every connected device (used for permission prompts,
  // which matter even if the session isn't being watched right now).
  broadcastToWatchers(sessionId, msg, toAll = false) {
    for (const { link, watched } of this.links.values()) {
      if (toAll || watched.has(sessionId)) link.send(msg);
    }
  }

  notify(kind, sessionId, title, body) {
    const meta = sessionId ? this.sessions.publicMeta(sessionId) : null;
    this.broadcast({
      t: "notify",
      kind,
      sessionId,
      title,
      body: body || "",
      project: meta?.projectLabel || null,
    });
  }

  // A transcript line from a different writer, newer than our headless
  // instance, means the user took the session back (desktop app, terminal).
  // Stop the stale instance before its outdated in-memory conversation can
  // interleave writes (DESIGN.md §4.3 take-back rule).
  onSessionWriter(sessionId, writer) {
    if (!writer.entrypoint || writer.entrypoint === HEADLESS_ENTRYPOINT) return;
    if (!Number.isFinite(writer.ts)) return;
    const session = this.headless.get(sessionId);
    if (!session || !session.running) return;
    if (writer.ts <= session.startedAt) return; // historical line (backfill)
    this.log(
      `[headless] ${sessionId.slice(0, 8)} taken back by ${writer.entrypoint} — stopping stale headless instance`,
    );
    session.suppressNotify = true;
    // Best-effort interrupt so a mid-run turn aborts instead of running to
    // completion after stdin closes; stop() regardless after a short grace.
    const stop = () => session.stop();
    Promise.race([session.interrupt(), new Promise((r) => setTimeout(r, 3000))]).then(stop, stop);
    const route = writer.entrypoint === "claude-desktop" ? "desktop" : "terminal";
    this.sessions.setRoute(sessionId, route);
    this.notify(
      "takeback",
      sessionId,
      "Session taken back on the Mac",
      "The web-owned run was stopped; watching continues.",
    );
  }

  // ---- routing ------------------------------------------------------------

  routeOf(sessionId) {
    if (this.headless.get(sessionId)) return "web";
    if (this.livePanes.has(sessionId)) return "terminal";
    const entrypoint = this.sessions.get(sessionId)?.entrypoint;
    if (entrypoint === "claude-desktop") return "desktop";
    if (entrypoint === "cli" || entrypoint === "terminal") return "terminal";
    return "inactive";
  }

  withRoute(meta) {
    return { ...meta, route: this.routeOf(meta.id) };
  }

  sessionList() {
    return this.sessions.list().map((meta) => this.withRoute(meta));
  }

  // ---- client protocol ----------------------------------------------------

  async handleClientMessage(state, msg) {
    const { link } = state;
    const reply = (data) => link.send({ id: msg.id, ...data });

    switch (msg.t) {
      case "ping":
        reply({ t: "pong" });
        break;

      case "hello":
        reply({
          t: "hello_ok",
          bridge: "claude-connect",
          capabilities: {
            tmux: this.tmuxAvailable,
            hooks: this.hooksActive,
            headless: true,
          },
        });
        break;

      case "sessions_list":
        reply({ t: "sessions_list_result", sessions: this.sessionList() });
        break;

      case "projects_list":
        reply({ t: "projects_list_result", projects: this.sessions.projects() });
        break;

      case "session_watch": {
        const tail = this.sessions.watch(msg.sessionId);
        if (!tail) {
          reply({ t: "error", code: "not_found", message: "unknown session" });
          return;
        }
        state.watched.add(msg.sessionId);
        const events = tail.backfill(msg.backfill || 200);
        reply({
          t: "session_events",
          sessionId: msg.sessionId,
          events,
          backfill: true,
          session: { ...this.sessions.publicMeta(msg.sessionId), route: this.routeOf(msg.sessionId) },
        });
        break;
      }

      case "session_unwatch":
        state.watched.delete(msg.sessionId);
        break;

      case "session_load_earlier": {
        const tail = this.sessions.watch(msg.sessionId);
        if (!tail) {
          reply({ t: "error", code: "not_found", message: "unknown session" });
          return;
        }
        reply({
          t: "session_events",
          sessionId: msg.sessionId,
          events: tail.earlier(msg.beforeSeq, msg.count || 100),
          earlier: true,
        });
        break;
      }

      case "send_message":
        await this.routeSend(state, msg, reply);
        break;

      case "new_session": {
        if (!msg.cwd || !msg.text) {
          reply({ t: "send_result", ok: false, code: "bad_request", message: "cwd and text required" });
          return;
        }
        await this.startHeadless(state, { cwd: msg.cwd }, msg.text, reply);
        break;
      }

      case "permission_answer": {
        const handled =
          this.headless.answerPermission(msg.requestId, msg.decision) ||
          (await this.answerTmuxPermission(msg.requestId, msg.decision, msg.optionDigit));
        reply({ t: "permission_answer_result", ok: handled });
        if (handled) this.broadcast({ t: "permission_closed", requestId: msg.requestId, reason: "answered" });
        break;
      }

      case "interrupt": {
        const headless = this.headless.get(msg.sessionId);
        if (headless) {
          await headless.interrupt();
          reply({ t: "interrupt_result", ok: true });
          return;
        }
        const paneId = this.livePanes.get(msg.sessionId);
        if (paneId) {
          await tmux.interrupt(paneId);
          reply({ t: "interrupt_result", ok: true });
          return;
        }
        reply({ t: "interrupt_result", ok: false, message: "session has no interruptible route" });
        break;
      }

      default:
        reply({ t: "error", code: "unknown_type", message: `unknown message type ${msg.t}` });
    }
  }

  async routeSend(state, msg, reply) {
    const { sessionId, text, mode } = msg;
    if (!text || !sessionId) {
      reply({ t: "send_result", ok: false, code: "bad_request", message: "sessionId and text required" });
      return;
    }

    // 1. Already bridge-owned?
    const headless = this.headless.get(sessionId);
    if (headless) {
      headless.send(text);
      reply({ t: "send_result", ok: true, route: "web" });
      return;
    }

    // 2. Live in tmux?
    const paneId = this.livePanes.get(sessionId) || (await tmux.paneForSession(sessionId).catch(() => null));
    if (paneId) {
      await tmux.sendText(paneId, text);
      reply({ t: "send_result", ok: true, route: "terminal" });
      return;
    }

    const meta = this.sessions.get(sessionId);
    if (!meta) {
      reply({ t: "send_result", ok: false, code: "not_found", message: "unknown session" });
      return;
    }

    // 3. Active elsewhere (desktop app or unmanaged terminal): watch-only.
    const active = Date.now() - meta.mtime < ACTIVE_WINDOW_MS;
    if (active) {
      reply({
        t: "send_result",
        ok: false,
        code: "active_watch_only",
        message: "Session is actively producing output elsewhere; watch-only until it goes idle.",
      });
      return;
    }

    // 4. Idle: requires an explicit takeover/fork choice (DESIGN.md §4.3).
    if (mode !== "takeover" && mode !== "fork") {
      reply({ t: "send_result", ok: false, code: "needs_choice" });
      return;
    }
    await this.startHeadless(
      state,
      { cwd: meta.cwd, resume: sessionId, fork: mode === "fork" },
      text,
      reply,
    );
  }

  async startHeadless(state, opts, text, reply) {
    const session = this.headless.track(new HeadlessSession(opts));
    const timeout = setTimeout(() => {
      reply({
        t: "send_result",
        ok: false,
        code: "startup_timeout",
        message: "Headless session did not initialize within 90s. Is Claude logged in on the Mac?",
      });
    }, 90_000);

    let replied = false;
    let successTimer = null;
    const done = (result) => {
      if (replied) return;
      replied = true;
      clearTimeout(timeout);
      clearTimeout(successTimer);
      reply(result);
    };
    session.once("session_id", (id) => {
      // Auto-watch the (possibly new) session for the requesting client.
      this.sessions.scan();
      this.sessions.watch(id);
      state.watched.add(id);
      this.sessions.setRoute(id, "web");
      // Delay the success reply briefly so an immediate auth error (which
      // arrives ~1-2s after init) is reported instead of a false success.
      successTimer = setTimeout(
        () => done({ t: "send_result", ok: true, route: "web", newSessionId: id }),
        2500,
      );
    });
    session.once("error", (err) => {
      done({ t: "send_result", ok: false, code: "headless_error", message: String(err?.message || err) });
    });
    session.start(text);
  }

  // ---- hooks --------------------------------------------------------------

  async onHook(event) {
    this.hooksActive = true;
    const { sessionId } = event;
    if (event.kind === "stop") {
      if (sessionId) this.sessions.setWaiting(sessionId, false);
      this.notify("done", sessionId, "Claude finished", "");
      return;
    }
    if (event.kind === "notification") {
      if (sessionId) this.sessions.setWaiting(sessionId, true);
      const message = event.message || "Claude needs your attention";
      // Permission dialog in a tmux pane? Capture it so it can be answered.
      const paneId = sessionId ? this.livePanes.get(sessionId) : null;
      if (paneId) {
        try {
          const dialog = tmux.parseDialog(await tmux.capture(paneId));
          if (dialog) {
            const requestId = `tperm-${tmuxPermId++}`;
            this.tmuxPermissions.set(requestId, { paneId, sessionId, options: dialog.options });
            this.broadcastToWatchers(
              sessionId,
              {
                t: "permission_request",
                requestId,
                sessionId,
                raw: true,
                text: dialog.text || message,
                options: dialog.options,
              },
              true,
            );
            this.notify("permission", sessionId, "Claude asks permission", dialog.text || message);
            return;
          }
        } catch {}
      }
      this.notify("waiting", sessionId, "Claude is waiting", message);
    }
  }

  async answerTmuxPermission(requestId, decision, optionDigit) {
    const pending = this.tmuxPermissions.get(requestId);
    if (!pending) return false;
    this.tmuxPermissions.delete(requestId);
    let digit = optionDigit;
    if (!digit) {
      // Map allow/deny onto first/last option as a fallback.
      const options = pending.options;
      digit = decision === "allow" ? options[0]?.digit : options[options.length - 1]?.digit;
    }
    if (digit) await tmux.sendKey(pending.paneId, String(digit));
    if (pending.sessionId) this.sessions.setWaiting(pending.sessionId, false);
    return true;
  }

  // ---- pairing approval in the terminal ----------------------------------

  attachTerminalApprovals() {
    this.on("pair_request", (info, respond) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question(`\n📱 Approve device "${info.name}" (${info.deviceId.slice(0, 8)}…)? [y/N] `, (answer) => {
        rl.close();
        const approved = /^y(es)?$/i.test(answer.trim());
        respond(approved).then((device) => {
          console.log(approved ? `✅ Device approved: ${device?.name}` : "❌ Device denied");
        });
      });
    });
  }

  async stop() {
    this.sessions.stop();
    if (this.paneTimer) clearInterval(this.paneTimer);
    this.hookServer?.close();
    for (const { link } of this.links.values()) link.close();
    try {
      this.signaling.client?.end(true);
    } catch {}
  }
}
