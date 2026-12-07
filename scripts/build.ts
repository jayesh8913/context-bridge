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

function blendPixel(bg: number[], fg: number[], alpha: number): number[] {
  const a = Math.max(0, Math.min(1, alpha));
  return [
    Math.round(bg[0]! * (1 - a) + fg[0]! * a),
    Math.round(bg[1]! * (1 - a) + fg[1]! * a),
    Math.round(bg[2]! * (1 - a) + fg[2]! * a),
    255,
  ];
}

function roundedBoxSdf(x: number, y: number, cx: number, cy: number, hw: number, hh: number, r: number): number {
  const dx = Math.abs(x - cx) - hw + r;
  const dy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

function segmentDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq > 0 ? Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq)) : 0;
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

/**
 * Generate a crisp anti-aliased charcoal + warm-paper + terracotta Context Bridge icon
 * that stays legible in both Light and Dark Chrome toolbars.
 */
function generateIconPng(size: number): Uint8Array {
  const raw = new Uint8Array(size * (1 + size * 4));
  const ink = [27, 26, 23, 255]; // #1B1A17 charcoal badge
  const paper = [243, 238, 228, 255]; // #F3EEE4 warm paper cards
  const terracotta = [212, 90, 50, 255]; // #D45A32 vibrant bridge accent

  const aa = 1.0 / size;

  for (let py = 0; py < size; py++) {
    raw[py * (1 + size * 4)] = 0; // PNG filter byte
    const ny = (py + 0.5) / size;

    for (let px = 0; px < size; px++) {
      const nx = (px + 0.5) / size;

      // Outer rounded-square badge
      const badgeSdf = roundedBoxSdf(nx, ny, 0.5, 0.5, 0.45, 0.45, 0.21);
      const badgeAlpha = Math.max(0, Math.min(1, 0.5 - badgeSdf / aa));

      if (badgeAlpha <= 0) {
        const idx = py * (1 + size * 4) + 1 + px * 4;
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
        continue;
      }

      let color = [...ink];

      // Top-left context card (source thread)
      const card1Sdf = roundedBoxSdf(nx, ny, 0.34, 0.34, 0.16, 0.16, 0.045);
      const card1Fill = Math.max(0, Math.min(1, 0.5 - card1Sdf / aa));
      if (card1Fill > 0) {
        color = blendPixel(color, paper, card1Fill);
      }

      // Bottom-right context card (destination thread)
      const card2Sdf = roundedBoxSdf(nx, ny, 0.66, 0.66, 0.16, 0.16, 0.045);
      const card2Fill = Math.max(0, Math.min(1, 0.5 - card2Sdf / aa));
      if (card2Fill > 0) {
        color = blendPixel(color, paper, card2Fill);
      }

      // Inner terracotta lines / bridge connector across center
      const stemDist = segmentDist(nx, ny, 0.34, 0.56, 0.44, 0.66);
      const bridgeDist = segmentDist(nx, ny, 0.32, 0.34, 0.68, 0.66);
      const head1Dist = segmentDist(nx, ny, 0.68, 0.66, 0.56, 0.66);
      const head2Dist = segmentDist(nx, ny, 0.68, 0.66, 0.68, 0.54);
      const minBridge = Math.min(bridgeDist, head1Dist, head2Dist);
      const strokeRadius = 0.055;
      const bridgeAlpha = Math.max(0, Math.min(1, 0.5 - (minBridge - strokeRadius) / aa));

      // Subtle anchor dot on source card + diagonal bridge arrow
      const dotDist = Math.hypot(nx - 0.34, ny - 0.34) - 0.06;
      const dotAlpha = Math.max(0, Math.min(1, 0.5 - dotDist / aa));
      const accentAlpha = Math.max(bridgeAlpha, dotAlpha * 0.95);
      if (accentAlpha > 0 && stemDist >= -1) {
        color = blendPixel(color, terracotta, accentAlpha);
      }

      const idx = py * (1 + size * 4) + 1 + px * 4;
      raw[idx] = color[0]!;
      raw[idx + 1] = color[1]!;
      raw[idx + 2] = color[2]!;
      raw[idx + 3] = Math.round(badgeAlpha * 255);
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
