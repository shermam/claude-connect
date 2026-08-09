// Interactive setup (DESIGN.md §9): dependency installs (offered, never
// forced), the `claude` alias, hooks, and initial config.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { execFileSync, spawnSync } from "node:child_process";
import { loadConfig, pairingString } from "./config.js";
import { installHooks, hooksInstalled } from "./hooks.js";

const ZSHRC = path.join(os.homedir(), ".zshrc");
const MARK_BEGIN = "# >>> claude-connect >>>";
const MARK_END = "# <<< claude-connect <<<";

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`${question} [y/N] `, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

function has(cmd) {
  try {
    execFileSync("sh", ["-c", `command -v ${cmd}`], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

export async function runSetup() {
  console.log("claude-connect setup\n");
  const cfg = loadConfig();

  // 1. tmux (needed only for live terminal-session injection)
  if (!has("tmux")) {
    console.log("tmux is not installed. Without it, live terminal sessions can't");
    console.log("receive remote input (watching still works for everything).");
    if (has("brew")) {
      if (await ask("Install tmux with Homebrew now?")) {
        spawnSync("brew", ["install", "tmux"], { stdio: "inherit" });
      }
    } else {
      console.log("(Homebrew not found — install tmux manually if you want this.)");
    }
  } else {
    console.log("✓ tmux installed");
  }

  // 2. claude terminal CLI
  if (!has("claude")) {
    console.log("\nThe claude terminal CLI is not installed. The desktop app keeps");
    console.log("working either way, and headless resume uses the SDK's bundled CLI.");
    console.log("Installing it lets you run remotely-drivable terminal sessions.");
    if (await ask("Run the official installer (curl -fsSL https://claude.ai/install.sh | bash)?")) {
      spawnSync("bash", ["-c", "curl -fsSL https://claude.ai/install.sh | bash"], { stdio: "inherit" });
    }
  } else {
    console.log("✓ claude CLI installed");
  }

  // 3. shell alias → cw wrapper
  const cwPath = new URL("../bin/cw", import.meta.url).pathname;
  const rc = fs.existsSync(ZSHRC) ? fs.readFileSync(ZSHRC, "utf8") : "";
  if (rc.includes(MARK_BEGIN)) {
    console.log("✓ shell alias already installed");
  } else {
    console.log(`\nAdding an alias to ~/.zshrc makes every interactive \`claude\` run in`);
    console.log("tmux with a session the bridge can drive. Day-to-day nothing changes.");
    if (await ask("Add the claude → cw alias to ~/.zshrc?")) {
      const block = `\n${MARK_BEGIN}\nalias claude="${cwPath}"\n${MARK_END}\n`;
      fs.appendFileSync(ZSHRC, block);
      console.log("Alias added. Open a new terminal (or `source ~/.zshrc`) to use it.");
    }
  }

  // 4. hooks
  if (hooksInstalled(cfg.hookPort)) {
    console.log("✓ Claude Code hooks installed");
  } else {
    console.log("\nHooks in ~/.claude/settings.json give the bridge instant 'finished' /");
    console.log("'waiting for approval' signals (a backup of the file is written first;");
    console.log("sessions are unaffected when the bridge isn't running).");
    if (await ask("Install the Notification + Stop hooks?")) {
      console.log(`Hooks installed in ${installHooks(cfg.hookPort)}`);
    }
  }

  // 5. done
  console.log("\nSetup complete. Next steps:");
  console.log("  1. claude-connect start        (keep it running)");
  console.log(`  2. open ${cfg.webAppUrl} on your phone`);
  console.log("  3. scan the pairing QR (claude-connect pair shows it again)\n");
  console.log(`Pairing code: ${pairingString(cfg).slice(0, 40)}…  (full code via claude-connect pair)`);
}
