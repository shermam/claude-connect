// Session index + status (DESIGN.md §4.1–4.2). Discovers session transcript
// files under ~/.claude/projects, tails them on demand, and tracks status.

import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PROJECTS_DIR } from "./config.js";
import { TranscriptTail } from "./transcript.js";

const ACTIVE_WINDOW_MS = 20_000;
const SCAN_MS = 3000;

// Decode "-Users-shermam-projects-trivia" -> "/Users/shermam/projects/trivia".
// The slug replaces path separators with "-", so we can't fully round-trip a
// path that contained a literal "-". We recover the cwd from transcript
// contents when possible; the slug is only a fallback label.
function slugToLabel(slug) {
  return slug.replace(/^-/, "/").replaceAll("-", "/");
}

export class SessionIndex extends EventEmitter {
  constructor() {
    super();
    this.sessions = new Map(); // sessionId -> meta
    this.tails = new Map(); // sessionId -> TranscriptTail (only when watched)
    this.scanTimer = null;
  }

  start() {
    this.scan();
    this.scanTimer = setInterval(() => this.scan(), SCAN_MS);
  }

  stop() {
    if (this.scanTimer) clearInterval(this.scanTimer);
    for (const t of this.tails.values()) t.stop();
  }

  scan() {
    let projectDirs;
    try {
      projectDirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
    } catch {
      return;
    }
    let changed = false;
    for (const dirent of projectDirs) {
      if (!dirent.isDirectory()) continue;
      const slug = dirent.name;
      const dir = path.join(PROJECTS_DIR, slug);
      let files;
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".jsonl")) continue;
        const sessionId = file.slice(0, -6);
        const filePath = path.join(dir, file);
        let stat;
        try {
          stat = fs.statSync(filePath);
        } catch {
          continue;
        }
        const existing = this.sessions.get(sessionId);
        if (!existing) {
          const head = this.readHead(filePath);
          const cwd = head.cwd || slugToLabel(slug);
          this.sessions.set(sessionId, {
            id: sessionId,
            slug,
            projectLabel: cwd,
            cwd,
            entrypoint: head.entrypoint,
            filePath,
            title: this.readTitle(filePath),
            mtime: stat.mtimeMs,
            size: stat.size,
            waiting: false,
            route: "inactive",
          });
          changed = true;
        } else if (stat.mtimeMs !== existing.mtime) {
          existing.mtime = stat.mtimeMs;
          existing.size = stat.size;
          if (!existing.title) existing.title = this.readTitle(filePath);
          changed = true;
          this.emit("session_status", this.publicMeta(sessionId));
        }
      }
    }
    if (changed) this.emit("sessions_changed");
  }

  // Read cwd + entrypoint from the file head (cheap, first ~8KB).
  readHead(filePath) {
    const out = { cwd: null, entrypoint: null };
    try {
      const fd = fs.openSync(filePath, "r");
      const buf = Buffer.alloc(8192);
      const n = fs.readSync(fd, buf, 0, 8192, 0);
      fs.closeSync(fd);
      const text = buf.toString("utf8", 0, n);
      out.cwd = text.match(/"cwd":"((?:[^"\\]|\\.)*)"/)?.[1] ?? null;
      if (out.cwd) {
        try {
          out.cwd = JSON.parse(`"${out.cwd}"`);
        } catch {}
      }
      out.entrypoint = text.match(/"entrypoint":"([^"]+)"/)?.[1] ?? null;
    } catch {}
    return out;
  }

  // Grab the most recent title line from the head + tail of the file without
  // parsing the whole transcript.
  readTitle(filePath) {
    try {
      const stat = fs.statSync(filePath);
      const fd = fs.openSync(filePath, "r");
      const headLen = Math.min(stat.size, 8192);
      const head = Buffer.alloc(headLen);
      fs.readSync(fd, head, 0, headLen, 0);
      let text = head.toString("utf8");
      if (stat.size > headLen) {
        const tailLen = Math.min(stat.size - headLen, 16384);
        const tail = Buffer.alloc(tailLen);
        fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);
        text += "\n" + tail.toString("utf8");
      }
      fs.closeSync(fd);
      const matches = [...text.matchAll(/"(?:customTitle|aiTitle)":"((?:[^"\\]|\\.)*)"/g)];
      if (!matches.length) return null;
      try {
        return JSON.parse(`"${matches[matches.length - 1][1]}"`);
      } catch {
        return null;
      }
    } catch {
      return null;
    }
  }

  statusOf(meta) {
    if (meta.waiting) return "waiting";
    if (Date.now() - meta.mtime < ACTIVE_WINDOW_MS) return "active";
    return "idle";
  }

  publicMeta(sessionId) {
    const m = this.sessions.get(sessionId);
    if (!m) return null;
    return {
      id: m.id,
      title: m.title || (this.tails.get(sessionId)?.title ?? null),
      cwd: m.cwd,
      projectLabel: m.projectLabel,
      status: this.statusOf(m),
      route: m.route,
      lastActivity: m.mtime,
    };
  }

  list() {
    return [...this.sessions.keys()]
      .map((id) => this.publicMeta(id))
      .sort((a, b) => b.lastActivity - a.lastActivity);
  }

  projects() {
    const seen = new Map();
    for (const m of this.sessions.values()) {
      if (!seen.has(m.cwd)) seen.set(m.cwd, { cwd: m.cwd, label: m.projectLabel, sessions: 0 });
      seen.get(m.cwd).sessions++;
    }
    return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label));
  }

  watch(sessionId) {
    const meta = this.sessions.get(sessionId);
    if (!meta) return null;
    let tail = this.tails.get(sessionId);
    if (!tail) {
      tail = new TranscriptTail(sessionId, meta.filePath);
      tail.on("title", (title) => {
        meta.title = title;
        this.emit("session_status", this.publicMeta(sessionId));
      });
      tail.on("events", (events) => this.emit("session_events", sessionId, events));
      tail.on("writer", (writer) => this.emit("session_writer", sessionId, writer));
      tail.start();
      this.tails.set(sessionId, tail);
    }
    return tail;
  }

  unwatch(sessionId) {
    const tail = this.tails.get(sessionId);
    if (tail) {
      tail.stop();
      this.tails.delete(sessionId);
    }
  }

  setWaiting(sessionId, waiting) {
    const m = this.sessions.get(sessionId);
    if (!m) return;
    m.waiting = waiting;
    this.emit("session_status", this.publicMeta(sessionId));
  }

  setRoute(sessionId, route) {
    const m = this.sessions.get(sessionId);
    if (!m) return;
    m.route = route;
    this.emit("session_status", this.publicMeta(sessionId));
  }

  get(sessionId) {
    return this.sessions.get(sessionId);
  }
}
