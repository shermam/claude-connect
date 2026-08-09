// Protocol client: request/response correlation + event fan-out + reconnect.

import { BridgeConnection } from "./rtc.js";

const HEARTBEAT_MS = 15_000;

export class Client extends EventTarget {
  constructor(device) {
    super();
    this.device = device;
    this.conn = null;
    this.pending = new Map(); // id -> {resolve, reject, timer}
    this.nextId = 1;
    this.state = "disconnected";
    this.retryDelay = 2000;
    this.stopped = false;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  setState(state, detail) {
    this.state = state;
    this.emit("state", { state, detail });
  }

  async start() {
    this.stopped = false;
    await this.connectLoop();
  }

  stop() {
    this.stopped = true;
    this.conn?.close("stopped");
  }

  async connectLoop() {
    while (!this.stopped) {
      try {
        this.setState("connecting");
        const conn = new BridgeConnection(this.device);
        this.conn = conn;
        conn.addEventListener("status", (e) => this.setState("connecting", e.detail));
        conn.addEventListener("message", (e) => this.onMessage(e.detail));
        const closed = new Promise((resolve) => {
          conn.addEventListener("close", (e) => resolve(e.detail));
        });
        await conn.connect();
        this.retryDelay = 2000;
        this.setState("connected");
        this.emit("connected");
        this.heartbeat = setInterval(() => {
          this.request({ t: "ping" }, 10_000).catch(() => conn.close("heartbeat lost"));
        }, HEARTBEAT_MS);

        const reason = await closed;
        clearInterval(this.heartbeat);
        this.failPending(new Error("connection closed"));
        if (this.stopped) break;
        this.setState("reconnecting", reason);
      } catch (err) {
        clearInterval(this.heartbeat);
        this.failPending(err);
        if (this.stopped) break;
        this.setState("reconnecting", String(err?.message || err));
      }
      await new Promise((r) => setTimeout(r, this.retryDelay));
      this.retryDelay = Math.min(this.retryDelay * 1.6, 30_000);
    }
    this.setState("disconnected");
  }

  failPending(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  onMessage(msg) {
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve, timer } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(timer);
      resolve(msg);
      return;
    }
    this.emit("event", msg);
    if (msg.t) this.emit(msg.t, msg);
  }

  request(msg, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      if (!this.conn?.connected) {
        reject(new Error("not connected"));
        return;
      }
      const id = `r${this.nextId++}`;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("request timed out"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.conn.send({ ...msg, id });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  // Fire-and-forget (no reply expected).
  sendRaw(msg) {
    this.conn?.send(msg);
  }
}
