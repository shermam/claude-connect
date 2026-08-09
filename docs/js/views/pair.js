// Pairing view: in-app QR scan (BarcodeDetector) or pasted code.

import { missingApis, scanQr } from "../qr.js";
import { pair, parsePairingCode } from "../signaling.js";

const $ = (id) => document.getElementById(id);

function defaultDeviceName() {
  const ua = navigator.userAgent;
  const platform = /Android/.test(ua)
    ? "Android"
    : /iPhone|iPad/.test(ua)
      ? "iOS"
      : /Mac/.test(ua)
        ? "Mac"
        : "Device";
  const browser = /Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "Browser";
  return `${platform} · ${browser}`;
}

export function initPair(ctx) {
  let scanner = null;
  const status = (text) => ($("pair-status").textContent = text);

  async function completePairing(rawText) {
    const code = parsePairingCode(rawText);
    if (!code) {
      status("That doesn't look like a claude-connect pairing code.");
      return;
    }
    try {
      const device = await pair(code, defaultDeviceName(), status);
      status("Paired ✔");
      ctx.onPaired(device);
    } catch (err) {
      status(`Pairing failed: ${err.message}`);
    }
  }

  $("btn-scan").addEventListener("click", async () => {
    const missing = missingApis();
    if (missing.length) {
      const el = $("pair-missing");
      el.classList.remove("hidden");
      el.textContent =
        `This browser is missing required API(s):\n` +
        missing.map((m) => `• ${m}`).join("\n") +
        `\n\nUse Chrome on Android/desktop, or paste the pairing code below.`;
      return;
    }
    $("pair-video").classList.remove("hidden");
    $("btn-scan").classList.add("hidden");
    $("btn-scan-stop").classList.remove("hidden");
    status("Point the camera at the QR in your terminal…");
    scanner = scanQr($("pair-video"));
    try {
      const text = await scanner.promise;
      stopScan();
      await completePairing(text);
    } catch (err) {
      if (!/cancelled/.test(String(err))) status(`Camera error: ${err.message}`);
      stopScan();
    }
  });

  function stopScan() {
    scanner?.stop();
    scanner = null;
    $("pair-video").classList.add("hidden");
    $("btn-scan").classList.remove("hidden");
    $("btn-scan-stop").classList.add("hidden");
  }

  $("btn-scan-stop").addEventListener("click", () => {
    stopScan();
    status("");
  });

  $("btn-pair-paste").addEventListener("click", () => {
    const text = $("pair-code").value;
    if (text.trim()) completePairing(text);
  });

  // Entry point for pairing links (…/#code=ccv1.…): pre-fill the paste field
  // so a failed attempt (bridge not running) is retryable, then auto-pair.
  function startWithCode(rawText) {
    $("pair-code").value = rawText;
    $("paste-details").open = true;
    completePairing(rawText);
  }

  return { startWithCode };
}
