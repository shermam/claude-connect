// tmux discovery + injection (DESIGN.md §4.3–4.4). Lets the bridge type into a
// live interactive `claude` session and read on-screen permission dialogs.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { TMUX_MAP_DIR } from "./config.js";

const exec = promisify(execFile);

async function tmux(args) {
  try {
    const { stdout } = await exec("tmux", args, { timeout: 4000 });
    return stdout;
  } catch (err) {
    if (err.code === "ENOENT") throw new Error("tmux is not installed");
    throw err;
  }
}

export async function hasTmux() {
  try {
    await exec("tmux", ["-V"], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

// The cw wrapper writes {sessionId, paneId, cwd} files as sessions launch.
function readMap() {
  const map = new Map();
  let files;
  try {
    files = fs.readdirSync(TMUX_MAP_DIR);
  } catch {
    return map;
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const entry = JSON.parse(fs.readFileSync(path.join(TMUX_MAP_DIR, file), "utf8"));
      if (entry.sessionId && entry.paneId) map.set(entry.sessionId, entry);
    } catch {}
  }
  return map;
}

async function livePanes() {
  const set = new Set();
  try {
    const out = await tmux(["list-panes", "-a", "-F", "#{pane_id}"]);
    for (const line of out.split("\n")) if (line.trim()) set.add(line.trim());
  } catch {}
  return set;
}

// Resolve the tmux pane for a session id, if it is running in one.
export async function paneForSession(sessionId) {
  const entry = readMap().get(sessionId);
  if (!entry) return null;
  const live = await livePanes();
  if (!live.has(entry.paneId)) return null;
  return entry.paneId;
}

export async function listLiveSessionPanes() {
  const map = readMap();
  const live = await livePanes();
  const out = [];
  for (const [sessionId, entry] of map) {
    if (live.has(entry.paneId)) out.push({ sessionId, ...entry });
  }
  return out;
}

// Type text into a pane and submit it. `-l` sends the string literally so
// shell metacharacters aren't interpreted; Enter is a separate key event.
export async function sendText(paneId, text) {
  await tmux(["send-keys", "-t", paneId, "-l", text]);
  await tmux(["send-keys", "-t", paneId, "Enter"]);
}

export async function sendKey(paneId, key) {
  await tmux(["send-keys", "-t", paneId, key]);
}

export async function interrupt(paneId) {
  await tmux(["send-keys", "-t", paneId, "Escape"]);
}

// Capture visible pane text (for reading a permission dialog).
export async function capture(paneId) {
  return tmux(["capture-pane", "-t", paneId, "-p"]);
}

// Best-effort parse of a Claude Code permission dialog from captured text.
// Returns { text, options: [{digit, label}] } or null.
export function parseDialog(captured) {
  const lines = captured.split("\n").map((l) => l.trimEnd());
  const options = [];
  for (const line of lines) {
    const m = line.match(/^\s*(?:[❯>]\s*)?(\d+)[.)]\s+(.*\S)/);
    if (m) options.push({ digit: m[1], label: m[2] });
  }
  if (!options.length) return null;
  const firstDigitLine = lines.findIndex((l) => /^\s*(?:[❯>]\s*)?\d+[.)]\s/.test(l));
  const promptText = lines
    .slice(Math.max(0, firstDigitLine - 6), firstDigitLine)
    .filter(Boolean)
    .join("\n");
  return { text: promptText, options };
}
