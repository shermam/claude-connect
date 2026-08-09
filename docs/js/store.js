// localStorage-backed state for the web client.

const DEVICE_KEY = "cc.device";
const SETTINGS_KEY = "cc.settings";

export function getDevice() {
  try {
    return JSON.parse(localStorage.getItem(DEVICE_KEY));
  } catch {
    return null;
  }
}

export function setDevice(device) {
  localStorage.setItem(DEVICE_KEY, JSON.stringify(device));
}

export function clearDevice() {
  localStorage.removeItem(DEVICE_KEY);
}

export function getSettings() {
  let s;
  try {
    s = JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
  } catch {
    s = {};
  }
  return { notifications: false, brokerOverride: "", ...s };
}

export function setSettings(patch) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...getSettings(), ...patch }));
}

export function defaultIceServers() {
  return [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
    {
      urls: [
        "turn:openrelay.metered.ca:80",
        "turn:openrelay.metered.ca:443",
        "turn:openrelay.metered.ca:443?transport=tcp",
      ],
      username: "openrelayproject",
      credential: "openrelayproject",
    },
  ];
}
