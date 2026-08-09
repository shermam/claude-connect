// MQTT signaling channel (DESIGN.md §5.3–5.4). The broker is an untrusted
// mailbox: every payload is an AES-GCM envelope, topics are HMAC-derived.

import mqtt from "mqtt";
import { EventEmitter } from "node:events";
import {
  deriveAesKey,
  hmacTopic,
  seal,
  open,
  unb64u,
  b64u,
  randomBytes,
  NonceCache,
} from "./crypto.js";
import { loadDevices, saveDevice } from "./config.js";

const TOPIC_PREFIX = "ccx/";

export class Signaling extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.secretBytes = unb64u(cfg.secret);
    this.client = null;
    this.brokerIndex = 0;
    this.brokers = [cfg.broker, ...(cfg.brokerFallbacks || [])];
    this.nonces = new NonceCache(2000);
    // topic (phone->bridge) -> {device, encKey, topicToDevice}
    this.deviceChannels = new Map();
    this.pendingPair = null;
  }

  async start() {
    this.pairKey = await deriveAesKey(this.secretBytes, "pair");
    const pairBase = await hmacTopic(this.secretBytes, "topic:pair");
    this.pairTopicIn = `${TOPIC_PREFIX}${pairBase}/p`;
    this.pairTopicOut = `${TOPIC_PREFIX}${pairBase}/b`;
    await this.refreshDeviceChannels();
    this.connectBroker();
  }

  async refreshDeviceChannels() {
    this.deviceChannels.clear();
    for (const device of loadDevices().devices) {
      const keyBytes = unb64u(device.key);
      const encKey = await deriveAesKey(keyBytes, "enc");
      const base = await hmacTopic(keyBytes, "topic");
      this.deviceChannels.set(`${TOPIC_PREFIX}${base}/p`, {
        device,
        encKey,
        topicToDevice: `${TOPIC_PREFIX}${base}/b`,
      });
    }
    this.subscribeAll();
  }

  connectBroker() {
    const url = this.brokers[this.brokerIndex % this.brokers.length];
    this.emit("status", `connecting to broker ${url}`);
    if (this.client) {
      try {
        this.client.end(true);
      } catch {}
    }
    const client = mqtt.connect(url, {
      clean: true,
      connectTimeout: 10_000,
      reconnectPeriod: 0, // we do our own fallback rotation
    });
    this.client = client;

    const failover = () => {
      if (this.client !== client) return;
      this.brokerIndex++;
      setTimeout(() => this.connectBroker(), 2000);
    };

    client.on("connect", () => {
      this.emit("status", `broker connected (${url})`);
      this.subscribeAll();
    });
    client.on("close", failover);
    client.on("error", () => {
      /* close follows; failover happens there */
    });
    client.on("message", (topic, payload) => {
      this.handleMessage(topic, payload.toString("utf8")).catch((err) =>
        this.emit("status", `message handling error: ${err.message}`),
      );
    });
  }

  subscribeAll() {
    if (!this.client || !this.client.connected) return;
    const topics = [this.pairTopicIn, ...this.deviceChannels.keys()];
    if (topics.length) this.client.subscribe(topics, { qos: 0 });
  }

  async handleMessage(topic, text) {
    if (topic === this.pairTopicIn) {
      const payload = await open(this.pairKey, text, this.nonces);
      if (payload && payload.type === "pair_request") this.handlePairRequest(payload);
      return;
    }
    const channel = this.deviceChannels.get(topic);
    if (!channel) return;
    const payload = await open(channel.encKey, text, this.nonces);
    if (!payload) return;
    channel.device.lastSeenAt = Date.now();
    this.emit("device_message", channel.device, payload, (reply) =>
      this.sendToDevice(channel, reply),
    );
  }

  handlePairRequest(payload) {
    const { deviceId, name } = payload;
    if (typeof deviceId !== "string" || deviceId.length > 64) return;
    if (this.pendingPair && this.pendingPair.deviceId === deviceId) return; // duplicate publish
    this.pendingPair = { deviceId, name };
    this.emit("pair_request", { deviceId, name: String(name || "unnamed") }, async (approved) => {
      this.pendingPair = null;
      if (!approved) {
        await this.publish(this.pairTopicOut, this.pairKey, { type: "pair_denied", deviceId });
        return null;
      }
      const key = b64u(randomBytes(32));
      const device = { id: deviceId, name: String(name || "unnamed"), key, approvedAt: Date.now() };
      saveDevice(device);
      await this.refreshDeviceChannels();
      await this.publish(this.pairTopicOut, this.pairKey, {
        type: "pair_approved",
        deviceId,
        deviceKey: key,
      });
      return device;
    });
  }

  async sendToDevice(channel, payload) {
    await this.publish(channel.topicToDevice, channel.encKey, payload);
  }

  async publish(topic, key, payload) {
    if (!this.client || !this.client.connected) return;
    const envelope = await seal(key, payload);
    this.client.publish(topic, envelope, { qos: 0 });
  }
}
