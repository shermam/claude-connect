// Claude Code hook integration (DESIGN.md §4.6): a localhost listener the
// Notification/Stop hooks POST to, plus the settings.json installer.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const SETTINGS_FILE = path.join(os.homedir(), ".claude", "settings.json");

export function createHookServer(port, onEvent) {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !req.url?.startsWith("/hook/")) {
      res.writeHead(404).end();
      return;
    }
    const kind = req.url.slice("/hook/".length).split("?")[0];
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 256 * 1024) req.destroy();
    });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      try {
        const payload = JSON.parse(body || "{}");
        onEvent({
          kind, // "notification" | "stop"
          sessionId: payload.session_id || null,
          message: payload.message || null,
          payload,
        });
      } catch {}
    });
  });
  server.listen(port, "127.0.0.1");
  return server;
}

function hookCommand(port, kind) {
  return `curl -m 3 -s -X POST http://127.0.0.1:${port}/hook/${kind} -H 'content-type: application/json' --data-binary @-`;
}

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
  } catch {
    return {};
  }
}

export function hooksInstalled(port) {
  const settings = readSettings();
  const flat = JSON.stringify(settings.hooks || {});
  return flat.includes(`127.0.0.1:${port}/hook/`);
}

export function installHooks(port) {
  const settings = readSettings();
  if (fs.existsSync(SETTINGS_FILE)) {
    fs.copyFileSync(SETTINGS_FILE, `${SETTINGS_FILE}.claude-connect-backup`);
  }
  settings.hooks = settings.hooks || {};
  const entries = { Notification: "notification", Stop: "stop" };
  for (const [event, kind] of Object.entries(entries)) {
    const command = hookCommand(port, kind);
    const list = settings.hooks[event] || [];
    const present = JSON.stringify(list).includes(`/hook/${kind}`);
    if (!present) {
      list.push({ hooks: [{ type: "command", command }] });
      settings.hooks[event] = list;
    }
  }
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + "\n");
  return SETTINGS_FILE;
}

export function removeHooks() {
  const settings = readSettings();
  if (!settings.hooks) return false;
  let changed = false;
  for (const event of Object.keys(settings.hooks)) {
    const before = settings.hooks[event].length;
    settings.hooks[event] = settings.hooks[event].filter(
      (entry) => !/127\.0\.0\.1:\d+\/hook\//.test(JSON.stringify(entry)),
    );
    if (settings.hooks[event].length !== before) changed = true;
    if (!settings.hooks[event].length) delete settings.hooks[event];
  }
  if (changed) fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + "\n");
  return changed;
}
