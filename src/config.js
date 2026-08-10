// Bridge configuration and device registry at ~/.claude-connect (DESIGN.md §8).

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes, b64u } from "./crypto.js";

export const CONFIG_DIR = path.join(os.homedir(), ".claude-connect");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
const DEVICES_FILE = path.join(CONFIG_DIR, "devices.json");
export const TMUX_MAP_DIR = path.join(CONFIG_DIR, "tmux-map");
export const PROJECTS_DIR =
  process.env.CLAUDE_CONNECT_PROJECTS_DIR || path.join(os.homedir(), ".claude", "projects");

const DEFAULTS = {
  v: 1,
  webAppUrl: "https://shermam.github.io/claude-connect/",
  broker: "wss://broker.emqx.io:8084/mqtt",
  brokerFallbacks: ["wss://test.mosquitto.org:8081", "wss://broker.hivemq.com:8884/mqtt"],
  hookPort: 4757,
  ice: {
    stun: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"],
    turn: {
      enabled: true,
      urls: [
        "turn:openrelay.metered.ca:80",
        "turn:openrelay.metered.ca:443",
        "turn:openrelay.metered.ca:443?transport=tcp",
      ],
      username: "openrelayproject",
      credential: "openrelayproject",
    },
  },
};

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
}

export function loadConfig() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(TMUX_MAP_DIR, { recursive: true, mode: 0o700 });
  let cfg = readJson(CONFIG_FILE, null);
  if (!cfg || !cfg.secret) {
    cfg = { ...DEFAULTS, ...(cfg || {}), secret: b64u(randomBytes(32)) };
    writeJson(CONFIG_FILE, cfg);
  }
  // Fill in any newly added defaults without clobbering user overrides.
  return { ...DEFAULTS, ...cfg };
}

export function rotateSecret() {
  const cfg = loadConfig();
  cfg.secret = b64u(randomBytes(32));
  writeJson(CONFIG_FILE, cfg);
  writeJson(DEVICES_FILE, { devices: [] });
  return cfg;
}

export function loadDevices() {
  return readJson(DEVICES_FILE, { devices: [] });
}

export function saveDevice(device) {
  const db = loadDevices();
  db.devices = db.devices.filter((d) => d.id !== device.id);
  db.devices.push(device);
  writeJson(DEVICES_FILE, db);
}

export function revokeDevice(id) {
  const db = loadDevices();
  const before = db.devices.length;
  db.devices = db.devices.filter((d) => d.id !== id && !d.id.startsWith(id));
  writeJson(DEVICES_FILE, db);
  return before - db.devices.length;
}

// The pairing payload encoded into the QR / paste string: "ccv1." + b64u(JSON).
export function pairingString(cfg) {
  const payload = JSON.stringify({ s: cfg.secret, b: cfg.broker });
  return "ccv1." + b64u(new TextEncoder().encode(payload));
}

// The QR encodes a link so a native camera app can open the web app directly.
// The code rides the URL *fragment*, never a query param: fragments stay in
// the browser, while query strings are sent to (and logged by) the server.
export function pairingUrl(cfg) {
  const base = cfg.webAppUrl.endsWith("/") ? cfg.webAppUrl : cfg.webAppUrl + "/";
  return `${base}#code=${pairingString(cfg)}`;
}
