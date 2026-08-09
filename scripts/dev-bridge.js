// Dev/test harness: runs the bridge with pairing auto-approval and prints the
// pairing code. NOT for production use — `claude-connect start` prompts per
// device; this approves anyone holding the pairing secret.

import { loadConfig, pairingString } from "../src/config.js";
import { Bridge } from "../src/bridge.js";

const cfg = loadConfig();
const bridge = new Bridge(cfg);
bridge.on("log", (msg) => console.log(msg));
bridge.on("pair_request", (info, respond) => {
  console.log(`[dev] AUTO-APPROVING device: ${info.name} (${info.deviceId})`);
  respond(true).then((device) => console.log(`[dev] approved: ${device?.name}`));
});
await bridge.start();
console.log("[dev] bridge running");
console.log("PAIRING_CODE=" + pairingString(cfg));
