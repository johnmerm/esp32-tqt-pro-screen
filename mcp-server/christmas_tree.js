// Christmas tree with blinking lights and falling snow for the T-QT screen.
// Port of a browser canvas animation, made seamlessly loopable: every motion (light blinking,
// star glow, each snowflake's fall and sway) completes whole cycles in the loop's length.
// Drawn at S x S (S = 256) and scaled down to 128 x 128 so small lights and flakes stay smooth.
//
//   node christmas_tree.js [--fps 12] [--seconds 10]   upload as a looping animation (default;
//                                                        the board then plays it by itself)
//   node christmas_tree.js --stream [--fps 10]          stream live frames to POST /frame
//   node christmas_tree.js --png out.png                save one frame
// Needs `npm run build` first (uses dist/anim.js). ESP32_URL overrides the board address.
import { createCanvas } from "canvas";
import { writeFileSync } from "node:fs";
import { animStatus, pack, uploadAnim } from "./dist/anim.js";

const ESP32_URL = (process.env.ESP32_URL || "http://192.168.1.221").trim();
const S = 256, OUT = 128;
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const FPS = Number(opt("--fps", 12));
const SECONDS = Number(opt("--seconds", 10));
const PNG = opt("--png", null);
const N = Math.max(1, Math.round(FPS * SECONDS));     // frames in one loop
const TAU = Math.PI * 2;

const W = S, H = S;
const c = createCanvas(W, H), g = c.getContext("2d");
const out = createCanvas(OUT, OUT), og = out.getContext("2d");
const COLORS = ["#ff3b3b", "#ffd23b", "#3bff7a", "#3bc8ff", "#ff6bf0", "#ffffff", "#ff9a3b"];
const rnd = (a, b) => a + Math.random() * (b - a);
const rint = (a, b) => Math.floor(rnd(a, b + 1));

const GROUND_Y = H * 0.94;
// Snowflakes: `laps` falls through the picture per loop, `swayN` sway cycles per loop.
const flakes = Array.from({ length: 42 }, () => ({
  x0: rnd(0, W), y0: rnd(0, 1), r: rnd(1.0, 3.2), laps: Math.random() < 0.7 ? 1 : 2,
  swayN: rint(1, 3), swayA: rnd(2, 7), swayP: rnd(0, TAU),
}));
// A snow drift along the bottom: a few gentle bumps.
const drift = Array.from({ length: 4 }, () => ({ k: rint(1, 4), a: rnd(1, 4), p: rnd(0, TAU) }));
const groundAt = (x) => GROUND_Y - 6 - drift.reduce((s, d) => s + d.a * Math.sin(d.k * TAU * x / W + d.p), 0);

function tree() {
  return { base: H * 0.86, top: H * 0.14, cx: W / 2, width: Math.min(W * 0.62, H * 0.66) };
}

const lights = [];
(function buildLights() {
  const t = tree();
  for (let tier = 0; tier < 3; tier++) {
    const y0 = t.top + (t.base - t.top) * tier * 0.27, y1 = t.top + (t.base - t.top) * (0.42 + tier * 0.29);
    const w1 = t.width * (0.55 + tier * 0.22);
    for (let row = 0; row < 3; row++) {
      const y = y0 + (y1 - y0) * (0.35 + row * 0.22);
      const half = w1 / 2 * ((y - y0) / (y1 - y0)) * 0.92;
      const n = Math.max(4, Math.round(half / 12));
      for (let i = 0; i <= n; i++) {
        const f = i / n, x = t.cx - half + 2 * half * f;
        lights.push({ x, y: y + Math.sin(f * Math.PI) * 6, color: COLORS[(i + row + tier) % COLORS.length],
                      phase: rnd(0, TAU), cycles: rint(Math.max(1, Math.round(SECONDS * 0.4)),
                                                         Math.max(2, Math.round(SECONDS * 0.9))) });
      }
    }
  }
})();

function sky() {
  const grad = g.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, "#02061a"); grad.addColorStop(1, "#13234d");
  g.fillStyle = grad; g.fillRect(0, 0, W, H);
}

function drawTree(t) {
  g.fillStyle = "#5a3417";
  g.fillRect(t.cx - t.width * 0.06, t.base - 4, t.width * 0.12, H * 0.07);
  for (let tier = 0; tier < 3; tier++) {
    const y0 = t.top + (t.base - t.top) * tier * 0.27, y1 = t.top + (t.base - t.top) * (0.42 + tier * 0.29);
    const w1 = t.width * (0.55 + tier * 0.22);
    const grad = g.createLinearGradient(t.cx - w1 / 2, 0, t.cx + w1 / 2, 0);
    grad.addColorStop(0, "#0b3d1c"); grad.addColorStop(0.5, "#1c7a3a"); grad.addColorStop(1, "#0b3d1c");
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(t.cx, y0);
    g.lineTo(t.cx + w1 / 2, y1);
    const bumps = 7;
    for (let i = bumps; i >= 0; i--) {
      const x = t.cx - w1 / 2 + w1 * i / bumps;
      g.quadraticCurveTo(x + w1 / bumps / 2, y1 + 6, x, y1);
    }
    g.closePath(); g.fill();
    g.fillStyle = "rgba(255,255,255,0.85)";
    g.beginPath();
    g.moveTo(t.cx, y0);
    g.lineTo(t.cx + w1 * 0.12, y0 + (y1 - y0) * 0.25);
    g.quadraticCurveTo(t.cx, y0 + (y1 - y0) * 0.32, t.cx - w1 * 0.12, y0 + (y1 - y0) * 0.25);
    g.closePath(); g.fill();
  }
}

