// Browser notifications for bridge `notify` events (DESIGN.md §7).

import { getSettings } from "./store.js";

export async function ensurePermission() {
  if (!("Notification" in globalThis)) return "unsupported";
  if (Notification.permission === "granted") return "granted";
  if (Notification.permission === "denied") return "denied";
  return Notification.requestPermission();
}

const ICONS = { done: "✅", waiting: "💬", permission: "🔐", error: "⚠️" };

export function showNotify(event, onClick) {
  if (!getSettings().notifications) return;
  if (!("Notification" in globalThis) || Notification.permission !== "granted") return;
  if (!document.hidden) return; // visible app shows it in-UI instead
  const icon = ICONS[event.kind] || "🔔";
  const title = `${icon} ${event.title}`;
  const body = [event.project, event.body].filter(Boolean).join(" — ");
  try {
    const n = new Notification(title, { body, tag: `cc-${event.sessionId || "general"}` });
    n.onclick = () => {
      globalThis.focus();
      n.close();
      if (onClick) onClick(event);
    };
  } catch {
    // Some platforms require a service-worker notification; skip silently.
  }
}
