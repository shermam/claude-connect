// Settings view: notifications, device info, unpair, debug log.

import { getSettings, setSettings } from "../store.js";
import { ensurePermission } from "../notify.js";

const $ = (id) => document.getElementById(id);

export function initSettings(ctx) {
  const checkbox = $("set-notifications");
  checkbox.checked = getSettings().notifications;

  checkbox.addEventListener("change", async () => {
    if (checkbox.checked) {
      const result = await ensurePermission();
      if (result !== "granted") {
        checkbox.checked = false;
        $("notif-status").textContent =
          result === "unsupported"
            ? "This browser does not support the Notification API."
            : "Notification permission was not granted.";
        setSettings({ notifications: false });
        return;
      }
      $("notif-status").textContent = "Notifications fire while the app is open (including backgrounded).";
    } else {
      $("notif-status").textContent = "";
    }
    setSettings({ notifications: checkbox.checked });
  });

  function renderDevice() {
    const d = ctx.device;
    $("set-device-info").textContent = d ? `${d.name} (${d.id.slice(0, 12)}…) via ${d.broker}` : "Not paired.";
  }
  renderDevice();

  $("btn-unpair").addEventListener("click", () => {
    if (confirm("Unpair this device? You'll need to scan the QR again.")) {
      ctx.unpair();
      renderDevice();
    }
  });

  return { renderDevice };
}
