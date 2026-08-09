// WebRTC peer + DataChannel for the bridge side (DESIGN.md §5.4, §6).
// Uses node-datachannel's standard-WebRTC polyfill so the API matches the
// browser. Signaling (offer/answer/ICE) rides the encrypted MQTT channel.

import { RTCPeerConnection } from "node-datachannel/polyfill";
import { EventEmitter } from "node:events";

const CHUNK_LIMIT = 15_000;

function iceServers(cfg) {
  const servers = [{ urls: cfg.ice.stun }];
  if (cfg.ice.turn?.enabled) {
    servers.push({
      urls: cfg.ice.turn.urls,
      username: cfg.ice.turn.username,
      credential: cfg.ice.turn.credential,
    });
  }
  return servers;
}

// One PeerConnection per connected device. The phone is the offerer; the
// bridge answers. `send(payload)` sends a reply back on the signaling channel.
export class PeerLink extends EventEmitter {
  constructor(cfg, device, signalSend) {
    super();
    this.device = device;
    this.signalSend = signalSend;
    this.channel = null;
    this.rx = new Map(); // chunk reassembly: id -> {parts, n}
    this.closed = false;

    this.pc = new RTCPeerConnection({ iceServers: iceServers(cfg) });
    this.pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.signalSend({
          type: "ice",
          candidate: e.candidate.candidate,
          sdpMid: e.candidate.sdpMid,
        }).catch(() => {});
      }
    };
    this.pc.onconnectionstatechange = () => {
      const st = this.pc.connectionState;
      if (st === "failed" || st === "closed" || st === "disconnected") this.close();
    };
    this.pc.ondatachannel = (e) => this.bindChannel(e.channel);
  }

  bindChannel(channel) {
    this.channel = channel;
    channel.binaryType = "arraybuffer";
    channel.onopen = () => this.emit("open");
    channel.onclose = () => this.close();
    channel.onmessage = (e) => this.onData(e.data);
  }

  async onOffer(sdp) {
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    await this.signalSend({ type: "answer", sdp: this.pc.localDescription.sdp });
  }

  async onIce(candidate, sdpMid) {
    try {
      await this.pc.addIceCandidate({ candidate, sdpMid });
    } catch {
      /* candidate can arrive before remote desc; polyfill queues internally */
    }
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
    let msg;
    try {
      msg = JSON.parse(json);
    } catch {
      return;
    }
    this.emit("message", msg);
  }

  send(msg) {
    if (!this.channel || this.channel.readyState !== "open") return;
    const json = JSON.stringify(msg);
    if (json.length <= CHUNK_LIMIT) {
      this.channel.send(json);
      return;
    }
    const id = Math.random().toString(36).slice(2, 10);
    const n = Math.ceil(json.length / CHUNK_LIMIT);
    for (let i = 0; i < n; i++) {
      const part = json.slice(i * CHUNK_LIMIT, (i + 1) * CHUNK_LIMIT);
      this.channel.send(`C|${id}|${i}|${n}|${part}`);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.channel?.close();
    } catch {}
    try {
      this.pc.close();
    } catch {}
    this.emit("close");
  }
}
