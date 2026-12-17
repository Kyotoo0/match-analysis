// Draws the app icon (the ace's spade) as PNG files at build time, so the phone can install the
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

// The ace's spade as a glowing neon outline on a dark background.
// The spade is an upside-down heart curve with a flared stem; y grows downward.
function bigSpade(x, y) {
  const heart = (x * x + y * y - 1) ** 3 - x * x * y ** 3 <= 0;
  const stem = y >= 0.75 && y <= 1.75 && Math.abs(x) <= 0.07 + (y - 0.6) ** 1.8 * 0.42;
  return heart || stem;
}
const shape = full => { const unit = full ? 0.15 : 0.19; return (u, v) => [(u - 0.5) / unit, (v - 0.5) / unit + 0.375]; };
// Glow strength on a coarse grid: how close the nearest part of the spade is.
const glowGrid = {};
function glowAt(u, v, full) {
  const N = 160, g = glowGrid[full] ??= (() => {
    const to = shape(full), out = new Float32Array((N + 1) ** 2), dirs = Array.from({ length: 32 }, (_, i) => [Math.cos(i * Math.PI / 16), Math.sin(i * Math.PI / 16)]);
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
      const [x, y] = to(i / N, j / N);
      let d = 0;
      for (let r = 0.04; r <= 0.9 && !d; r += 0.04) if (dirs.some(([a, b]) => bigSpade(x + a * r, y + b * r))) d = r;
      out[j * (N + 1) + i] = d ? Math.exp(-d * 5) : 0;
    }
    return out;
  })();
  const fx = u * N, fy = v * N, i = Math.min(N - 1, Math.floor(fx)), j = Math.min(N - 1, Math.floor(fy)), s = fx - i, w = fy - j, at = (a, b) => g[b * (N + 1) + a];
  return (at(i, j) * (1 - s) + at(i + 1, j) * s) * (1 - w) + (at(i, j + 1) * (1 - s) + at(i + 1, j + 1) * s) * w;
}
const RING = Array.from({ length: 48 }, (_, i) => [Math.cos(i * Math.PI / 24), Math.sin(i * Math.PI / 24)]);
function colour(u, v, full) {
  const r = full ? 0 : 0.2;
  const dx = Math.max(r - u, 0, u - (1 - r)), dy = Math.max(r - v, 0, v - (1 - r));
  if (dx * dx + dy * dy > r * r) return null;
  const c = mix([8, 10, 30], [36, 14, 70], (u + v) / 2);
  const [x, y] = shape(full)(u, v), w = 0.11; // stroke width, in spade units
  // Neon tube: inside the spade but within w of its edge.
  if (bigSpade(x, y) && RING.some(([a, b]) => !bigSpade(x + a * w, y + b * w))) {
    const core = RING.some(([a, b]) => !bigSpade(x + a * w * 0.45, y + b * w * 0.45)) ? 0 : 1; // the tube's bright middle
    return mix([60, 235, 255], [235, 255, 255], core * 0.8);
  }
  if (bigSpade(x, y)) { // faint light inside, brightest next to the tube
    return mix(c, [40, 200, 255], 0.1);
  }
  return mix(c, [40, 200, 255], 0.9 * glowAt(u, v, full));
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
