// Animations for the T-QT screen: GIFs / videos (via ffmpeg) or rendered frames, packed into the
// firmware's "TQA1" format (see lib/ScreenApp/src/ScreenApp.cpp) and uploaded to POST /anim. The
// board stores it in flash and loops it by itself.
//
// TQA1, little-endian: "TQA1", u16 width, u16 height, u16 frame count, u16 flags (0), then per
// frame: u16 delay ms, u16 reserved, u32 JPEG length, baseline JPEG bytes.
import { spawn } from "node:child_process";

export const SIZE = 128;
export const MAX_JPEG = 24576;          // per frame, firmware limit

export interface AnimFrame { jpeg: Buffer; delayMs: number; }

export interface VideoOptions {
  fps?: number;          // frames per second to sample (default: source rate, at most 20)
  seconds?: number;      // longest clip to take (default 20)
  start?: number;        // seconds into the source to start at
  fit?: "cover" | "contain";   // crop to fill the square (default) or letterbox
  budget?: number;       // bytes the animation may take (from GET /anim "free")
}

export function pack(frames: AnimFrame[]): Buffer {
  if (frames.length === 0 || frames.length > 65535) throw new Error(`bad frame count ${frames.length}`);
  const header = Buffer.alloc(12);
  header.write("TQA1", 0, "latin1");
  header.writeUInt16LE(SIZE, 4);
  header.writeUInt16LE(SIZE, 6);
  header.writeUInt16LE(frames.length, 8);
  const parts: Buffer[] = [header];
  for (const f of frames) {
    if (f.jpeg.length > MAX_JPEG) throw new Error(`frame of ${f.jpeg.length} bytes exceeds ${MAX_JPEG}`);
    const fh = Buffer.alloc(8);
    fh.writeUInt16LE(Math.max(10, Math.min(65535, Math.round(f.delayMs))), 0);
    fh.writeUInt32LE(f.jpeg.length, 4);
    parts.push(fh, f.jpeg);
  }
  return Buffer.concat(parts);
}

function run(cmd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => err.push(d));
    p.on("error", (e) => reject(new Error(`${cmd}: ${e.message}`)));
    p.on("close", (code) => code === 0 ? resolve(Buffer.concat(out))
      : reject(new Error(`${cmd} failed: ${Buffer.concat(err).toString().trim().slice(-400)}`)));
  });
}

/** Source frame rate from ffprobe (falls back to 10). */
async function sourceFps(input: string): Promise<number> {
  try {
    const out = (await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
      "stream=avg_frame_rate,r_frame_rate", "-of", "csv=p=0", input])).toString();
    for (const tok of out.split(/[\s,]+/)) {
      const [n, d] = tok.split("/").map(Number);
      const fps = d ? n / d : n;
      if (fps > 0 && fps < 200) return fps;
    }
  } catch { /* use the default */ }
  return 10;
}

/** Splits ffmpeg's image2pipe MJPEG stream into single JPEGs (FFD8 ... FFD9). */
function splitJpegs(buf: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  let start = buf.indexOf(Buffer.from([0xff, 0xd8]));
  while (start >= 0) {
    // Inside entropy-coded data 0xFF is always stuffed (FF00), so FFD9 is the frame's end.
    const end = buf.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
    if (end < 0) break;
    frames.push(buf.subarray(start, end + 2));
    start = buf.indexOf(Buffer.from([0xff, 0xd8]), end + 2);
  }
  return frames;
}

/** Converts a GIF / video file or URL into TQA1 frames that fit `budget` bytes. */
export async function videoToFrames(input: string, opts: VideoOptions = {}): Promise<AnimFrame[]> {
  const fps = opts.fps ?? Math.min(20, await sourceFps(input));
  const seconds = opts.seconds ?? 20;
  const budget = opts.budget ?? Infinity;
  const scale = opts.fit === "contain"
    ? `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease,pad=${SIZE}:${SIZE}:(ow-iw)/2:(oh-ih)/2`
    : `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=increase,crop=${SIZE}:${SIZE}`;
  // Lower quality (higher q) until it fits; then, if needed, fewer frames.
  let frames: Buffer[] = [];
  for (const q of [3, 5, 8, 12, 18, 25]) {
    const out = await run("ffmpeg", [
      "-v", "error", ...(opts.start ? ["-ss", String(opts.start)] : []), "-i", input,
      "-map", "0:v:0", "-t", String(seconds), "-an", "-vf", `fps=${fps},${scale},format=yuvj420p`,
      "-c:v", "mjpeg", "-q:v", String(q), "-f", "image2pipe", "-"]);
    frames = splitJpegs(out).filter((f) => f.length <= MAX_JPEG);
    if (frames.length === 0) throw new Error("ffmpeg produced no frames");
    if (12 + frames.reduce((n, f) => n + 8 + f.length, 0) <= budget) break;
  }
  let total = 12;
  const kept: AnimFrame[] = [];
  for (const jpeg of frames) {
    if (total + 8 + jpeg.length > budget) break;
    total += 8 + jpeg.length;
    kept.push({ jpeg, delayMs: 1000 / fps });
  }
  if (kept.length === 0) throw new Error(`not even one frame fits in ${budget} bytes`);
  return kept;
}

export interface AnimStatus { playing: boolean; frames: number; bytes: number; free: number; }

export async function animStatus(url: string): Promise<AnimStatus> {
  const res = await fetch(`${url}/anim`);
  if (!res.ok) throw new Error(`GET /anim: HTTP ${res.status} (firmware without animation support?)`);
  return (await res.json()) as AnimStatus;
}

/** Uploads a packed animation and waits until the board plays it. */
export async function uploadAnim(url: string, data: Buffer): Promise<AnimStatus> {
  const res = await fetch(`${url}/anim`, {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(data),
  });
  if (!res.ok) throw new Error(`POST /anim: HTTP ${res.status} ${await res.text()}`);
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const st = await animStatus(url);
    if (st.playing) return st;
  }
  throw new Error("the board stored the animation but is not playing it (invalid file?)");
}

export async function stopAnim(url: string): Promise<void> {
  const res = await fetch(`${url}/anim`, { method: "DELETE" });
  if (!res.ok) throw new Error(`DELETE /anim: HTTP ${res.status}`);
}
