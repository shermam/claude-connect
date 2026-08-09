// One-shot generator for the PWA PNG icons (no image deps: raw pixels + zlib).
// Run: node scripts/gen-icons.js

import zlib from "node:zlib";
import fs from "node:fs";

const BG = [0xd9, 0x77, 0x57, 255]; // terracotta
const FG = [0x16, 0x16, 0x1e, 255]; // near-black

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let crc = -1;
  for (const b of buf) crc = (crc >>> 8) ^ table[(crc ^ b) & 0xff];
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, pixels) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function dist(px, py, ax, ay, bx, by) {
  // point-to-segment distance
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

function draw(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const radius = size * 0.1875;
  const stroke = size * 0.041;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      // rounded-rect mask
      const cx = Math.max(radius, Math.min(size - radius, x));
      const cy = Math.max(radius, Math.min(size - radius, y));
      const inside = Math.hypot(x - cx, y - cy) <= radius;
      if (!inside) continue; // transparent
      let color = BG;
      const u = x / size, v = y / size;
      // chevron ❯
      const d1 = dist(u, v, 0.293, 0.32, 0.48, 0.5) * size;
      const d2 = dist(u, v, 0.48, 0.5, 0.293, 0.68) * size;
      if (Math.min(d1, d2) < stroke) color = FG;
      // underscore bar
      if (u > 0.523 && u < 0.73 && v > 0.629 && v < 0.695) color = FG;
      pixels[i] = color[0];
      pixels[i + 1] = color[1];
      pixels[i + 2] = color[2];
      pixels[i + 3] = color[3];
    }
  }
  return pixels;
}

for (const size of [192, 512]) {
  const file = new URL(`../docs/icons/icon-${size}.png`, import.meta.url).pathname;
  fs.writeFileSync(file, png(size, draw(size)));
  console.log("wrote", file);
}
