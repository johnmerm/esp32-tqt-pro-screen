// Plays a GIF or video (file or URL) on the T-QT screen: converts it with ffmpeg and uploads it;
// the board then loops it from flash by itself.
//
//   node dist/anim-cli.js <file|url> [--fps N] [--seconds S] [--start S] [--fit cover|contain]
//   node dist/anim-cli.js --stop
// ESP32_URL overrides the board address.
import { animStatus, pack, stopAnim, uploadAnim, videoToFrames } from "./anim.js";

const url = (process.env.ESP32_URL ?? "http://192.168.1.221").trim();
const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const num = (name: string) => (opt(name) !== undefined ? Number(opt(name)) : undefined);

async function main() {
  if (args.includes("--stop")) {
    await stopAnim(url);
    console.log("stopped");
    return;
  }
  const input = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
  if (!input) {
    console.error("usage: anim-cli <file|url> [--fps N] [--seconds S] [--start S] [--fit cover|contain] | --stop");
    process.exit(2);
  }
  const { free } = await animStatus(url);
  const frames = await videoToFrames(input, {
    fps: num("--fps"), seconds: num("--seconds"), start: num("--start"),
    fit: opt("--fit") === "contain" ? "contain" : "cover", budget: free,
  });
  const data = pack(frames);
  const st = await uploadAnim(url, data);
  const secs = frames.reduce((s, f) => s + f.delayMs, 0) / 1000;
  console.log(`playing ${st.frames} frames, ${secs.toFixed(1)} s, ${(data.length / 1024).toFixed(0)} KB ` +
              `(flash room ${(free / 1024).toFixed(0)} KB)`);
}

main().catch((e) => { console.error(String(e.message ?? e)); process.exit(1); });
