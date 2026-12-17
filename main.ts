// Morning kitchens reward patience, curiosity, and a brave first tray.
// A tiny flour-dusted robot proudly hoisting a wildly lopsided sourdough.
// Pure Node: hand-rolled rasterizer + PNG encoder, no dependencies.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";

const OUT = 1024;
const SS = 2;                 // supersample factor
const W = OUT * SS, H = OUT * SS;
const px = new Uint8ClampedArray(W * H * 4);

type RGB = [number, number, number];
const hex = (s: string): RGB => [
  parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16),
];
const mix = (a: RGB, b: RGB, t: number): RGB => [
  a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t,
];

// deterministic PRNG so every run is byte-identical
let seed = 20261217;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};

function blend(x: number, y: number, c: RGB, a: number) {
  if (x < 0 || y < 0 || x >= W || y >= H || a <= 0) return;
  const i = (y * W + x) * 4;
  px[i] = c[0] * a + px[i] * (1 - a);
  px[i + 1] = c[1] * a + px[i + 1] * (1 - a);
  px[i + 2] = c[2] * a + px[i + 2] * (1 - a);
  px[i + 3] = 255;
}

// ---- shape primitives (coordinates in 1024-space) ----
function fillWhere(x0: number, y0: number, x1: number, y1: number,
                   test: (x: number, y: number) => boolean, c: RGB, a = 1) {
  const ix0 = Math.max(0, Math.floor(x0 * SS)), ix1 = Math.min(W - 1, Math.ceil(x1 * SS));
  const iy0 = Math.max(0, Math.floor(y0 * SS)), iy1 = Math.min(H - 1, Math.ceil(y1 * SS));
  for (let y = iy0; y <= iy1; y++)
    for (let x = ix0; x <= ix1; x++)
      if (test(x / SS, y / SS)) blend(x, y, c, a);
}

const rect = (x: number, y: number, w: number, h: number, c: RGB, a = 1) =>
  fillWhere(x, y, x + w, y + h, (qx, qy) => qx >= x && qx <= x + w && qy >= y && qy <= y + h, c, a);

function rrect(x: number, y: number, w: number, h: number, r: number, c: RGB, a = 1) {
  fillWhere(x, y, x + w, y + h, (qx, qy) => {
    const dx = Math.max(x + r - qx, qx - (x + w - r), 0);
    const dy = Math.max(y + r - qy, qy - (y + h - r), 0);
    return dx * dx + dy * dy <= r * r &&
      qx >= x && qx <= x + w && qy >= y && qy <= y + h;
  }, c, a);
}

function ellipse(cx: number, cy: number, rx: number, ry: number, c: RGB, a = 1, rot = 0) {
  const cos = Math.cos(rot), sin = Math.sin(rot);
  const ext = Math.max(rx, ry) + 2;
  fillWhere(cx - ext, cy - ext, cx + ext, cy + ext, (qx, qy) => {
    const dx = qx - cx, dy = qy - cy;
    const u = (dx * cos + dy * sin) / rx, v = (-dx * sin + dy * cos) / ry;
    return u * u + v * v <= 1;
  }, c, a);
}
const circle = (cx: number, cy: number, r: number, c: RGB, a = 1) =>
  ellipse(cx, cy, r, r, c, a);

function capsule(x1: number, y1: number, x2: number, y2: number, w: number, c: RGB, a = 1) {
  const r = w / 2, dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy || 1;
  fillWhere(Math.min(x1, x2) - r, Math.min(y1, y2) - r,
            Math.max(x1, x2) + r, Math.max(y1, y2) + r, (qx, qy) => {
    let t = ((qx - x1) * dx + (qy - y1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const ex = qx - (x1 + dx * t), ey = qy - (y1 + dy * t);
    return ex * ex + ey * ey <= r * r;
  }, c, a);
}

// scanline polygon fill (fast for the big loaf silhouette)
function polygon(pts: [number, number][], c: RGB, a = 1) {
  let yMin = Infinity, yMax = -Infinity;
  for (const p of pts) { yMin = Math.min(yMin, p[1]); yMax = Math.max(yMax, p[1]); }
  const iy0 = Math.max(0, Math.floor(yMin * SS)), iy1 = Math.min(H - 1, Math.ceil(yMax * SS));
  const n = pts.length;
  for (let y = iy0; y <= iy1; y++) {
    const qy = y / SS, xs: number[] = [];
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > qy) !== (yj > qy)) xs.push(xi + ((qy - yi) / (yj - yi)) * (xj - xi));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = Math.max(0, Math.round(xs[k] * SS));
      const xb = Math.min(W - 1, Math.round(xs[k + 1] * SS));
      for (let x = xa; x <= xb; x++) blend(x, y, c, a);
    }
  }
}

