// Bridge-owned Claude sessions via the Agent SDK (DESIGN.md §4.3–4.4):
// take-over (resume), fork, and brand-new sessions. Output display rides the
// normal transcript tail — this module only owns lifecycle, input, and
// permission relay.

import { EventEmitter } from "node:events";
import { query } from "@anthropic-ai/claude-agent-sdk";

const PERMISSION_TIMEOUT_MS = 5 * 60 * 1000;

// The entrypoint the SDK-spawned CLI stamps on its transcript lines. Lines
// from any other entrypoint mean another app is writing to the session.
export const HEADLESS_ENTRYPOINT = "sdk-ts";

const NOT_LOGGED_IN_HINT =
  "Claude is not logged in for headless use (the desktop app's login is separate). " +
  "On the Mac, run `claude-connect login` — or restart `claude-connect start`, " +
  "which offers to log in. Watching sessions still works; sending needs this " +
  "one-time login.";

let nextRequestId = 1;

export class HeadlessSession extends EventEmitter {
  // opts: { cwd, resume?: sessionId, fork?: boolean }
  constructor(opts) {
    super();
    this.opts = opts;
    this.startedAt = Date.now();
    this.suppressNotify = false; // set when auto-stopped by a take-back
    this.actualSessionId = opts.fork ? null : opts.resume || null;
    this.inputQueue = [];
    this.wakeInput = null;
    this.running = false;
    this.pendingPermissions = new Map(); // requestId -> {resolve, timer}
    this.query = null;
    this.authError = false;
  }

  async *inputStream() {
    while (this.running) {
      while (this.inputQueue.length) {
        const text = this.inputQueue.shift();
        yield {
          type: "user",
          message: { role: "user", content: [{ type: "text", text }] },
          parent_tool_use_id: null,
        };
      }
      await new Promise((resolve) => (this.wakeInput = resolve));
    }
  }

  start(firstMessage) {
    this.running = true;
    this.inputQueue.push(firstMessage);

    const options = {
      cwd: this.opts.cwd,
      permissionMode: "default",
      canUseTool: (toolName, input) => this.relayPermission(toolName, input),
    };
    if (this.opts.resume) {
      options.resume = this.opts.resume;
      if (this.opts.fork) options.forkSession = true;
    }

    this.query = query({ prompt: this.inputStream(), options });
    this.pump().catch((err) => {
      this.emit("error", err);
      this.stop();
    });
    return this;
  }

  async pump() {
    for await (const msg of this.query) {
      if (msg.type === "system" && msg.subtype === "init" && msg.session_id) {
        // Always emit, even when the id was preset by a take-over: the
        // send_message ack in bridge.startHeadless waits on this event.
        this.actualSessionId = msg.session_id;
        this.emit("session_id", msg.session_id);
      } else if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
        // The bundled CLI reports subtype "success" even when its only output
        // is the not-logged-in notice. Detect that so we can surface a real
        // error instead of a silent no-op (DESIGN.md §4.3).
        for (const block of msg.message.content) {
          if (block.type === "text" && /please run\s+\/login|not logged in/i.test(block.text || "")) {
            this.authError = true;
          }
        }
      } else if (msg.type === "result") {
        if (this.authError) {
          this.emit("error", new Error(NOT_LOGGED_IN_HINT));
          this.stop();
          return;
        }
        this.emit("result", {
          ok: msg.subtype === "success",
          subtype: msg.subtype,
          error: msg.subtype === "success" ? null : (msg.result ?? msg.subtype),
        });
      }
    }
    this.stop();
  }

  send(text) {
    if (!this.running) throw new Error("session is not running");
    this.inputQueue.push(text);
    if (this.wakeInput) {
      this.wakeInput();
      this.wakeInput = null;
    }
  }

  relayPermission(toolName, input) {
    const requestId = `perm-${nextRequestId++}`;
    let preview = "";
    try {
      preview = JSON.stringify(input).slice(0, 2000);
    } catch {}
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPermissions.delete(requestId);
        this.emit("permission_closed", requestId, "timeout");
        resolve({ behavior: "deny", message: "No remote answer within 5 minutes." });
      }, PERMISSION_TIMEOUT_MS);
      this.pendingPermissions.set(requestId, { resolve, timer });
      this.emit("permission_request", {
        requestId,
        sessionId: this.actualSessionId,
        toolName,
        inputPreview: preview,
      });
    });
  }

  answerPermission(requestId, decision) {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return false;
    this.pendingPermissions.delete(requestId);
    clearTimeout(pending.timer);
    if (decision === "allow") pending.resolve({ behavior: "allow" });
    else pending.resolve({ behavior: "deny", message: "Denied from claude-connect." });
    return true;
  }

  async interrupt() {
    try {
      await this.query?.interrupt();
    } catch {}
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    for (const [id, pending] of this.pendingPermissions) {
      clearTimeout(pending.timer);
      pending.resolve({ behavior: "deny", message: "Session ended." });
      this.emit("permission_closed", id, "session_ended");
    }
    this.pendingPermissions.clear();
    if (this.wakeInput) {
      this.wakeInput();
      this.wakeInput = null;
    }
    this.emit("stopped");
  }
}

// Registry of live headless sessions keyed by their *actual* session id.
export class HeadlessRegistry extends EventEmitter {
  constructor() {
    super();
    this.byId = new Map();
  }

  track(session) {
    const register = (id) => {
      if (id) this.byId.set(id, session);
    };
    register(session.actualSessionId);
    session.on("session_id", register);
    session.on("stopped", () => {
      for (const [id, s] of this.byId) if (s === session) this.byId.delete(id);
    });
    for (const evt of ["permission_request", "permission_closed", "result", "error"]) {
      session.on(evt, (...args) => this.emit(evt, session, ...args));
    }
    return session;
  }

  get(sessionId) {
    return this.byId.get(sessionId) || null;
  }

  answerPermission(requestId, decision) {
    for (const session of new Set(this.byId.values())) {
      if (session.answerPermission(requestId, decision)) return true;
    }
    return false;
  }
}