function drawLights(u) {
  for (const l of lights) {
    const on = 0.35 + 0.65 * Math.max(0, Math.sin(l.phase + TAU * l.cycles * u));
    g.save();
    g.globalAlpha = 0.25 + 0.75 * on;
    g.shadowColor = l.color; g.shadowBlur = 4 + 10 * on;
    g.fillStyle = l.color;
    g.beginPath(); g.arc(l.x, l.y, 2.4 + 1.4 * on, 0, TAU); g.fill();
    g.restore();
  }
}

function drawStar(t, u) {
  const x = t.cx, y = t.top - 4, R = 14, r = R * 0.45;
  const glow = 0.6 + 0.4 * Math.sin(TAU * Math.max(1, Math.round(SECONDS * 0.45)) * u);
  g.save();
  g.shadowColor = "#ffe066"; g.shadowBlur = 10 + 12 * glow;
  g.fillStyle = "#ffe066";
  g.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + i * Math.PI / 5, rad = i % 2 ? r : R;
    g.lineTo(x + Math.cos(a) * rad, y + Math.sin(a) * rad);
  }
  g.closePath(); g.fill();
  g.restore();
}

function drawSnow(u) {
  g.fillStyle = "#fff";
  const span = H + 20;
  for (const f of flakes) {
    const y = ((f.y0 + f.laps * u) % 1) * span - 10;
    const x = f.x0 + Math.sin(f.swayP + TAU * f.swayN * u) * f.swayA;
    if (y > groundAt(x) + 2) continue;          // "melts" into the drift
    g.globalAlpha = Math.min(1, 0.6 + f.r / 8);
    g.beginPath(); g.arc(x, y, f.r, 0, TAU); g.fill();
  }
  g.globalAlpha = 1;
}

function drawGround() {
  g.fillStyle = "#eef4ff";
  g.beginPath(); g.moveTo(0, H);
  for (let x = 0; x <= W; x += 4) g.lineTo(x, groundAt(x));
  g.lineTo(W, H); g.closePath(); g.fill();
}

/** Frame i of the loop, drawn into `out` (128 x 128). */
function render(i) {
  const u = (i % N) / N;
  sky();
  const t = tree();
  drawTree(t);
  drawLights(u);
  drawStar(t, u);
  drawSnow(u);
  drawGround();
  og.imageSmoothingEnabled = true;
  og.drawImage(c, 0, 0, OUT, OUT);
}

function toRGB565() {
  const px = og.getImageData(0, 0, OUT, OUT).data;
  const buf = Buffer.alloc(OUT * OUT * 2);
  for (let i = 0; i < OUT * OUT; i++) {
    buf.writeUInt16LE(((px[i * 4] >> 3) << 11) | ((px[i * 4 + 1] >> 2) << 5) | (px[i * 4 + 2] >> 3), i * 2);
  }
  return buf;
}

async function stream() {
  console.log(`Streaming to ${ESP32_URL} at ${FPS} fps - Ctrl+C to stop`);
  const period = 1000 / FPS;
  for (let i = 0; ; i++) {
    const start = Date.now();
    render(i);
    try {
      const res = await fetch(`${ESP32_URL}/frame`, {
        method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: toRGB565(),
      });
      if (!res.ok) console.error(`HTTP ${res.status}`);
    } catch (e) {
      console.error(`send failed: ${e.message}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    await new Promise((r) => setTimeout(r, Math.max(0, period - (Date.now() - start))));
  }
}

async function upload() {
  const frames = [];
  for (let i = 0; i < N; i++) {
    render(i);
    frames.push({ jpeg: out.toBuffer("image/jpeg", { quality: 0.85 }), delayMs: 1000 / FPS });
  }
  const data = pack(frames);
  const { free } = await animStatus(ESP32_URL);
  if (data.length > free) throw new Error(`${data.length} bytes but only ${free} fit: lower --fps or --seconds`);
  const st = await uploadAnim(ESP32_URL, data);
  console.log(`playing ${st.frames} frames at ${FPS} fps (${SECONDS} s loop, ${Math.round(data.length / 1024)} KB)`);
}

if (PNG) {
  render(Math.floor(N / 3));
  writeFileSync(PNG, out.toBuffer("image/png"));
  console.log(`wrote ${PNG}`);
} else if (args.includes("--stream")) {
  stream();
} else {
  upload().catch((e) => { console.error(e.message); process.exit(1); });
}
