// E2E crypto helpers. Mirrors docs/js/crypto.js — keep the two in sync.
// Scheme (DESIGN.md §5): HKDF-SHA256 key derivation, AES-256-GCM envelopes,
// HMAC-SHA256 topic derivation. Uses WebCrypto (Node >= 20 globalThis.crypto).

const subtle = globalThis.crypto.subtle;

const HKDF_SALT = new TextEncoder().encode("cc-v1");
const TS_WINDOW_MS = 120_000;

export function randomBytes(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

export function b64u(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function unb64u(str) {
  const s = str.replaceAll("-", "+").replaceAll("_", "/");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function deriveAesKey(secretBytes, info) {
  const raw = await subtle.importKey("raw", secretBytes, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: new TextEncoder().encode(info) },
    raw,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function hmacTopic(secretBytes, label) {
  const key = await subtle.importKey("raw", secretBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await subtle.sign("HMAC", key, new TextEncoder().encode(label)));
  return b64u(sig).slice(0, 22);
}

// Seal a payload into an envelope. Adds ts + nonce for replay protection.
export async function seal(aesKey, payload) {
  const iv = randomBytes(12);
  const body = { ...payload, ts: Date.now(), nonce: b64u(randomBytes(12)) };
  const pt = new TextEncoder().encode(JSON.stringify(body));
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, aesKey, pt));
  return JSON.stringify({ iv: b64u(iv), ct: b64u(ct) });
}

// Track recently seen nonces per channel to reject replays.
export class NonceCache {
  constructor(max = 500) {
    this.max = max;
    this.set = new Set();
  }
  check(nonce) {
    if (this.set.has(nonce)) return false;
    this.set.add(nonce);
    if (this.set.size > this.max) {
      const first = this.set.values().next().value;
      this.set.delete(first);
    }
    return true;
  }
}

// Open an envelope. Returns the payload or null (bad key, stale ts, replay).
export async function open(aesKey, envelopeJson, nonceCache) {
  let env;
  try {
    env = JSON.parse(envelopeJson);
  } catch {
    return null;
  }
  if (!env || typeof env.iv !== "string" || typeof env.ct !== "string") return null;
  try {
    const pt = await subtle.decrypt(
      { name: "AES-GCM", iv: unb64u(env.iv) },
      aesKey,
      unb64u(env.ct),
    );
    const payload = JSON.parse(new TextDecoder().decode(pt));
    if (typeof payload.ts !== "number" || Math.abs(Date.now() - payload.ts) > TS_WINDOW_MS) return null;
    if (nonceCache && !nonceCache.check(payload.nonce)) return null;
    return payload;
  } catch {
    return null;
  }
}
