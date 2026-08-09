// Session list view: grouped by project, with status/route chips.

const $ = (id) => document.getElementById(id);

function timeAgo(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function initSessions(ctx) {
  let sessions = [];
  let refreshTimer = null;

  function render() {
    const container = $("session-list");
    container.textContent = "";
    const byProject = new Map();
    for (const s of sessions) {
      if (!byProject.has(s.cwd)) byProject.set(s.cwd, []);
      byProject.get(s.cwd).push(s);
    }
    if (!sessions.length) {
      const empty = document.createElement("div");
      empty.className = "sub";
      empty.textContent = ctx.client?.state === "connected"
        ? "No sessions found on the Mac."
        : "Connecting to the bridge…";
      container.appendChild(empty);
      return;
    }
    for (const [cwd, list] of byProject) {
      const group = document.createElement("div");
      group.className = "project-group";
      const name = document.createElement("div");
      name.className = "project-name";
      name.textContent = cwd;
      group.appendChild(name);
      for (const s of list) {
        const item = document.createElement("button");
        item.className = "session-item";
        const row1 = document.createElement("div");
        row1.className = "row";
        const title = document.createElement("span");
        title.className = "session-title";
        title.textContent = s.title || s.id.slice(0, 8);
        const status = document.createElement("span");
        status.className = `chip ${s.status}`;
        status.textContent = s.status;
        row1.append(title, status);
        const row2 = document.createElement("div");
        row2.className = "row space sub";
        const route = document.createElement("span");
        route.className = "chip route";
        route.textContent = s.route;
        const when = document.createElement("span");
        when.textContent = timeAgo(s.lastActivity);
        row2.append(route, when);
        item.append(row1, row2);
        item.addEventListener("click", () => ctx.openSession(s.id));
        group.appendChild(item);
      }
      container.appendChild(group);
    }
  }

  async function refresh() {
    if (ctx.client?.state !== "connected") return;
    try {
      const res = await ctx.client.request({ t: "sessions_list" });
      sessions = res.sessions || [];
      render();
    } catch (err) {
      ctx.log(`[sessions] refresh failed: ${err.message}`);
    }
  }

  function refreshSoon() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refresh();
    }, 1500);
  }

  function onStatus(session) {
    if (!session) return;
    const i = sessions.findIndex((s) => s.id === session.id);
    if (i !== -1) {
      sessions[i] = { ...sessions[i], ...session };
      render();
    }
  }

  $("btn-refresh").addEventListener("click", refresh);

  // New session dialog
  $("btn-new-session").addEventListener("click", async () => {
    try {
      const res = await ctx.client.request({ t: "projects_list" });
      const select = $("new-cwd");
      select.textContent = "";
      for (const p of res.projects || []) {
        const opt = document.createElement("option");
        opt.value = p.cwd;
        opt.textContent = p.cwd;
        select.appendChild(opt);
      }
      $("new-text").value = "";
      $("dlg-new").showModal();
    } catch (err) {
      ctx.log(`[sessions] projects_list failed: ${err.message}`);
    }
  });
  $("btn-new-cancel").addEventListener("click", () => $("dlg-new").close());
  $("btn-new-go").addEventListener("click", async () => {
    const cwd = $("new-cwd").value;
    const text = $("new-text").value.trim();
    if (!cwd || !text) return;
    $("btn-new-go").disabled = true;
    try {
      const res = await ctx.client.request({ t: "new_session", cwd, text }, 120_000);
      if (res.ok && res.newSessionId) {
        $("dlg-new").close();
        ctx.openSession(res.newSessionId);
      } else {
        alert(`Could not start session: ${res.message || res.code}`);
      }
    } catch (err) {
      alert(`Could not start session: ${err.message}`);
    } finally {
      $("btn-new-go").disabled = false;
    }
  });

  return { refresh, refreshSoon, onStatus };
}
