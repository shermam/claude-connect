// App bootstrap: view routing, connection lifecycle, event dispatch.

import { getDevice, setDevice, clearDevice } from "./store.js";
import { Client } from "./protocol.js";
import { showNotify } from "./notify.js";
import { initPair } from "./views/pair.js";
import { initSessions } from "./views/sessions.js";
import { initChat } from "./views/chat.js";
import { initSettings } from "./views/settings.js";

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

const $ = (id) => document.getElementById(id);

const ctx = {
  client: null,
  device: getDevice(),
  views: { pair: null, sessions: null, chat: null, settings: null },
  currentView: null,
  logLines: [],

  log(msg) {
    const line = `${new Date().toLocaleTimeString()} ${msg}`;
    this.logLines.push(line);
    if (this.logLines.length > 200) this.logLines.shift();
    const el = $("debug-log");
    if (el) {
      el.textContent = this.logLines.join("\n");
      el.scrollTop = el.scrollHeight;
    }
  },

  showView(name) {
    for (const v of ["pair", "sessions", "chat", "settings"]) {
      $(`view-${v}`).classList.toggle("hidden", v !== name);
    }
    const prev = this.currentView;
    this.currentView = name;
    $("btn-back").classList.toggle("hidden", name === "sessions" || name === "pair");
    if (name !== "chat" && prev === "chat") this.views.chat.closed();
    if (name === "sessions") {
      $("title-main").textContent = "Claude Connect";
      $("title-sub").textContent = "";
    }
  },

  setTitle(main, sub) {
    $("title-main").textContent = main;
    $("title-sub").textContent = sub || "";
  },

  onPaired(device) {
    this.device = device;
    setDevice(device);
    this.startClient();
    this.showView("sessions");
  },

  unpair() {
    this.client?.stop();
    this.client = null;
    clearDevice();
    this.device = null;
    this.showView("pair");
  },

  openSession(sessionId) {
    this.showView("chat");
    this.views.chat.open(sessionId);
  },

  startClient() {
    if (this.client) this.client.stop();
    const client = new Client(this.device);
    this.client = client;

    client.addEventListener("state", (e) => {
      const { state, detail } = e.detail;
      const dot = $("conn-dot");
      dot.className = "conn-dot";
      if (state === "connected") dot.classList.add("connected");
      else if (state === "connecting" || state === "reconnecting") dot.classList.add("connecting");
      dot.title = detail ? `${state}: ${detail}` : state;
      this.log(`[conn] ${state}${detail ? " — " + detail : ""}`);
    });

    client.addEventListener("connected", async () => {
      try {
        const hello = await client.request({ t: "hello" });
        this.log(`[conn] bridge hello: tmux=${hello.capabilities?.tmux} hooks=${hello.capabilities?.hooks}`);
      } catch {}
      this.views.sessions.refresh();
      this.views.chat.rewatch();
    });

    client.addEventListener("sessions_changed", () => this.views.sessions.refreshSoon());
    client.addEventListener("session_events", (e) => this.views.chat.onEvents(e.detail));
    client.addEventListener("session_status", (e) => {
      this.views.sessions.onStatus(e.detail.session);
      this.views.chat.onStatus(e.detail.session);
    });
    client.addEventListener("permission_request", (e) => this.views.chat.onPermission(e.detail));
    client.addEventListener("permission_closed", (e) => this.views.chat.onPermissionClosed(e.detail));
    client.addEventListener("notify", (e) => {
      const ev = e.detail;
      this.log(`[notify] ${ev.kind}: ${ev.title}`);
      showNotify(ev, () => {
        if (ev.sessionId) this.openSession(ev.sessionId);
      });
      this.views.sessions.refreshSoon();
    });

    client.start();

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && client.state !== "connected") this.log("[conn] visible again; reconnect in progress");
    });
  },
};

ctx.views.pair = initPair(ctx);
ctx.views.sessions = initSessions(ctx);
ctx.views.chat = initChat(ctx);
ctx.views.settings = initSettings(ctx);

$("btn-back").addEventListener("click", () => ctx.showView("sessions"));
$("btn-settings").addEventListener("click", () => {
  if (ctx.currentView === "settings") ctx.showView(ctx.device ? "sessions" : "pair");
  else ctx.showView("settings");
});

if (ctx.device) {
  ctx.startClient();
  ctx.showView("sessions");
} else {
  ctx.showView("pair");
}
