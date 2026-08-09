// Browser WebRTC transport (DESIGN.md §5.4, §6). The phone is the offerer.
// Mirrors src/rtc.js chunking so either side can send large payloads.

import { DeviceSignaling } from "./signaling.js";
import { defaultIceServers } from "./store.js";

const CHUNK_LIMIT = 15_000;

export class BridgeConnection extends EventTarget {
  constructor(device) {
    super();
    this.device = device;
    this.pc = null;
    this.channel = null;
    this.rx = new Map();
    this.closed = false;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async connect() {
    const signaling = new DeviceSignaling(this.device);
    this.signaling = signaling;
    this.emit("status", "signaling");
    await signaling.start();

    const connectOk = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("bridge did not answer (is it running?)")), 15_000);
      signaling.onmessage = (msg) => {
        if (msg.type === "connect_ok") {
          clearTimeout(timer);
          resolve();
        }
      };
    });
    await signaling.send({ type: "connect_request", deviceId: this.device.id });
    await connectOk;

    this.emit("status", "webrtc");
    this.pc = new RTCPeerConnection({ iceServers: defaultIceServers() });
    this.channel = this.pc.createDataChannel("cc");
    this.channel.binaryType = "arraybuffer";

    const open = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebRTC connection timed out")), 30_000);
      this.channel.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
    });

    this.channel.onmessage = (e) => this.onData(e.data);
    this.channel.onclose = () => this.close("channel closed");
    this.pc.onconnectionstatechange = () => {
      const st = this.pc.connectionState;
      if (st === "failed" || st === "disconnected" || st === "closed") this.close(`webrtc ${st}`);
    };
    this.pc.onicecandidate = (e) => {
      if (e.candidate) {
        signaling.send({ type: "ice", candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid });
      }
    };
    signaling.onmessage = async (msg) => {
      try {
        if (msg.type === "answer") {
          await this.pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
        } else if (msg.type === "ice") {
          await this.pc.addIceCandidate({ candidate: msg.candidate, sdpMid: msg.sdpMid });
        }
      } catch (err) {
        console.warn("signaling msg failed", err);
      }
    };

    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    await signaling.send({ type: "offer", sdp: offer.sdp });

    await open;
    this.emit("status", "connected");
    // Signaling no longer needed once the P2P link is up.
    setTimeout(() => signaling.close(), 5000);
  }

  onData(data) {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    if (text.startsWith("C|")) {
      const [, id, iStr, nStr, ...rest] = text.split("|");
      const part = rest.join("|");
      const i = Number(iStr);
      const n = Number(nStr);
      let entry = this.rx.get(id);
      if (!entry) {
        entry = { parts: new Array(n).fill(null), n, count: 0 };
        this.rx.set(id, entry);
      }
      if (entry.parts[i] == null) {
        entry.parts[i] = part;
        entry.count++;
      }
      if (entry.count === entry.n) {
        this.rx.delete(id);
        this.dispatch(entry.parts.join(""));
      }
      return;
    }
    this.dispatch(text);
  }

  dispatch(json) {
    try {
      this.emit("message", JSON.parse(json));
    } catch {}
  }

  send(msg) {
    if (!this.channel || this.channel.readyState !== "open") throw new Error("not connected");
    const json = JSON.stringify(msg);
    if (json.length <= CHUNK_LIMIT) {
      this.channel.send(json);
      return;
    }
    const id = Math.random().toString(36).slice(2, 10);
    const n = Math.ceil(json.length / CHUNK_LIMIT);
    for (let i = 0; i < n; i++) {
      this.channel.send(`C|${id}|${i}|${n}|${json.slice(i * CHUNK_LIMIT, (i + 1) * CHUNK_LIMIT)}`);
    }
  }

  get connected() {
    return !!this.channel && this.channel.readyState === "open";
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    try {
      this.signaling?.close();
    } catch {}
    try {
      this.channel?.close();
    } catch {}
    try {
      this.pc?.close();
    } catch {}
    this.emit("close", reason || "closed");
  }
}
