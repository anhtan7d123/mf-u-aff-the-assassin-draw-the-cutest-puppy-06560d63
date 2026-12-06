import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

const WIDTH = 1024;
const HEIGHT = 1024;

// Deterministic PRNG (Mulberry32)
function createRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

type RGB = [number, number, number];

function mixRGB(c1: RGB, c2: RGB, t: number): RGB {
  return [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)];
}

class Canvas {
  readonly w: number;
  readonly h: number;
  readonly data: Float32Array;

  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.data = new Float32Array(w * h * 3);
  }

  blendPixel(x: number, y: number, r: number, g: number, b: number, a: number) {
    if (x < 0 || x >= this.w || y < 0 || y >= this.h || a <= 0) return;
    const idx = (y * this.w + x) * 3;
    const inv = 1 - a;
    this.data[idx] = this.data[idx] * inv + r * a;
    this.data[idx + 1] = this.data[idx + 1] * inv + g * a;
    this.data[idx + 2] = this.data[idx + 2] * inv + b * a;
  }

  addPixel(x: number, y: number, r: number, g: number, b: number, a: number) {
    if (x < 0 || x >= this.w || y < 0 || y >= this.h || a <= 0) return;
    const idx = (y * this.w + x) * 3;
    this.data[idx] = Math.min(1, this.data[idx] + r * a);
    this.data[idx + 1] = Math.min(1, this.data[idx + 1] + g * a);
    this.data[idx + 2] = Math.min(1, this.data[idx + 2] + b * a);
  }

  fillBackground(fn: (x: number, y: number) => RGB) {
    for (let y = 0; y < this.h; y++) {
      for (let x = 0; x < this.w; x++) {
        const [r, g, b] = fn(x, y);
        const idx = (y * this.w + x) * 3;
        this.data[idx] = r;
        this.data[idx + 1] = g;
        this.data[idx + 2] = b;
      }
    }
  }

  drawSoftCircle(
    cx: number,
    cy: number,
    radius: number,
    color: RGB,
    alpha: number,
    feather = 0.5,
    additive = false
  ) {
    const x0 = Math.max(0, Math.floor(cx - radius - 2));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + radius + 2));
    const y0 = Math.max(0, Math.floor(cy - radius - 2));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + radius + 2));
    const inner = radius * (1 - feather);
    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const d = Math.hypot(dx, dy);
        if (d >= radius) continue;
        const t = d <= inner ? 1 : 1 - smoothstep(inner, radius, d);
        const a = alpha * t;
        if (additive) {
          this.addPixel(x, y, color[0], color[1], color[2], a);
        } else {
          this.blendPixel(x, y, color[0], color[1], color[2], a);
        }
      }
    }
  }

  drawShadedEllipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    angleRad: number,
    baseColor: RGB,
    highlightColor: RGB,
    shadowColor: RGB,
    alpha = 1,
    featherPx = 2.0,
    lightDir: [number, number] = [-0.55, -0.7]
  ) {
    const cosA = Math.cos(angleRad);
    const sinA = Math.sin(angleRad);
    const maxR = Math.hypot(rx, ry) + featherPx + 2;
    const x0 = Math.max(0, Math.floor(cx - maxR));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + maxR));
    const y0 = Math.max(0, Math.floor(cy - maxR));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + maxR));

    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const lx = dx * cosA + dy * sinA;
        const ly = -dx * sinA + dy * cosA;
        const nx = lx / rx;
        const ny = ly / ry;
        const rNorm = Math.hypot(nx, ny);
        if (rNorm >= 1 + featherPx / Math.min(rx, ry)) continue;

        const edgeDist = (1 - rNorm) * Math.min(rx, ry);
        const edgeAlpha = clamp(edgeDist / featherPx + 0.5, 0, 1);
        if (edgeAlpha <= 0) continue;

        const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
        const dot = (dx / Math.max(rx, ry)) * lightDir[0] + (dy / Math.max(rx, ry)) * lightDir[1] + nz * 0.45;
        let col = baseColor;
        if (dot > 0.15) {
          col = mixRGB(baseColor, highlightColor, clamp((dot - 0.15) / 0.85, 0, 1));
        } else if (dot < -0.05) {
          col = mixRGB(baseColor, shadowColor, clamp((-0.05 - dot) / 0.8, 0, 1));
        }
        this.blendPixel(x, y, col[0], col[1], col[2], alpha * edgeAlpha);
      }
    }
  }

  // Soft painterly fur dab along a gentle curve
  drawSoftFurTuft(
    p0: [number, number],
    p1: [number, number],
    p2: [number, number],
    w0: number,
    w1: number,
    color0: RGB,
    color1: RGB,
    alpha: number,
    steps = 14
  ) {
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const it = 1 - t;
      const x = it * it * p0[0] + 2 * it * t * p1[0] + t * t * p2[0];
      const y = it * it * p0[1] + 2 * it * t * p1[1] + t * t * p2[1];
      const r = Math.max(1.2, lerp(w0, w1, t));
      const col = mixRGB(color0, color1, t);
      const a = alpha * Math.sin(Math.PI * (0.15 + 0.7 * t));
      const x0 = Math.max(0, Math.floor(x - r - 1));
      const x1 = Math.min(this.w - 1, Math.ceil(x + r + 1));
      const y0 = Math.max(0, Math.floor(y - r - 1));
      const y1 = Math.min(this.h - 1, Math.ceil(y + r + 1));
      for (let py = y0; py <= y1; py++) {
        for (let px = x0; px <= x1; px++) {
          const d = Math.hypot(px - x, py - y);
          if (d < r) {
            const cov = 1 - smoothstep(0, r, d);
            this.blendPixel(px, py, col[0], col[1], col[2], a * cov * 0.22);
          }
        }
      }
    }
  }

  drawCrispCurve(
    p0: [number, number],
    p1: [number, number],
    p2: [number, number],
    radius: number,
    color: RGB,
    alpha: number,
    samples = 90
  ) {
    const minX = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0]) - radius - 2));
    const maxX = Math.min(this.w - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0]) + radius + 2));
    const minY = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1]) - radius - 2));
    const maxY = Math.min(this.h - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1]) + radius + 2));

    const pts: [number, number][] = [];
    for (let i = 0; i <= samples; i++) {
      const t = i / samples;
      const it = 1 - t;
      pts.push([
        it * it * p0[0] + 2 * it * t * p1[0] + t * t * p2[0],
        it * it * p0[1] + 2 * it * t * p1[1] + t * t * p2[1],
      ]);
    }

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        let minD2 = 1e9;
        for (let i = 0; i < pts.length; i++) {
          const dx = x - pts[i][0];
          const dy = y - pts[i][1];
          const d2 = dx * dx + dy * dy;
          if (d2 < minD2) minD2 = d2;
        }
        const d = Math.sqrt(minD2);
        if (d < radius + 1.2) {
          const cov = clamp(radius + 0.6 - d, 0, 1);
          this.blendPixel(x, y, color[0], color[1], color[2], alpha * cov);
        }
      }
    }
  }

  drawHeart(cx: number, cy: number, size: number, baseCol: RGB, hiCol: RGB, shCol: RGB) {
    const r = Math.ceil(size * 1.45);
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + r));
    for (let y = y0; y <= y1; y++) {
      const ny = -(y - cy) / size + 0.12;
      for (let x = x0; x <= x1; x++) {
        const nx = (x - cx) / size;
        const a = nx * nx + ny * ny - 1;
        const f = a * a * a - nx * nx * ny * ny * ny;
        if (f < 0.06) {
          const alpha = clamp((0.02 - f) * 18, 0, 1);
          const shade = clamp(-nx * 0.45 + ny * 0.55 + 0.4, 0, 1);
          const col = shade > 0.5 ? mixRGB(baseCol, hiCol, (shade - 0.5) * 2) : mixRGB(shCol, baseCol, shade * 2);
          this.blendPixel(x, y, col[0], col[1], col[2], alpha);
        }
      }
    }
  }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

