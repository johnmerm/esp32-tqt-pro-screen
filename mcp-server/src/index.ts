import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createCanvas, loadImage } from "canvas";
import { animStatus, pack, stopAnim, uploadAnim, videoToFrames, type AnimFrame } from "./anim.js";

const DISP_W = 128;
const DISP_H = 128;
let ESP32_URL = (process.env.ESP32_URL ?? "http://192.168.1.221").trim().replace(/\/+$/, "");

async function renderToRgb565(code: string): Promise<Buffer> {
  const canvas = createCanvas(DISP_W, DISP_H);
  const ctx = canvas.getContext("2d");

  // Black background
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, DISP_W, DISP_H);

  // eslint-disable-next-line no-new-func
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction("ctx", "loadImage", code)(ctx, loadImage);

  const imageData = ctx.getImageData(0, 0, DISP_W, DISP_H);
  const pixels = imageData.data; // RGBA

  const buf = Buffer.allocUnsafe(DISP_W * DISP_H * 2);
  for (let i = 0; i < DISP_W * DISP_H; i++) {
    const r = pixels[i * 4] >> 3;
    const g = pixels[i * 4 + 1] >> 2;
    const b = pixels[i * 4 + 2] >> 3;
    buf.writeUInt16LE((r << 11) | (g << 5) | b, i * 2);
  }
  return buf;
}

async function sendFrameToESP32(frame: Buffer): Promise<void> {
  const response = await fetch(`${ESP32_URL}/frame`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: frame.buffer as ArrayBuffer,
  });
  if (!response.ok) {
    throw new Error(`ESP32 returned HTTP ${response.status}`);
  }
}

// ─── MCP Server ──────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "esp32-screen",
  version: "1.0.0",
});

server.tool(
  "draw_on_screen",
  [
    "Render JavaScript canvas drawing code on the ESP32 T-QT Pro 128×128 screen.",
    "The code runs with a 2D canvas context named 'ctx' on a 128×128 canvas.",
    "Black background is pre-filled. Use coordinates 0–127.",
    "Example: ctx.fillStyle='#fff'; ctx.font='bold 96px sans-serif'; ctx.textAlign='center'; ctx.textBaseline='middle'; ctx.fillText('8', 64, 64);",
    "You can load images from URLs using: const img = await loadImage('https://...'); ctx.drawImage(img, 0, 0, 128, 128);",
  ].join(" "),
  {
    code: z
      .string()
      .describe("JavaScript that draws on a 128×128 canvas 2D context named 'ctx'"),
  },
  async ({ code }) => {
    let frame: Buffer;
    try {
      frame = await renderToRgb565(code);
    } catch (err) {
      return {
        content: [{ type: "text", text: `Canvas render error: ${err}` }],
        isError: true,
      };
    }

    try {
      await sendFrameToESP32(frame);
    } catch (err) {
      return {
        content: [{ type: "text", text: `Failed to send to ESP32 at ${ESP32_URL}: ${err}` }],
        isError: true,
      };
    }

    return {
      content: [{ type: "text", text: "Frame sent to screen." }],
    };
  }
);

server.tool(
  "clear_screen",
  "Fill the ESP32 screen with a solid color (default: black).",
  {
    color: z
      .string()
      .optional()
      .describe("CSS hex color, e.g. '#ff0000'. Defaults to '#000000'."),
  },
  async ({ color = "#000000" }) => {
    const code = `ctx.fillStyle='${color}'; ctx.fillRect(0,0,128,128);`;
    let frame: Buffer;
    try {
      frame = await renderToRgb565(code);
    } catch (err) {
      return {
        content: [{ type: "text", text: `Render error: ${err}` }],
        isError: true,
      };
    }
    try {
      await sendFrameToESP32(frame);
    } catch (err) {
      return {
        content: [{ type: "text", text: `Failed to send to ESP32 at ${ESP32_URL}: ${err}` }],
        isError: true,
      };
    }
    return { content: [{ type: "text", text: "Screen cleared." }] };
  }
);

