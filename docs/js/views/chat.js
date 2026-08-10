// Chat view: live event stream, composer with routing dialogs, permissions.

import { mdToFragment } from "../markdown.js";

const $ = (id) => document.getElementById(id);

export function initChat(ctx) {
  let sessionId = null;
  let minSeq = null;
  let seenSeq = new Set();
  let toolCards = new Map(); // toolUseId -> <details>
  let pendingPermission = null;
  let sessionMeta = null;
  let lastKind = null;

  const eventsEl = $("events");
  const scroller = $("chat-events");

  function nearBottom() {
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  }

  function scrollToBottom() {
    scroller.scrollTop = scroller.scrollHeight;
  }

  function renderHeader() {
    if (!sessionMeta) return;
    ctx.setTitle(
      sessionMeta.title || (sessionId ? sessionId.slice(0, 8) : ""),
      `${sessionMeta.cwd} · ${sessionMeta.status} · ${sessionMeta.route}`,
    );
    $("btn-stop").classList.toggle("hidden", sessionMeta.status !== "active");
  }

  function makeEventEl(ev) {
    if (ev.kind === "user") {
      const el = document.createElement("div");
      el.className = "ev ev-user" + (ev.truncated ? " truncated" : "");
      el.textContent = ev.text;
      return el;
    }
    if (ev.kind === "assistant_text") {
      const el = document.createElement("div");
      el.className = "ev ev-assistant md" + (ev.truncated ? " truncated" : "");
      el.appendChild(mdToFragment(ev.text));
      return el;
    }
    if (ev.kind === "thinking") {
      if (lastKind === "thinking") return null; // collapse runs
      const el = document.createElement("div");
      el.className = "ev ev-thinking";
      el.textContent = "· · · thinking";
      return el;
    }
    if (ev.kind === "tool_use") {
      const el = document.createElement("details");
      el.className = "ev ev-tool";
      const summary = document.createElement("summary");
      const name = document.createElement("span");
      name.className = "tool-name";
      name.textContent = `🔧 ${ev.name}`;
      summary.appendChild(name);
      summary.appendChild(document.createTextNode(` ${previewOf(ev)}`));
      el.appendChild(summary);
      const input = document.createElement("pre");
      input.textContent = ev.input || "";
      el.appendChild(input);
      if (ev.toolUseId) toolCards.set(ev.toolUseId, el);
      return el;
    }
    if (ev.kind === "tool_result") {
      const card = ev.toolUseId && toolCards.get(ev.toolUseId);
      const pre = document.createElement("pre");
      pre.className = ev.isError ? "tool-err" : "";
      pre.textContent = (ev.text || "(no output)") + (ev.truncated ? " […truncated]" : "");
      if (card) {
        card.appendChild(pre);
        return null; // folded into the tool card
      }
      const el = document.createElement("details");
      el.className = "ev ev-tool";
      const summary = document.createElement("summary");
      summary.textContent = ev.isError ? "⚠️ tool result (error)" : "tool result";
      el.append(summary, pre);
      return el;
    }
    return null;
  }

  function previewOf(ev) {
    try {
      const input = JSON.parse(ev.input || "{}");
      const first = input.command || input.file_path || input.path || input.pattern || input.url || "";
      return String(first).slice(0, 80);
    } catch {
      return "";
    }
  }

  function appendEvents(events, { prepend = false } = {}) {
    const stick = nearBottom();
    const frag = document.createDocumentFragment();
    for (const ev of events) {
      if (ev.seq != null) {
        if (seenSeq.has(ev.seq)) continue;
        seenSeq.add(ev.seq);
        if (minSeq === null || ev.seq < minSeq) minSeq = ev.seq;
      }
      const el = makeEventEl(ev);
      lastKind = ev.kind;
      if (el) frag.appendChild(el);
    }
    if (prepend) eventsEl.prepend(frag);
    else {
      eventsEl.appendChild(frag);
      if (stick) scrollToBottom();
    }
  }

  function reset() {
    eventsEl.textContent = "";
    seenSeq = new Set();
    toolCards = new Map();
    minSeq = null;
    lastKind = null;
    pendingPermission = null;
    $("permission-banner").classList.add("hidden");
  }

  async function open(id) {
    if (sessionId && sessionId !== id) unwatch();
    sessionId = id;
    reset();
    ctx.setTitle(id.slice(0, 8), "loading…");
    await watch();
  }

  async function watch() {
    if (!sessionId || ctx.client?.state !== "connected") return;
    try {
      const res = await ctx.client.request({ t: "session_watch", sessionId, backfill: 200 });
      if (res.t === "error") {
        ctx.setTitle("Session not found", "");
        return;
      }
      sessionMeta = res.session;
      renderHeader();
      appendEvents(res.events || []);
      scrollToBottom();
      $("btn-earlier").classList.toggle("hidden", !(res.events || []).length);
    } catch (err) {
      ctx.log(`[chat] watch failed: ${err.message}`);
    }
  }

  // Called after a reconnect to re-establish the watch.
  function rewatch() {
    if (sessionId && ctx.currentView === "chat") watch();
  }

  function unwatch() {
    if (sessionId && ctx.client?.state === "connected") {
      ctx.client.request({ t: "session_unwatch", sessionId }).catch(() => {});
    }
  }

  function closed() {
    unwatch();
    sessionId = null;
    sessionMeta = null;
  }

  function onEvents(msg) {
    if (msg.sessionId !== sessionId || msg.backfill || msg.earlier) return;
    appendEvents(msg.events || []);
  }

  function onStatus(session) {
    if (!session || session.id !== sessionId) return;
    sessionMeta = { ...sessionMeta, ...session };
    renderHeader();
  }

  $("btn-earlier").addEventListener("click", async () => {
    if (!sessionId || minSeq === null) return;
    try {
      const res = await ctx.client.request({
        t: "session_load_earlier",
        sessionId,
        beforeSeq: minSeq,
        count: 100,
      });
      if ((res.events || []).length) {
        const prevHeight = scroller.scrollHeight;
        // Rebuild order: prepend requires rendering in order; simplest correct
        // approach is full re-render of these + existing, but prepending a
        // fragment preserves order since events are consecutive.
        appendEvents(res.events, { prepend: true });
        scroller.scrollTop = scroller.scrollHeight - prevHeight;
      } else {
        $("btn-earlier").classList.add("hidden");
      }
    } catch (err) {
      ctx.log(`[chat] load earlier failed: ${err.message}`);
    }
  });

  // ---- composer ----

  const input = $("input");
  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.3) + "px";
  });

  async function send(mode) {
    const text = input.value.trim();
    if (!text || !sessionId) return;
    // Clear optimistically — acks can take seconds (take-over spin-up) and a
    // lingering composer reads as "send didn't work". Restore on failure,
    // unless the user already typed something new.
    input.value = "";
    input.style.height = "auto";
    const restore = () => {
      if (!input.value) input.value = text;
    };
    $("btn-send").disabled = true;
    try {
      const res = await ctx.client.request({ t: "send_message", sessionId, text, mode }, 120_000);
      if (res.ok) {
        if (res.newSessionId && res.newSessionId !== sessionId) {
          await open(res.newSessionId); // fork: follow the branch
        }
      } else if (res.code === "needs_choice") {
        restore(); // the dialog's take-over/fork buttons re-send from the composer
        $("dlg-choice").showModal();
      } else if (res.code === "active_watch_only") {
        restore();
        alert("Claude is actively working in another app. Wait for it to go idle, then send again.");
      } else {
        restore();
        alert(`Send failed: ${res.message || res.code}`);
      }
    } catch (err) {
      restore();
      alert(`Send failed: ${err.message}`);
    } finally {
      $("btn-send").disabled = false;
    }
  }

  $("btn-send").addEventListener("click", () => send());
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      send();
    }
  });

  $("btn-takeover").addEventListener("click", () => {
    $("dlg-choice").close();
    send("takeover");
  });
  $("btn-fork").addEventListener("click", () => {
    $("dlg-choice").close();
    send("fork");
  });
  $("btn-choice-cancel").addEventListener("click", () => $("dlg-choice").close());

  $("btn-stop").addEventListener("click", async () => {
    if (!sessionId) return;
    try {
      const res = await ctx.client.request({ t: "interrupt", sessionId });
      if (!res.ok) alert(res.message || "Could not interrupt.");
    } catch (err) {
      alert(`Interrupt failed: ${err.message}`);
    }
  });

  // ---- permissions ----

  function onPermission(req) {
    if (req.sessionId && sessionId && req.sessionId !== sessionId) return; // other session: notification covers it
    pendingPermission = req;
    const banner = $("permission-banner");
    banner.textContent = "";
    const text = document.createElement("div");
    text.className = "perm-text";
    text.textContent = req.raw
      ? req.text || "Claude asks for permission"
      : `Claude wants to use ${req.toolName}\n${req.inputPreview || ""}`;
    const row = document.createElement("div");
    row.className = "row";
    const answer = (decision, optionDigit) => async () => {
      banner.classList.add("hidden");
      try {
        await ctx.client.request({
          t: "permission_answer",
          requestId: req.requestId,
          decision,
          optionDigit,
        });
      } catch (err) {
        ctx.log(`[perm] answer failed: ${err.message}`);
      }
    };
    if (req.raw && req.options?.length) {
      for (const opt of req.options) {
        const b = document.createElement("button");
        b.textContent = `${opt.digit}. ${opt.label}`;
        b.addEventListener("click", answer("option", opt.digit));
        row.appendChild(b);
      }
    } else {
      const allow = document.createElement("button");
      allow.className = "primary";
      allow.textContent = "Allow";
      allow.addEventListener("click", answer("allow"));
      const deny = document.createElement("button");
      deny.className = "danger";
      deny.textContent = "Deny";
      deny.addEventListener("click", answer("deny"));
      row.append(allow, deny);
    }
    banner.append(text, row);
    banner.classList.remove("hidden");
  }

  function onPermissionClosed(msg) {
    if (pendingPermission && msg.requestId === pendingPermission.requestId) {
      pendingPermission = null;
      $("permission-banner").classList.add("hidden");
    }
  }

  return { open, closed, rewatch, onEvents, onStatus, onPermission, onPermissionClosed };
}