function encodePngRGB(canvas: Canvas): Buffer {
  const { w, h, data } = canvas;
  const stride = 1 + w * 3;
  const raw = Buffer.allocUnsafe(stride * h);

  for (let y = 0; y < h; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 1;
    let pr = 0;
    let pg = 0;
    let pb = 0;
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 3;
      const r = Math.round(clamp(data[idx], 0, 1) * 255);
      const g = Math.round(clamp(data[idx + 1], 0, 1) * 255);
      const b = Math.round(clamp(data[idx + 2], 0, 1) * 255);
      raw[rowOff + 1 + x * 3] = (r - pr) & 0xff;
      raw[rowOff + 2 + x * 3] = (g - pg) & 0xff;
      raw[rowOff + 3 + x * 3] = (b - pb) & 0xff;
      pr = r;
      pg = g;
      pb = b;
    }
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 6 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function drawCutePuppy(): Canvas {
  const c = new Canvas(WIDTH, HEIGHT);
  const rng = createRng(20261206);

  const skyTop: RGB = [0.76, 0.89, 0.96];
  const skyMid: RGB = [0.98, 0.94, 0.82];
  const meadowTop: RGB = [0.62, 0.82, 0.5];
  const meadowBot: RGB = [0.36, 0.59, 0.29];

  // 1. Soft painterly sunlit meadow & golden-hour sky with smooth atmospheric horizon
  c.fillBackground((x, y) => {
    const nx = x / WIDTH;
    const ny = y / HEIGHT;
    const horizon = 0.64 + 0.02 * Math.sin(nx * Math.PI * 2.0);
    const skyCol = mixRGB(skyTop, skyMid, smoothstep(0, horizon + 0.08, ny));
    const sunDist = Math.hypot(nx - 0.24, ny - 0.18);
    const sunGlow = Math.exp(-sunDist * sunDist * 4.2);
    const litSky = mixRGB(skyCol, [1.0, 0.97, 0.84], sunGlow * 0.65);

    const grassT = smoothstep(horizon - 0.03, 1.0, ny);
    let grassCol = mixRGB(meadowTop, meadowBot, grassT);
    const patch = Math.exp(-((nx - 0.5) ** 2 * 5.5 + (ny - 0.8) ** 2 * 14));
    grassCol = mixRGB(grassCol, [0.78, 0.91, 0.57], patch * 0.45);

    // Smooth atmospheric blend across the horizon (no harsh cut!)
    const blend = smoothstep(horizon - 0.045, horizon + 0.045, ny);
    let col = mixRGB(litSky, grassCol, blend);

    const vig = Math.hypot(nx - 0.5, ny - 0.5);
    col = mixRGB(col, [0.22, 0.19, 0.14], smoothstep(0.46, 0.88, vig) * 0.2);
    return col;
  });

  // Soft distant foliage & bokeh
  c.drawSoftCircle(130, 650, 280, [0.48, 0.7, 0.4], 0.35, 0.8);
  c.drawSoftCircle(900, 645, 290, [0.45, 0.68, 0.38], 0.35, 0.8);
  for (let i = 0; i < 32; i++) {
    const bx = rng() * WIDTH;
    const by = rng() * HEIGHT * 0.62;
    const br = 22 + rng() * 65;
    const warm: RGB = rng() > 0.3 ? [1.0, 0.96, 0.84] : [0.86, 0.96, 0.84];
    c.drawSoftCircle(bx, by, br, warm, 0.07 + rng() * 0.09, 0.72, true);
  }

  // Ground contact shadow under puppy
  c.drawShadedEllipse(512, 872, 245, 62, 0, [0.16, 0.26, 0.12], [0.16, 0.26, 0.12], [0.12, 0.2, 0.09], 0.52, 40);
  c.drawShadedEllipse(512, 862, 185, 42, 0, [0.1, 0.17, 0.07], [0.1, 0.17, 0.07], [0.08, 0.13, 0.05], 0.42, 24);

  // Puppy fur palette
  const furBase: RGB = [0.92, 0.69, 0.41];
  const furLight: RGB = [0.99, 0.86, 0.63];
  const furShadow: RGB = [0.69, 0.44, 0.22];
  const creamBase: RGB = [0.98, 0.95, 0.87];
  const creamLight: RGB = [1.0, 0.99, 0.96];
  const creamShadow: RGB = [0.86, 0.78, 0.66];
  const earBase: RGB = [0.75, 0.46, 0.24];
  const earLight: RGB = [0.9, 0.64, 0.37];
  const earShadow: RGB = [0.47, 0.26, 0.13];

  // 2. Fluffy wagging tail peeking on the right
  c.drawShadedEllipse(705, 760, 80, 38, -0.58, furBase, furLight, furShadow, 1, 10);
  c.drawShadedEllipse(758, 720, 42, 32, -0.45, creamBase, creamLight, creamShadow, 1, 10);

  // 3. Plump sitting body, shoulders & neck (firmly connected to head!)
  c.drawShadedEllipse(382, 765, 108, 86, 0.26, furBase, furLight, furShadow, 1, 12);
  c.drawShadedEllipse(642, 765, 108, 86, -0.26, furBase, furLight, furShadow, 1, 12);
  // Main torso + upper chest/neck bridge
  c.drawShadedEllipse(512, 690, 165, 168, 0, furBase, furLight, furShadow, 1, 12);
  c.drawShadedEllipse(512, 575, 122, 95, 0, furBase, furLight, furShadow, 1, 14);
  // Fluffy cream chest bib
  c.drawShadedEllipse(512, 678, 105, 124, 0, creamBase, creamLight, creamShadow, 1, 16);

  // Soft chest fluff tufts (strictly inside chest bib)
  for (let i = 0; i < 90; i++) {
    const angR = rng() * Math.PI * 2;
    const radR = Math.sqrt(rng());
    const sx = 512 + Math.cos(angR) * radR * 78;
    const sy = 640 + Math.sin(angR) * radR * 82;
    const len = 14 + rng() * 14;
    const ang = Math.PI * 0.5 + (sx - 512) * 0.002 + (rng() - 0.5) * 0.25;
    c.drawSoftFurTuft(
      [sx, sy],
      [sx + Math.cos(ang) * len * 0.5, sy + Math.sin(ang) * len * 0.5],
      [sx + Math.cos(ang) * len, sy + Math.sin(ang) * len],
      5.5,
      2.0,
      creamLight,
      creamShadow,
      0.55,
      10
    );
  }

  // Front legs seamlessly blended into shoulders
  c.drawShadedEllipse(422, 745, 48, 96, 0.08, furBase, furLight, furShadow, 1, 10);
  c.drawShadedEllipse(602, 745, 48, 96, -0.08, furBase, furLight, furShadow, 1, 10);

  // Cute plump front paws with sculpted rounded toes!
  const drawPaw = (px: number, py: number, side: number) => {
    c.drawShadedEllipse(px, py, 54, 34, side * 0.05, creamBase, creamLight, creamShadow, 1, 6);
    // 3 sculpted rounded toes
    c.drawShadedEllipse(px - 26, py + 6, 17, 15, 0.1, creamBase, creamLight, creamShadow, 1, 3);
    c.drawShadedEllipse(px, py + 9, 18, 16, 0, creamBase, creamLight, creamShadow, 1, 3);
    c.drawShadedEllipse(px + 26, py + 6, 17, 15, -0.1, creamBase, creamLight, creamShadow, 1, 3);
    // Soft curved toe creases
    c.drawCrispCurve([px - 15, py + 7], [px - 16, py + 15], [px - 13, py + 21], 1.4, [0.76, 0.64, 0.52], 0.48);
    c.drawCrispCurve([px + 15, py + 7], [px + 16, py + 15], [px + 13, py + 21], 1.4, [0.76, 0.64, 0.52], 0.48);
  };
  drawPaw(422, 845, 1);
  drawPaw(602, 845, -1);

  // 4. Snug coral-red collar tucked cleanly around the neck + shiny gold heart tag
  c.drawCrispCurve([436, 566], [512, 602], [588, 566], 13, [0.46, 0.28, 0.15], 0.28);
  c.drawCrispCurve([434, 558], [512, 595], [590, 558], 12, [0.88, 0.26, 0.3], 1.0);
  c.drawCrispCurve([438, 554], [512, 590], [586, 554], 4.2, [0.98, 0.56, 0.56], 0.48);
  // Gold ring & heart tag
  c.drawSoftCircle(512, 594, 7.5, [0.96, 0.78, 0.24], 1.0, 0.2);
  c.drawSoftCircle(512, 594, 3.5, [0.85, 0.26, 0.3], 1.0, 0.2);
  c.drawHeart(512, 620, 19, [0.96, 0.78, 0.24], [1.0, 0.94, 0.58], [0.74, 0.54, 0.12]);
  c.drawSoftCircle(505, 612, 5.0, [1.0, 0.98, 0.85], 0.75, 0.6, true);

  // 5. Head (larger, tilted ~5 deg, overlapping neck/collar naturally!)
  const tilt = -0.075;
  const hx = 512;
  const hy = 376;

  const rotH = (dx: number, dy: number): [number, number] => [
    hx + dx * Math.cos(tilt) - dy * Math.sin(tilt),
    hy + dx * Math.sin(tilt) + dy * Math.cos(tilt),
  ];

  // Floppy ears with natural attachment & soft wavy silhouette
  const [leX, leY] = rotH(-196, 52);
  const [reX, reY] = rotH(196, 52);
  c.drawShadedEllipse(leX, leY, 78, 152, 0.26 + tilt, earBase, earLight, earShadow, 1, 11);
  c.drawShadedEllipse(reX, reY, 78, 152, -0.26 + tilt, earBase, earLight, earShadow, 1, 11);

  // Ear upper fold & warm sheen
  const [lehX, lehY] = rotH(-204, 24);
  const [rehX, rehY] = rotH(204, 24);
  c.drawShadedEllipse(lehX, lehY, 46, 98, 0.26 + tilt, earLight, furLight, earBase, 0.55, 16);
  c.drawShadedEllipse(rehX, rehY, 46, 98, -0.26 + tilt, earLight, furLight, earBase, 0.55, 16);

  // Soft fluffy ear fur waves (blended smoothly)
  for (const side of [-1, 1]) {
    for (let i = 0; i < 110; i++) {
      const dx = side * (162 + (rng() - 0.3) * 66);
      const dy = -20 + rng() * 185;
      const [sx, sy] = rotH(dx, dy);
      const ang = Math.PI * 0.5 + side * -0.22 + (rng() - 0.5) * 0.25 + tilt;
      const len = 18 + rng() * 18;
      const col = rng() > 0.45 ? earLight : earBase;
      c.drawSoftFurTuft(
        [sx, sy],
        [sx + Math.cos(ang) * len * 0.5, sy + Math.sin(ang) * len * 0.5],
        [sx + Math.cos(ang) * len, sy + Math.sin(ang) * len],
        6.5,
        2.5,
        col,
        earShadow,
        0.55,
        10
      );
    }
  }

  // Main cranium & fluffy cheeks
  const [crX, crY] = rotH(0, -18);
  c.drawShadedEllipse(crX, crY, 198, 180, tilt, furBase, furLight, furShadow, 1, 10);
  const [lcX, lcY] = rotH(-94, 52);
  const [rcX, rcY] = rotH(94, 52);
  c.drawShadedEllipse(lcX, lcY, 114, 94, tilt, furBase, furLight, furShadow, 1, 12);
  c.drawShadedEllipse(rcX, rcY, 114, 94, tilt, furBase, furLight, furShadow, 1, 12);

  // Subtle cute cowlick tufts on top of the crown (organic & playful!)
  const [t1x, t1y] = rotH(-12, -196);
  const [t2x, t2y] = rotH(8, -198);
  const [t3x, t3y] = rotH(26, -190);
  c.drawSoftFurTuft([t1x, t1y + 18], [t1x - 10, t1y], [t1x - 18, t1y - 12], 12, 2.5, furBase, furLight, 0.95, 12);
  c.drawSoftFurTuft([t2x, t2y + 18], [t2x + 4, t2y - 4], [t2x + 12, t2y - 18], 13, 2.5, furLight, creamLight, 0.95, 12);
  c.drawSoftFurTuft([t3x, t3y + 16], [t3x + 14, t3y], [t3x + 24, t3y - 6], 11, 2.0, furBase, furLight, 0.9, 12);

  // Cute cream blaze between the eyes
  const [blX, blY] = rotH(0, -48);
  c.drawShadedEllipse(blX, blY, 32, 80, tilt, creamBase, creamLight, creamShadow, 0.88, 22);

  // Expressive cream eyebrow spots
  const [lbX, lbY] = rotH(-78, -84);
  const [rbX, rbY] = rotH(78, -84);
  c.drawShadedEllipse(lbX, lbY, 28, 16, -0.25 + tilt, creamBase, creamLight, furLight, 0.92, 10);
  c.drawShadedEllipse(rbX, rbY, 28, 16, 0.25 + tilt, creamBase, creamLight, furLight, 0.92, 10);

  // Soft painterly fur dabs across forehead & cheeks (subtle, plush, never scratchy)
  for (let i = 0; i < 360; i++) {
    const a = rng() * Math.PI * 2;
    const rad = Math.sqrt(rng()) * 172;
    const dx = Math.cos(a) * rad * 1.05;
    const dy = Math.sin(a) * rad * 0.9 + 6;
    if (Math.hypot(dx - -80, dy - -14) < 58 || Math.hypot(dx - 80, dy - -14) < 58) continue;
    if (Math.hypot(dx, dy - 68) < 62) continue;

    const [sx, sy] = rotH(dx, dy);
    const outAngle = Math.atan2(dy + 20, dx) + (rng() - 0.5) * 0.35 + tilt;
    const len = 14 + rng() * 14;
    const mx = sx + Math.cos(outAngle) * len * 0.5;
    const my = sy + Math.sin(outAngle) * len * 0.5;
    const ex = sx + Math.cos(outAngle) * len;
    const ey = sy + Math.sin(outAngle) * len;
    const isLight = rng() > 0.45;
    c.drawSoftFurTuft([sx, sy], [mx, my], [ex, ey], 6.0, 2.2, isLight ? furLight : furBase, isLight ? furBase : furShadow, 0.45, 8);
  }

  // Fluffy cream muzzle & chin
  const [mzX, mzY] = rotH(0, 68);
  c.drawShadedEllipse(mzX, mzY, 96, 72, tilt, creamBase, creamLight, creamShadow, 1, 14);
  const [lmzX, lmzY] = rotH(-36, 62);
  const [rmzX, rmzY] = rotH(36, 62);
  c.drawShadedEllipse(lmzX, lmzY, 48, 38, tilt, creamLight, creamLight, creamShadow, 0.88, 10);
  c.drawShadedEllipse(rmzX, rmzY, 48, 38, tilt, creamLight, creamLight, creamShadow, 0.88, 10);

  // Rosy warm blush on cheeks
  const [lblX, lblY] = rotH(-114, 46);
  const [rblX, rblY] = rotH(114, 46);
  c.drawSoftCircle(lblX, lblY, 38, [0.98, 0.62, 0.58], 0.26, 0.88);
  c.drawSoftCircle(rblX, rblY, 38, [0.98, 0.62, 0.58], 0.26, 0.88);

  // 6. Big, soulful, glossy puppy eyes!
  const drawEye = (exOffset: number, eyOffset: number) => {
    const [ex, ey] = rotH(exOffset, eyOffset);
    c.drawSoftCircle(ex, ey + 3, 58, [0.46, 0.27, 0.14], 0.34, 0.68);
    c.drawSoftCircle(ex, ey, 48, [0.09, 0.05, 0.04], 1.0, 0.08);
    c.drawShadedEllipse(ex, ey, 44, 45, tilt, [0.33, 0.16, 0.08], [0.58, 0.34, 0.15], [0.14, 0.07, 0.04], 1, 2, [0.4, 0.7]);
    c.drawSoftCircle(ex + 3, ey + 17, 24, [0.68, 0.42, 0.18], 0.48, 0.75, true);
    c.drawSoftCircle(ex, ey - 1, 28, [0.03, 0.02, 0.02], 0.96, 0.12);
    c.drawShadedEllipse(ex - 15, ey - 16, 13.5, 10.5, -0.45, [1, 1, 1], [1, 1, 1], [0.92, 0.96, 1.0], 0.98, 1.8);
    c.drawSoftCircle(ex + 16, ey + 14, 6.2, [1, 1, 1], 0.92, 0.35, true);
    c.drawSoftCircle(ex - 4, ey - 23, 3.5, [1, 1, 1], 0.8, 0.4, true);
  };

  drawEye(-80, -14);
  drawEye(80, -14);

  // 7. Shiny button nose, ":3" smile & tiny pink tongue
  const [nx, ny] = rotH(0, 44);
  c.drawShadedEllipse(nx, ny - 15, 20, 13, tilt, creamLight, creamLight, creamBase, 0.6, 8);
  c.drawShadedEllipse(nx, ny, 30, 21, tilt, [0.16, 0.1, 0.09], [0.28, 0.19, 0.17], [0.07, 0.04, 0.04], 1, 2.5);
  c.drawShadedEllipse(nx - 9, ny + 4, 13, 12, tilt, [0.14, 0.09, 0.08], [0.22, 0.15, 0.14], [0.06, 0.04, 0.04], 1, 2);
  c.drawShadedEllipse(nx + 9, ny + 4, 13, 12, tilt, [0.14, 0.09, 0.08], [0.22, 0.15, 0.14], [0.06, 0.04, 0.04], 1, 2);
  c.drawShadedEllipse(nx - 7, ny - 8, 10, 5, -0.15 + tilt, [0.95, 0.92, 0.95], [1, 1, 1], [0.7, 0.7, 0.75], 0.78, 1.8);

  const [tx, ty] = rotH(0, 94);
  c.drawShadedEllipse(tx, ty, 19, 22, tilt, [0.96, 0.5, 0.56], [1.0, 0.72, 0.76], [0.82, 0.34, 0.42], 1, 2.5);
  c.drawCrispCurve(rotH(0, 81), rotH(0, 90), rotH(0, 101), 1.5, [0.78, 0.32, 0.38], 0.55);

  c.drawCrispCurve(rotH(0, 62), rotH(0, 72), rotH(0, 79), 2.5, [0.22, 0.13, 0.1], 0.9);
  c.drawCrispCurve(rotH(-38, 72), rotH(-18, 95), rotH(0, 79), 2.6, [0.22, 0.13, 0.1], 0.92);
  c.drawCrispCurve(rotH(0, 79), rotH(18, 95), rotH(38, 72), 2.6, [0.22, 0.13, 0.1], 0.92);

  for (const side of [-1, 1]) {
    for (const [wx, wy] of [
      [side * 42, 62],
      [side * 54, 69],
      [side * 40, 75],
    ]) {
      const [px, py] = rotH(wx, wy);
      c.drawSoftCircle(px, py, 2.6, [0.58, 0.44, 0.34], 0.5, 0.4);
    }
  }

  // 8. Soft foreground grass blades & daisies
  for (let i = 0; i < 130; i++) {
    const gx = 80 + rng() * 864;
    const gy = 855 + rng() * 115;
    if (gx > 350 && gx < 675 && gy < 888) continue;
    const lean = (rng() - 0.5) * 32;
    const gh = 26 + rng() * 38;
    const gCol: RGB = rng() > 0.45 ? [0.48, 0.74, 0.34] : [0.6, 0.84, 0.44];
    c.drawSoftFurTuft([gx, gy], [gx + lean * 0.4, gy - gh * 0.6], [gx + lean, gy - gh], 4.8, 1.4, [0.26, 0.48, 0.18], gCol, 1.0, 12);
  }

  const drawDaisy = (dx: number, dy: number, scale: number) => {
    for (let p = 0; p < 7; p++) {
      const ang = (p / 7) * Math.PI * 2 + 0.2;
      c.drawShadedEllipse(
        dx + Math.cos(ang) * 11 * scale,
        dy + Math.sin(ang) * 11 * scale,
        9 * scale,
        5 * scale,
        ang,
        [0.99, 0.99, 0.97],
        [1, 1, 1],
        [0.88, 0.88, 0.92],
        0.95,
        1.5
      );
    }
    c.drawSoftCircle(dx, dy, 6.5 * scale, [0.98, 0.82, 0.22], 1.0, 0.3);
  };
  drawDaisy(190, 888, 1.25);
  drawDaisy(242, 922, 0.9);
  drawDaisy(818, 882, 1.2);
  drawDaisy(768, 918, 0.85);

  // Warm golden-hour rim light on top of head
  c.drawSoftCircle(468, 195, 130, [1.0, 0.95, 0.76], 0.14, 0.85, true);

  return c;
}

function main() {
  const outPath = process.env.ENTRY_OUT || '/output/entry.png';
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const canvas = drawCutePuppy();
  const png = encodePngRGB(canvas);
  fs.writeFileSync(outPath, png);
  console.log(`Wrote ${png.length} bytes to ${outPath}`);
}

main();