server.tool(
  "play_animation",
  [
    "Play an animated GIF or a short video (local file path or URL; any format ffmpeg reads) on the",
    "128x128 screen. It is converted to 128x128 JPEG frames, uploaded once, and the board loops it from",
    "flash by itself until something else is drawn. Flash holds roughly 15-30 s; longer clips are cut",
    "or lowered in quality to fit. No sound.",
  ].join(" "),
  {
    source: z.string().describe("Path or URL of a GIF / video"),
    fps: z.number().min(1).max(30).optional().describe("Frames per second (default: source rate, max 20)"),
    seconds: z.number().min(0.1).max(120).optional().describe("Longest clip to take (default 20)"),
    start: z.number().min(0).optional().describe("Seconds into the source to start at"),
    fit: z.enum(["cover", "contain"]).optional().describe("cover = crop to fill (default), contain = letterbox"),
  },
  async ({ source, fps, seconds, start, fit }) => {
    try {
      const { free } = await animStatus(ESP32_URL);
      const frames = await videoToFrames(source, { fps, seconds, start, fit, budget: free });
      const data = pack(frames);
      const st = await uploadAnim(ESP32_URL, data);
      const secs = frames.reduce((n, f) => n + f.delayMs, 0) / 1000;
      return { content: [{ type: "text", text:
        `Playing ${st.frames} frames (${secs.toFixed(1)} s loop, ${Math.round(data.length / 1024)} KB).` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Animation failed: ${err}` }], isError: true };
    }
  }
);

server.tool(
  "animate_on_screen",
  [
    "Render an animation with JavaScript canvas code and loop it on the 128x128 screen (stored in the",
    "board's flash; it keeps playing without this server). The code runs once per frame with 'ctx'",
    "(2D context, black background pre-filled), 'i' (frame index), 'n' (frame count) and 't' (i / n,",
    "0..1). Make motion periodic in t for a seamless loop, e.g. Math.sin(2*Math.PI*t).",
  ].join(" "),
  {
    code: z.string().describe("JavaScript drawing frame i of n on a 128x128 context 'ctx'"),
    frames: z.number().int().min(1).max(400).describe("Number of frames"),
    fps: z.number().min(1).max(30).optional().describe("Frames per second (default 15)"),
  },
  async ({ code, frames, fps = 15 }) => {
    const out: AnimFrame[] = [];
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const draw = new AsyncFunction("ctx", "i", "n", "t", "loadImage", code);
      const canvas = createCanvas(DISP_W, DISP_H);
      const ctx = canvas.getContext("2d");
      for (let i = 0; i < frames; i++) {
        ctx.save();
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, DISP_W, DISP_H);
        await draw(ctx, i, frames, i / frames, loadImage);
        ctx.restore();
        out.push({ jpeg: canvas.toBuffer("image/jpeg", { quality: 0.85 }), delayMs: 1000 / fps });
      }
    } catch (err) {
      return { content: [{ type: "text", text: `Canvas render error: ${err}` }], isError: true };
    }
    try {
      const data = pack(out);
      const { free } = await animStatus(ESP32_URL);
      if (data.length > free) throw new Error(`${data.length} bytes, but only ${free} fit; use fewer frames`);
      const st = await uploadAnim(ESP32_URL, data);
      return { content: [{ type: "text", text:
        `Playing ${st.frames} frames at ${fps} fps (${Math.round(data.length / 1024)} KB).` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Failed to send to ESP32 at ${ESP32_URL}: ${err}` }], isError: true };
    }
  }
);

server.tool(
  "stop_animation",
  "Stop and delete the animation playing on the screen (the last still frame shows again).",
  {},
  async () => {
    try {
      await stopAnim(ESP32_URL);
      return { content: [{ type: "text", text: "Animation stopped." }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Failed: ${err}` }], isError: true };
    }
  }
);

server.tool(
  "set_url",
  "Change the ESP32 target URL for this session.",
  {
    url: z.string().describe("Base URL of the ESP32, e.g. 'http://192.168.1.221'"),
  },
  async ({ url }) => {
    ESP32_URL = url.trim().replace(/\/+$/, "");
    return { content: [{ type: "text", text: `ESP32 URL set to ${ESP32_URL}` }] };
  }
);

// ─── Start ────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);