// smooth closed curve through control points (Catmull-Rom)
function blob(ctrl: [number, number][], scale = 1, ox = 0, oy = 0): [number, number][] {
  let cx = 0, cy = 0;
  for (const p of ctrl) { cx += p[0]; cy += p[1]; }
  cx /= ctrl.length; cy /= ctrl.length;
  const pts: [number, number][] = [];
  const n = ctrl.length;
  for (let i = 0; i < n; i++) {
    const p0 = ctrl[(i + n - 1) % n], p1 = ctrl[i], p2 = ctrl[(i + 1) % n], p3 = ctrl[(i + 2) % n];
    for (let s = 0; s < 14; s++) {
      const t = s / 14, t2 = t * t, t3 = t2 * t;
      const x = 0.5 * (2 * p1[0] + (-p0[0] + p2[0]) * t +
        (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const y = 0.5 * (2 * p1[1] + (-p0[1] + p2[1]) * t +
        (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      pts.push([cx + (x - cx) * scale + ox, cy + (y - cy) * scale + oy]);
    }
  }
  return pts;
}

function sparkle(cx: number, cy: number, r: number, c: RGB) {
  const pts: [number, number][] = [];
  for (let i = 0; i < 8; i++) {
    const ang = (i * Math.PI) / 4 - Math.PI / 2;
    const rad = i % 2 === 0 ? r : r * 0.32;
    pts.push([cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad]);
  }
  polygon(pts, c);
}

function arc(cx: number, cy: number, r: number, a0: number, a1: number, w: number, c: RGB) {
  const steps = 26;
  let prev: [number, number] = [cx + Math.cos(a0) * r, cy + Math.sin(a0) * r];
  for (let i = 1; i <= steps; i++) {
    const ang = a0 + ((a1 - a0) * i) / steps;
    const cur: [number, number] = [cx + Math.cos(ang) * r, cy + Math.sin(ang) * r];
    capsule(prev[0], prev[1], cur[0], cur[1], w, c);
    prev = cur;
  }
}

// ---- palette ----
const C = {
  bgTop: hex("#FFF6DE"), bgBot: hex("#FFD9AC"),
  archEdge: hex("#E9B47E"), archIn: hex("#FFFDF1"), pane: hex("#F6D9AE"),
  sun: hex("#FFE9A8"),
  counterTop: hex("#F2C184"), counter: hex("#D99A63"), counterBot: hex("#B97845"),
  utensil: hex("#D89B6B"),
  tealDark: hex("#1E6B66"), mint: hex("#5FC4AC"), mintLight: hex("#82D8C1"),
  cream: hex("#FFF7E3"), ink: hex("#243B3A"), cheek: hex("#FF9D9D"),
  coral: hex("#FF7A66"), white: hex("#FFFFFF"), hatShade: hex("#E7EFEA"),
  crustDark: hex("#8A4A1F"), crust: hex("#C97A2E"), crumb: hex("#DE9A3F"),
  crumbHi: hex("#F2BC62"), slash: hex("#FFE3AC"), gold: hex("#F5B93F"),
  shadow: hex("#8A5A33"),
};

// ---- background: warm kitchen gradient ----
for (let y = 0; y < H; y++) {
  const c = mix(C.bgTop, C.bgBot, y / H);
  for (let x = 0; x < W; x++) blend(x, y, c, 1);
}

// arched window glow behind the robot
function arch(cx: number, topY: number, r: number, botY: number, c: RGB, a = 1) {
  fillWhere(cx - r, topY - r, cx + r, botY, (qx, qy) =>
    qy <= botY && (qy >= topY
      ? Math.abs(qx - cx) <= r
      : (qx - cx) ** 2 + (qy - topY) ** 2 <= r * r), c, a);
}
arch(512, 268, 292, 800, C.archEdge);
arch(512, 268, 272, 800, C.archIn);
circle(668, 205, 74, C.sun, 0.85);                    // soft sun
capsule(512, 30, 512, 800, 13, C.pane, 0.8);          // window panes
capsule(252, 452, 772, 452, 13, C.pane, 0.55);

// two quiet utensil silhouettes at the edges
capsule(118, 210, 118, 392, 15, C.utensil, 0.75);     // spoon
ellipse(118, 428, 34, 48, C.utensil, 0.75);
capsule(906, 210, 906, 380, 15, C.utensil, 0.75);     // spatula
rrect(872, 380, 68, 86, 16, C.utensil, 0.75);

// counter band
for (let y = Math.floor(828 * SS); y < H; y++) {
  const c = mix(C.counter, C.counterBot, (y / SS - 828) / 196);
  for (let x = 0; x < W; x++) blend(x, y, c, 1);
}
rect(0, 828, 1024, 15, C.counterTop);
capsule(120, 948, 904, 948, 5, C.counterBot, 0.5);

// soft shadow under the robot
for (let i = 6; i >= 1; i--)
  ellipse(512, 908, 250 * (i / 6) + 30, 40 * (i / 6) + 8, C.shadow, 0.10);

// ---- robot arms (behind the loaf) ----
capsule(408, 725, 295, 450, 46, C.tealDark);
capsule(408, 725, 295, 450, 32, C.mint);
capsule(618, 725, 732, 440, 46, C.tealDark);
capsule(618, 725, 732, 440, 32, C.mint);

// feet and legs
rect(428, 852, 34, 42, C.tealDark);
rect(562, 852, 34, 42, C.tealDark);
ellipse(448, 902, 64, 27, C.tealDark);
ellipse(578, 902, 64, 27, C.tealDark);
ellipse(430, 892, 30, 11, C.mintLight, 0.8);
ellipse(560, 892, 30, 11, C.mintLight, 0.8);

// body
rrect(376, 658, 272, 222, 74, C.tealDark);
rrect(386, 668, 252, 202, 66, C.mint);
ellipse(512, 788, 90, 74, C.cream);
ellipse(512, 788, 90, 74, C.white, 0.25);
// little coral heart on the belly panel
circle(497, 772, 17, C.coral);
circle(527, 772, 17, C.coral);
polygon([[482, 780], [542, 780], [512, 818]], C.coral);
circle(512, 845, 7, C.tealDark, 0.65);
circle(478, 845, 7, C.tealDark, 0.65);
circle(546, 845, 7, C.tealDark, 0.65);

// head
circle(356, 592, 30, C.tealDark);                     // ear knobs
circle(668, 592, 30, C.tealDark);
circle(356, 592, 19, C.coral);
circle(668, 592, 19, C.coral);
rrect(356, 466, 312, 228, 88, C.tealDark);
rrect(366, 476, 292, 208, 80, C.mintLight);
rrect(394, 502, 236, 158, 62, C.cream);               // face screen

// ---- THE LOAF: oversized, tilted, gloriously lopsided ----
// huge bulging dome on the left, drooping flattened shoulder on the right
const loafCtrl: [number, number][] = [
  [178, 362], [188, 248], [288, 132], [432, 92], [568, 128],
  [702, 190], [822, 288], [808, 392], [682, 456], [502, 478],
  [322, 462], [206, 432],
];
polygon(blob(loafCtrl, 1.028), C.crustDark);
polygon(blob(loafCtrl, 1.0), C.crust);
polygon(blob(loafCtrl, 0.93, -4, -10), C.crumb);
polygon(blob(loafCtrl, 0.76, -52, -42), C.crumbHi, 0.9);
// toasted shading along the drooping right side
ellipse(742, 372, 88, 62, C.crust, 0.55, 0.5);
ellipse(262, 420, 96, 44, C.crust, 0.45, -0.25);

// pale scoring slashes across the big dome
const slashes: [number, number, number, number][] = [
  [268, 238, 368, 168], [368, 262, 478, 186], [478, 272, 578, 212],
];
for (const [x1, y1, x2, y2] of slashes) {
  capsule(x1, y1 + 7, x2, y2 + 7, 21, C.crustDark, 0.55);
  capsule(x1, y1, x2, y2, 19, C.slash);
  capsule(x1 + 12, y1 - 3, x2 - 14, y2 - 3, 7, C.white, 0.75);
}
// a crack and a dent on the droopy side — it has seen things
capsule(664, 314, 692, 340, 6, C.crustDark, 0.75);
capsule(692, 340, 680, 366, 6, C.crustDark, 0.75);
capsule(680, 366, 704, 390, 6, C.crustDark, 0.75);
capsule(692, 340, 720, 336, 5, C.crustDark, 0.6);
ellipse(622, 398, 34, 20, C.crustDark, 0.4, 0.4);
// flour patches on the crust
for (let i = 0; i < 46; i++) {
  const x = 230 + rnd() * 540, y = 130 + rnd() * 300;
  if (((x - 500) / 310) ** 2 + ((y - 290) / 175) ** 2 < 0.92)
    ellipse(x, y, 4 + rnd() * 11, 3 + rnd() * 6, C.white, 0.30 + rnd() * 0.3, rnd() * 3);
}

// hands gripping the loaf from underneath
for (const [hx, hy] of [[295, 447], [732, 437]] as [number, number][]) {
  circle(hx, hy, 34, C.tealDark);
  circle(hx, hy, 26, C.cream);
  capsule(hx - 14, hy - 20, hx - 14, hy + 6, 7, C.tealDark, 0.55);
  capsule(hx + 2, hy - 24, hx + 2, hy + 4, 7, C.tealDark, 0.55);
  capsule(hx + 17, hy - 18, hx + 17, hy + 8, 7, C.tealDark, 0.55);
}

// ---- chef hat, tilted with pride, in front of the loaf's belly ----
const hatPuffs: [number, number, number][] = [
  [388, 452, 54], [452, 424, 66], [518, 450, 54],
];
for (const [x, y, r] of hatPuffs) circle(x, y, r + 7, C.tealDark, 0.9);
for (const [x, y, r] of hatPuffs) circle(x, y, r, C.white);
ellipse(452, 458, 86, 30, C.hatShade, 0.9, -0.12);
ellipse(452, 482, 108, 35, C.tealDark, 0.9, -0.14);
ellipse(452, 478, 104, 32, C.white, 1, -0.14);

// antenna poking out beside the hat
capsule(606, 492, 664, 424, 13, C.tealDark);
circle(672, 412, 22, C.coral);
circle(664, 404, 7, C.white, 0.9);

// ---- face: eyes up at the loaf, pure pride ----
ellipse(462, 566, 27, 40, C.ink);
ellipse(562, 566, 27, 40, C.ink);
circle(452, 548, 10, C.white);
circle(552, 548, 10, C.white);
circle(472, 578, 5, C.white, 0.85);
circle(572, 578, 5, C.white, 0.85);
ellipse(424, 612, 30, 18, C.cheek, 0.85);                            // rosy cheeks
ellipse(600, 612, 30, 18, C.cheek, 0.85);
// open delighted smile
polygon(blob([[482, 606], [542, 606], [536, 640], [512, 652], [488, 640]], 1), C.ink);
ellipse(512, 640, 17, 9, C.coral);

// ---- flour dust everywhere it should be ----
for (let i = 0; i < 90; i++) {
  const onHead = rnd() < 0.45;
  const x = onHead ? 375 + rnd() * 275 : 395 + rnd() * 235;
  const y = onHead ? 485 + rnd() * 195 : 680 + rnd() * 185;
  circle(x, y, 2.5 + rnd() * 6, C.white, 0.35 + rnd() * 0.45);
}
for (let i = 0; i < 26; i++) {                       // dust on the hat
  const x = 360 + rnd() * 200, y = 385 + rnd() * 105;
  circle(x, y, 2 + rnd() * 5, C.hatShade, 0.8);
}
// flour puff cloud at the feet
for (const [x, y, r] of [[378, 924, 30], [432, 934, 36], [512, 940, 40],
                          [594, 934, 36], [650, 922, 28]] as [number, number, number][])
  ellipse(x, y, r * 1.3, r * 0.58, C.white, 0.42);
for (let i = 0; i < 40; i++)
  circle(330 + rnd() * 370, 895 + rnd() * 70, 2 + rnd() * 5, C.white, 0.7);

// sparkles of triumph around the loaf
sparkle(138, 150, 34, C.gold);
sparkle(884, 140, 40, C.gold);
sparkle(898, 452, 28, C.gold);
sparkle(120, 512, 24, C.gold);
sparkle(806, 96, 20, C.coral);
circle(196, 88, 8, C.coral);
circle(924, 300, 8, C.gold);

// ---- box downscale 2x -> 1024 ----
const out = new Uint8Array(OUT * OUT * 4);
for (let y = 0; y < OUT; y++)
  for (let x = 0; x < OUT; x++) {
    const o = (y * OUT + x) * 4;
    for (let ch = 0; ch < 4; ch++) {
      const i00 = ((2 * y) * W + 2 * x) * 4 + ch;
      out[o + ch] = (px[i00] + px[i00 + 4] + px[i00 + W * 4] + px[i00 + W * 4 + 4]) / 4;
    }
  }

// ---- PNG encode (own CRC32, zlib deflate) ----
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, data.length);
  const body = new Uint8Array(4 + data.length);
  for (let i = 0; i < 4; i++) body[i] = type.charCodeAt(i);
  body.set(data, 4);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(body));
  const all = new Uint8Array(4 + body.length + 4);
  all.set(len, 0); all.set(body, 4); all.set(crc, 4 + body.length);
  return all;
}
const ihdr = new Uint8Array(13);
const dv = new DataView(ihdr.buffer);
dv.setUint32(0, OUT); dv.setUint32(4, OUT);
ihdr[8] = 8; ihdr[9] = 6;                              // 8-bit RGBA
const raw = new Uint8Array(OUT * (OUT * 4 + 1));
for (let y = 0; y < OUT; y++) {
  raw[y * (OUT * 4 + 1)] = 0;                          // filter: none
  raw.set(out.subarray(y * OUT * 4, (y + 1) * OUT * 4), y * (OUT * 4 + 1) + 1);
}
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", new Uint8Array(0)),
]);
mkdirSync("/output", { recursive: true });
writeFileSync("/output/entry.png", png);
console.log(`wrote /output/entry.png ${OUT}x${OUT} ${png.length} bytes`);
