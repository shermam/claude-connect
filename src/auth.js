// Headless auth management (DESIGN.md §4.3). The Agent SDK spawns the Claude
// Code CLI shipped in @anthropic-ai/claude-agent-sdk-<platform>-<arch>, whose
// login is separate from the desktop app's. This module finds that binary and
// wraps `auth status` / `auth login` / `auth logout` so the bridge can check
// and fix auth itself instead of telling the user to install the CLI.

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);

// Walk up from this file looking for the platform package's binary. Covers
// running from the repo, a global npm install, and hoisted node_modules.
export function findClaudeCli() {
  const { platform, arch } = process;
  const packages =
    platform === "linux"
      ? [`claude-agent-sdk-linux-${arch}`, `claude-agent-sdk-linux-${arch}-musl`]
      : [`claude-agent-sdk-${platform}-${arch}`];
  const bin = platform === "win32" ? "claude.exe" : "claude";
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    for (const pkg of packages) {
      const candidate = path.join(dir, "node_modules", "@anthropic-ai", pkg, bin);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// { available, loggedIn, authMethod } — never throws, never costs tokens.
export async function authStatus() {
  const cli = findClaudeCli();
  if (!cli) return { available: false, loggedIn: false, authMethod: null };
  let stdout = "";
  try {
    ({ stdout } = await exec(cli, ["auth", "status"], { timeout: 15_000 }));
  } catch (err) {
    // `auth status` may exit non-zero when logged out but still print JSON.
    stdout = err.stdout || "";
  }
  try {
    const info = JSON.parse(stdout);
    return { available: true, loggedIn: !!info.loggedIn, authMethod: info.authMethod ?? null };
  } catch {
    return { available: true, loggedIn: false, authMethod: null };
  }
}

function runAuthCommand(args) {
  const cli = findClaudeCli();
  if (!cli) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn(cli, args, { stdio: "inherit" });
    child.on("exit", (code) => resolve(code === 0));
    child.on("error", () => resolve(false));
  });
}

// Interactive OAuth sign-in (opens the browser / prints a URL, waits for the
// user). Must run in a foreground terminal.
export function runLogin() {
  return runAuthCommand(["auth", "login"]);
}

export function runLogout() {
  return runAuthCommand(["auth", "logout"]);
}
