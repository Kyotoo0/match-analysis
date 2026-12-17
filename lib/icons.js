// Draws the app icon (an ace of spades) as PNG files at build time, so the phone can install the
// site as an app. No image files need to be kept in the project.
import zlib from 'node:zlib';

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]), sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, sum]);
}
function png(size, paint) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) raw.set(paint(x / size, y / size), y * (size * 4 + 1) + 1 + x * 4);
  }
  const head = Buffer.alloc(13); head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * Math.min(1, Math.max(0, t)));

// Shapes, in card coordinates: x from -1 to 1 across the card, y from -1 (top) to 1.
const segDist = (px, py, ax, ay, bx, by) => {
  const vx = bx - ax, vy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy)));
  return Math.hypot(px - ax - t * vx, py - ay - t * vy);
};
function spade(x, y) { // centred on 0,0, about 1 unit tall
  const lobe = Math.hypot(x - 0.25, y - 0.1) < 0.27 || Math.hypot(x + 0.25, y - 0.1) < 0.27;
  const top = y >= -0.55 && y <= 0.12 && Math.abs(x) <= (y + 0.55) * 0.76;
  const stem = y >= 0.1 && y <= 0.5 && Math.abs(x) <= 0.05 + (y - 0.1) * 0.42;
  return lobe || top || stem;
}
const letterA = (x, y, s) => { // a bold "A" of height s, top at 0,0
  const w = 0.032 * s / 0.2;
  return segDist(x, y, 0, 0, -0.38 * s, s) < w || segDist(x, y, 0, 0, 0.38 * s, s) < w || (segDist(x, y, -0.2 * s, 0.6 * s, 0.2 * s, 0.6 * s) < w * 0.85);
};

// An ace of spades card glowing gold on a deep blue-violet background.
function colour(u, v, full) {
  const r = full ? 0 : 0.2;
  const dx = Math.max(r - u, 0, u - (1 - r)), dy = Math.max(r - v, 0, v - (1 - r));
  if (dx * dx + dy * dy > r * r) return null;
  let c = mix([14, 20, 52], [70, 28, 120], (u + v) / 2);
  const s = full ? 0.74 : 0.9, cw = 0.30 * s, ch = 0.42 * s; // card half width and height
  const qx = Math.max(Math.abs(u - 0.5) - cw + 0.05 * s, 0), qy = Math.max(Math.abs(v - 0.5) - ch + 0.05 * s, 0);
  const out = Math.hypot(qx, qy) - 0.05 * s; // distance outside the rounded card
  if (out > 0) return mix(c, [255, 196, 61], 0.55 * Math.exp(-out / (0.06 * s))); // golden glow
  const x = (u - 0.5) / cw, y = (v - 0.5) / ch;
  c = mix([255, 252, 244], [226, 230, 246], (y + 1) / 2);
  if (out > -0.012 * s) return [255, 205, 90];
  if (spade(x / 1.05, y / 0.78)) return mix([20, 22, 40], [70, 34, 130], (y + 0.6));
  if (letterA((x + 0.66) * cw / ch, y + 0.86, 0.2) || letterA((-x + 0.66) * cw / ch, -y + 0.86, 0.2)) return [20, 22, 40];
  return c;
}
function paint(full, size) {
  const d = 1 / size / 3;
  return (u, v) => {
    let sum = [0, 0, 0], a = 0;
    for (const ox of [-d, 0, d]) for (const oy of [-d, 0, d]) { const c = colour(u + ox + d, v + oy + d, full); if (c) { sum = sum.map((s, i) => s + c[i]); a++; } }
    return a ? [...sum.map(s => Math.round(s / a)), Math.round(255 * a / 9)] : [0, 0, 0, 0];
  };
}

export function makeIcons() {
  return { 'icon-192.png': png(192, paint(false, 192)), 'icon-512.png': png(512, paint(false, 512)), 'icon-maskable.png': png(512, paint(true, 512)) };
}
