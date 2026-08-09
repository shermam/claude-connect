// Optional launchd agent (DESIGN.md §9). Pairing approvals still need a
// foreground `claude-connect start`; the service covers day-to-day running.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CONFIG_DIR } from "./config.js";

const LABEL = "com.claude-connect.bridge";
const PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);

export async function installService() {
  const node = process.execPath;
  const entry = new URL("./index.js", import.meta.url).pathname;
  const logDir = path.join(CONFIG_DIR, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>${entry}</string>
    <string>start</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${logDir}/bridge.log</string>
  <key>StandardErrorPath</key><string>${logDir}/bridge.err.log</string>
</dict>
</plist>
`;
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  fs.writeFileSync(PLIST, plist);
  try {
    execFileSync("launchctl", ["unload", PLIST], { stdio: "ignore" });
  } catch {}
  execFileSync("launchctl", ["load", PLIST]);
  console.log(`Service installed and started (${PLIST}).`);
  console.log(`Logs: ${logDir}/bridge.log`);
  console.log("Note: pairing approvals require a foreground `claude-connect start`;");
  console.log("stop the service first with `claude-connect service remove` when pairing.");
}

export async function removeService() {
  try {
    execFileSync("launchctl", ["unload", PLIST], { stdio: "ignore" });
  } catch {}
  if (fs.existsSync(PLIST)) {
    fs.unlinkSync(PLIST);
    console.log("Service removed.");
  } else {
    console.log("Service was not installed.");
  }
}
