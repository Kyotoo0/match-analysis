// Draws the app icon as PNG files at build time, so the phone can install the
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
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

// A rising bar chart with a glowing top bar, on a deep blue-violet gradient.
function paint(full) {
  return (u, v) => {
    const r = full ? 0 : 0.2, inside = (() => { // rounded corners, unless the phone masks the icon itself
      const dx = Math.max(r - u, 0, u - (1 - r)), dy = Math.max(r - v, 0, v - (1 - r));
      return dx * dx + dy * dy <= r * r;
    })();
    if (!inside) return [0, 0, 0, 0];
    let c = mix([18, 30, 72], [88, 36, 140], (u + v) / 2);
    const s = full ? 0.62 : 0.78, ox = (1 - s) / 2, x = (u - ox) / s, y = (v - ox) / s;
    const bars = [[0.12, 0.34, 0.62], [0.40, 0.62, 0.40], [0.68, 0.90, 0.16]];
    for (const [a, b, top] of bars) if (x >= a && x <= b && y >= top && y <= 0.86) c = top < 0.2 ? mix([255, 196, 61], [255, 120, 80], (y - top) / 0.7) : mix([255, 255, 255], [190, 205, 255], (y - top) / 0.8);
    return [...c, 255];
  };
}

export function makeIcons() {
  return { 'icon-192.png': png(192, paint(false)), 'icon-512.png': png(512, paint(false)), 'icon-maskable.png': png(512, paint(true)) };
}
