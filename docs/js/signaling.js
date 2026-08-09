// Browser side of the MQTT signaling channel (DESIGN.md §5.3–5.4).
// Uses the vendored mqtt.min.js global. All payloads are sealed envelopes.

import { deriveAesKey, hmacTopic, seal, open, unb64u, NonceCache } from "./crypto.js";

const TOPIC_PREFIX = "ccx/";

function mqttConnect(brokerUrl) {
  return new Promise((resolve, reject) => {
    const client = globalThis.mqtt.connect(brokerUrl, {
      clean: true,
      connectTimeout: 10_000,
      reconnectPeriod: 0,
    });
    const timer = setTimeout(() => {
      client.end(true);
      reject(new Error(`broker timeout: ${brokerUrl}`));
    }, 12_000);
    client.once("connect", () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once("error", (err) => {
      clearTimeout(timer);
      client.end(true);
      reject(err);
    });
  });
}

// Parse a pairing payload out of any carrier: the bare "ccv1.<b64u json>"
// code, or a pairing link like https://…/#code=ccv1.… (QRs encode the link so
// a native camera app can open the web app directly).
export function parsePairingCode(text) {
  const match = String(text).match(/ccv1\.[A-Za-z0-9_-]+/);
  if (!match) return null;
  try {
    const json = new TextDecoder().decode(unb64u(match[0].slice(5)));
    const { s, b } = JSON.parse(json);
    if (typeof s !== "string" || typeof b !== "string") return null;
    return { secret: s, broker: b };
  } catch {
    return null;
  }
}

// Run the pairing handshake. onStatus(text) reports progress.
// Returns the stored device record {id, name, key, broker}.
export async function pair(code, deviceName, onStatus) {
  const secretBytes = unb64u(code.secret);
  const pairKey = await deriveAesKey(secretBytes, "pair");
  const base = await hmacTopic(secretBytes, "topic:pair");
  const topicOut = `${TOPIC_PREFIX}${base}/p`;
  const topicIn = `${TOPIC_PREFIX}${base}/b`;
  const deviceId = crypto.randomUUID().replaceAll("-", "");

  onStatus(`Connecting to broker…`);
  const client = await mqttConnect(code.broker);
  const nonces = new NonceCache();

  try {
    await new Promise((resolve, reject) => {
      client.subscribe(topicIn, { qos: 0 }, (err) => (err ? reject(err) : resolve()));
    });

    const approved = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("No approval within 5 minutes. Is `claude-connect start` running?")),
        5 * 60 * 1000,
      );
      client.on("message", async (_topic, payload) => {
        const msg = await open(pairKey, payload.toString(), nonces);
        if (!msg || msg.deviceId !== deviceId) return;
        if (msg.type === "pair_approved") {
          clearTimeout(timer);
          resolve(msg.deviceKey);
        } else if (msg.type === "pair_denied") {
          clearTimeout(timer);
          reject(new Error("Pairing was denied on the Mac."));
        }
      });
    });

    onStatus("Waiting for approval on your Mac…\n(check the claude-connect terminal)");
    // Re-publish periodically in case the bridge wasn't subscribed yet.
    const publish = async () =>
      client.publish(topicOut, await seal(pairKey, { type: "pair_request", deviceId, name: deviceName }));
    await publish();
    const republish = setInterval(publish, 15_000);

    const deviceKey = await approved.finally(() => clearInterval(republish));
    return { id: deviceId, name: deviceName, key: deviceKey, broker: code.broker };
  } finally {
    client.end(true);
  }
}

// Signaling client for the connect flow: encrypted request/response with the
// bridge over the device-specific topics.
export class DeviceSignaling {
  constructor(device) {
    this.device = device;
    this.client = null;
    this.nonces = new NonceCache();
    this.onmessage = null;
  }

  async start() {
    const keyBytes = unb64u(this.device.key);
    this.encKey = await deriveAesKey(keyBytes, "enc");
    const base = await hmacTopic(keyBytes, "topic");
    this.topicOut = `${TOPIC_PREFIX}${base}/p`;
    this.topicIn = `${TOPIC_PREFIX}${base}/b`;
    this.client = await mqttConnect(this.device.broker);
    await new Promise((resolve, reject) => {
      this.client.subscribe(this.topicIn, { qos: 0 }, (err) => (err ? reject(err) : resolve()));
    });
    this.client.on("message", async (_topic, payload) => {
      const msg = await open(this.encKey, payload.toString(), this.nonces);
      if (msg && this.onmessage) this.onmessage(msg);
    });
  }

  async send(payload) {
    if (!this.client) return;
    this.client.publish(this.topicOut, await seal(this.encKey, payload));
  }

  close() {
    try {
      this.client?.end(true);
    } catch {}
    this.client = null;
  }
}
