// Tiny static server for local testing of the web client (docs/).
// Run: npm run serve-web  → http://localhost:8420

import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const ROOT = new URL("../docs", import.meta.url).pathname;
const PORT = process.env.PORT || 8420;

const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

http
  .createServer((req, res) => {
    let file = path.normalize(path.join(ROOT, decodeURIComponent(req.url.split("?")[0])));
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end();
      return;
    }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404).end("not found");
        return;
      }
      res.writeHead(200, {
        "content-type": TYPES[path.extname(file)] || "application/octet-stream",
        "cache-control": "no-store",
      });
      res.end(data);
    });
  })
  .listen(PORT, () => console.log(`docs served at http://localhost:${PORT}`));
