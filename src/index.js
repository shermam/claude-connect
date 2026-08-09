#!/usr/bin/env node
// claude-connect CLI (DESIGN.md §9).

import readline from "node:readline";
import qrcode from "qrcode-terminal";
import {
  loadConfig,
  rotateSecret,
  pairingString,
  pairingUrl,
  loadDevices,
  revokeDevice,
} from "./config.js";

const [, , command, ...args] = process.argv;

function printPairing(cfg) {
  const url = pairingUrl(cfg);
  console.log("\nPair a device: scan this QR with your phone's camera app — the link");
  console.log("opens the web app and pairing starts automatically. (The in-app");
  console.log("scanner and pasting the code below work too.)\n");
  qrcode.generate(url, { small: true });
  console.log(`\nLink:     ${url}`);
  console.log(`Code:     ${pairingString(cfg)}\n`);
  console.log("Approval happens here in the terminal when the device requests pairing");
  console.log("(claude-connect start must be running).\n");
}

function confirm(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`${question} [y/N] `, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

async function main() {
  switch (command) {
    case "start": {
      const cfg = loadConfig();
      const { Bridge } = await import("./bridge.js");
      const bridge = new Bridge(cfg);
      bridge.on("log", (msg) => console.log(msg));
      bridge.attachTerminalApprovals();
      await bridge.start();
      console.log("\nclaude-connect bridge running.");
      console.log(`  projects dir : ~/.claude/projects`);
      console.log(`  hook listener: 127.0.0.1:${cfg.hookPort} (hooks ${bridge.hooksActive ? "installed" : "not installed — run: claude-connect hooks install"})`);
      console.log(`  tmux         : ${bridge.tmuxAvailable ? "available" : "not installed (terminal injection disabled)"}`);
      const paired = loadDevices().devices;
      if (!paired.length) {
        printPairing(cfg);
      } else {
        console.log(`  devices      : ${paired.length} paired — run \`claude-connect pair\` to show the QR for another`);
      }
      const shutdown = async () => {
        console.log("\nshutting down…");
        await bridge.stop();
        process.exit(0);
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      break;
    }

    case "pair": {
      let cfg = loadConfig();
      if (args.includes("--rotate")) {
        if (!(await confirm("Rotate the pairing secret? All paired devices will be revoked."))) return;
        cfg = rotateSecret();
        console.log("Secret rotated; all devices revoked.");
      }
      printPairing(cfg);
      break;
    }

    case "devices": {
      if (args[0] === "revoke") {
        const n = revokeDevice(args[1] || "");
        console.log(n ? `Revoked ${n} device(s). Restart claude-connect start to apply.` : "No matching device.");
        return;
      }
      const { devices } = loadDevices();
      if (!devices.length) {
        console.log("No paired devices.");
        return;
      }
      for (const d of devices) {
        console.log(`${d.id.slice(0, 12)}  ${d.name}  approved ${new Date(d.approvedAt).toLocaleString()}`);
      }
      break;
    }

    case "hooks": {
      const cfg = loadConfig();
      const { installHooks, removeHooks, hooksInstalled } = await import("./hooks.js");
      if (args[0] === "install") {
        if (hooksInstalled(cfg.hookPort)) {
          console.log("Hooks already installed.");
          return;
        }
        console.log("This adds Notification and Stop hooks to ~/.claude/settings.json so the");
        console.log("bridge learns instantly when Claude finishes or waits for approval.");
        console.log("A backup of the file is written first. Claude sessions are unaffected");
        console.log("when the bridge is not running (the hook curl fails silently).");
        if (!(await confirm("Install hooks?"))) return;
        const file = installHooks(cfg.hookPort);
        console.log(`Hooks installed in ${file}`);
      } else if (args[0] === "remove") {
        console.log(removeHooks() ? "Hooks removed." : "No claude-connect hooks found.");
      } else {
        console.log("usage: claude-connect hooks install|remove");
      }
      break;
    }

    case "setup": {
      const { runSetup } = await import("./setup.js");
      await runSetup();
      break;
    }

    case "service": {
      const { installService, removeService } = await import("./service.js");
      if (args[0] === "install") await installService();
      else if (args[0] === "remove") await removeService();
      else console.log("usage: claude-connect service install|remove");
      break;
    }

    default:
      console.log(`claude-connect — watch & drive local Claude Code sessions from the web

usage:
  claude-connect start                 run the bridge (foreground)
  claude-connect pair [--rotate]       show the pairing QR / code
  claude-connect devices [revoke <id>] list or revoke paired devices
  claude-connect hooks install|remove  instant status via Claude Code hooks
  claude-connect setup                 interactive setup (alias, tmux, hooks)
  claude-connect service install|remove  launchd auto-start
`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
