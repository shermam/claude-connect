// Transcript tailing + normalization (DESIGN.md §4.1). Turns Claude Code
// JSONL lines into compact UI events with per-session sequence numbers.

import fs from "node:fs";
import { EventEmitter } from "node:events";

const MAX_PAYLOAD = 8192;
const POLL_MS = 700;

function truncate(str) {
  if (typeof str !== "string") str = String(str ?? "");
  if (str.length <= MAX_PAYLOAD) return { text: str, truncated: false };
  return { text: str.slice(0, MAX_PAYLOAD), truncated: true };
}

function previewInput(input) {
  try {
    const s = JSON.stringify(input);
    return truncate(s).text;
  } catch {
    return "";
  }
}

// Convert one parsed JSONL object into zero or more UI events (without seq).
function lineToEvents(obj) {
  const out = [];
  const ts = obj.timestamp ? Date.parse(obj.timestamp) : Date.now();

  if (obj.type === "custom-title" && obj.customTitle) {
    out.push({ kind: "title", title: obj.customTitle, source: "custom", ts });
    return out;
  }
  if (obj.type === "ai-title" && obj.aiTitle) {
    out.push({ kind: "title", title: obj.aiTitle, source: "ai", ts });
    return out;
  }

  if (obj.type === "user" && obj.message) {
    const content = obj.message.content;
    if (typeof content === "string") {
      // A human turn (or an injected prompt). Skip pure meta/command noise.
      const t = truncate(content);
      out.push({ kind: "user", text: t.text, truncated: t.truncated, ts });
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === "tool_result") {
          let text = "";
          if (typeof block.content === "string") text = block.content;
          else if (Array.isArray(block.content)) {
            text = block.content
              .map((c) => (c.type === "text" ? c.text : `[${c.type}]`))
              .join("\n");
          }
          const t = truncate(text);
          out.push({
            kind: "tool_result",
            toolUseId: block.tool_use_id,
            text: t.text,
            truncated: t.truncated,
            isError: block.is_error === true,
            ts,
          });
        } else if (block.type === "text" && block.text) {
          const t = truncate(block.text);
          out.push({ kind: "user", text: t.text, truncated: t.truncated, ts });
        }
      }
    }
    return out;
  }

  if (obj.type === "assistant" && obj.message && Array.isArray(obj.message.content)) {
    for (const block of obj.message.content) {
      if (block.type === "text" && block.text) {
        const t = truncate(block.text);
        out.push({ kind: "assistant_text", text: t.text, truncated: t.truncated, ts });
      } else if (block.type === "tool_use") {
        out.push({
          kind: "tool_use",
          toolUseId: block.id,
          name: block.name,
          input: previewInput(block.input),
          ts,
        });
      } else if (block.type === "thinking") {
        out.push({ kind: "thinking", ts });
      }
    }
    return out;
  }

  return out;
}

// Tails a single session file, emitting normalized events with seq numbers.
export class TranscriptTail extends EventEmitter {
  constructor(sessionId, filePath) {
    super();
    this.sessionId = sessionId;
    this.filePath = filePath;
    this.offset = 0;
    this.buffer = "";
    this.seq = 0;
    this.events = []; // full history for backfill/paging
    this.lastActivityTs = 0;
    this.title = null;
    this.timer = null;
  }

  start() {
    this.readNew(); // initial full read
    this.timer = setInterval(() => this.readNew(), POLL_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  readNew() {
    let stat;
    try {
      stat = fs.statSync(this.filePath);
    } catch {
      return;
    }
    if (stat.size < this.offset) {
      // file truncated/rotated — restart
      this.offset = 0;
      this.buffer = "";
    }
    if (stat.size === this.offset) return;

    let fd;
    try {
      fd = fs.openSync(this.filePath, "r");
      const len = stat.size - this.offset;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, this.offset);
      this.offset = stat.size;
      this.buffer += buf.toString("utf8");
    } catch {
      return;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }

    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? ""; // keep trailing partial line
    const fresh = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      // Surface who wrote the line (desktop app, terminal CLI, SDK) so the
      // bridge can detect a foreign writer taking a headless session back.
      if (obj.entrypoint && obj.timestamp) {
        this.emit("writer", { entrypoint: obj.entrypoint, ts: Date.parse(obj.timestamp) });
      }
      for (const ev of lineToEvents(obj)) {
        if (ev.kind === "title") {
          this.title = ev.title;
          this.emit("title", ev.title);
          continue;
        }
        ev.seq = ++this.seq;
        this.events.push(ev);
        this.lastActivityTs = Math.max(this.lastActivityTs, ev.ts || Date.now());
        fresh.push(ev);
      }
    }
    if (fresh.length) this.emit("events", fresh);
  }

  backfill(count = 200) {
    return this.events.slice(-count);
  }

  earlier(beforeSeq, count = 100) {
    const end = this.events.findIndex((e) => e.seq >= beforeSeq);
    const hi = end === -1 ? this.events.length : end;
    const lo = Math.max(0, hi - count);
    return this.events.slice(lo, hi);
  }
}
