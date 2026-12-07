import { deflateSync } from "node:zlib";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const DIST = join(ROOT, "dist");
const WATCH = process.argv.includes("--watch");

// CRC32 for PNG chunk generation
const PNG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function pngCrc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = PNG_CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = pngCrc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return out;
}

/**
 * Generate a crisp warm-paper + charcoal + terracotta bridge PNG icon at runtime
 * so the MV3 extension loads cleanly with zero binary dependencies checked into git.
 */
function generateIconPng(size: number): Uint8Array {
  const raw = new Uint8Array(size * (1 + size * 4));
  const bg = [244, 239, 230, 255]; // #F4EFE6 paper
  const ink = [28, 27, 24, 255]; // #1C1B18 ink
  const terracotta = [181, 74, 40, 255]; // #B54A28 accent

  const setPixel = (x: number, y: number, rgba: number[]) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const rowStart = y * (1 + size * 4);
    const idx = rowStart + 1 + x * 4;
    raw[idx] = rgba[0]!;
    raw[idx + 1] = rgba[1]!;
    raw[idx + 2] = rgba[2]!;
    raw[idx + 3] = rgba[3]!;
  };

  for (let y = 0; y < size; y++) {
    raw[y * (1 + size * 4)] = 0; // filter byte
    for (let x = 0; x < size; x++) {
      setPixel(x, y, bg);
    }
  }

  const border = Math.max(1, Math.round(size * 0.08));
  const pad = Math.max(2, Math.round(size * 0.14));
  const mid = Math.floor(size / 2);

  // Outer frame
  for (let y = pad; y < size - pad; y++) {
    for (let x = pad; x < size - pad; x++) {
      const onEdge =
        x < pad + border ||
        x >= size - pad - border ||
        y < pad + border ||
        y >= size - pad - border;
      if (onEdge) setPixel(x, y, ink);
    }
  }

  // Center divider
  const divHalf = Math.max(1, Math.floor(border / 2));
  for (let y = pad; y < size - pad; y++) {
    for (let x = mid - divHalf; x <= mid + divHalf; x++) {
      setPixel(x, y, ink);
    }
  }

  // Terracotta bridge bar across the middle
  const barHalfH = Math.max(1, Math.round(size * 0.07));
  const barLeft = Math.round(size * 0.28);
  const barRight = Math.round(size * 0.72);
  for (let y = mid - barHalfH; y <= mid + barHalfH; y++) {
    for (let x = barLeft; x <= barRight; x++) {
      setPixel(x, y, terracotta);
    }
  }

  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, size, false);
  iv.setUint32(4, size, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(raw);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks = [
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", new Uint8Array(compressed)),
    pngChunk("IEND", new Uint8Array(0)),
  ];

  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

async function buildAll() {
  const start = performance.now();
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(join(DIST, "icons"), { recursive: true });

  // Copy static assets
  cpSync(join(ROOT, "public", "manifest.json"), join(DIST, "manifest.json"));
  cpSync(join(ROOT, "public", "sidepanel.html"), join(DIST, "sidepanel.html"));
  cpSync(join(ROOT, "src", "sidepanel", "styles.css"), join(DIST, "sidepanel.css"));

  // Generate extension icons
  for (const size of [16, 48, 128]) {
    writeFileSync(join(DIST, "icons", `icon-${size}.png`), generateIconPng(size));
  }

  // Bundle entry points cleanly with Bun (on-demand content scripts = 0ms idle load overhead)
  const targets: Array<{ entry: string; outName: string; format: "esm" | "iife" }> = [
    { entry: "src/background.ts", outName: "background.js", format: "esm" },
    { entry: "src/sidepanel/main.ts", outName: "sidepanel.js", format: "esm" },
    { entry: "src/content/chatgpt.ts", outName: "content-chatgpt.js", format: "iife" },
    { entry: "src/content/universal.ts", outName: "content-universal.js", format: "iife" },
  ];

  for (const t of targets) {
    const result = await Bun.build({
      entrypoints: [join(ROOT, t.entry)],
      outdir: DIST,
      naming: t.outName,
      target: "browser",
      format: t.format,
      minify: !WATCH,
      sourcemap: WATCH ? "inline" : "none",
    });

    if (!result.success) {
      for (const log of result.logs) {
        console.error(log);
      }
      throw new Error(`Bun.build failed for ${t.entry}`);
    }
  }

  const ms = Math.round(performance.now() - start);
  console.log(`Built Chrome MV3 extension to dist/ in ${ms}ms`);
}

await buildAll();

if (WATCH) {
  const { watch } = await import("node:fs");
  console.log("Watching src/ and public/ for changes...");
  let timer: ReturnType<typeof setTimeout> | null = null;
  const trigger = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      buildAll().catch((err) => console.error(err));
    }, 100);
  };
  watch(join(ROOT, "src"), { recursive: true }, trigger);
  watch(join(ROOT, "public"), { recursive: true }, trigger);
}
