import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

const WIDTH = 1024;
const HEIGHT = 1024;

type RGB = [number, number, number];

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

function mixRGB(c1: RGB, c2: RGB, t: number): RGB {
  return [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)];
}

function mulRGB(c1: RGB, c2: RGB, t = 1): RGB {
  return [
    lerp(c1[0], c1[0] * c2[0], t),
    lerp(c1[1], c1[1] * c2[1], t),
    lerp(c1[2], c1[2] * c2[2], t),
  ];
}

// Fast deterministic 2D hash & value noise for paper grain & watercolor blooms
function hash2(ix: number, iy: number): number {
  let h = (ix * 374761393 + iy * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function valueNoise(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);
  return lerp(lerp(a, b, ux), lerp(c, d, ux), uy);
}

function fbm(x: number, y: number, octaves = 3): number {
  let v = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    v += amp * valueNoise(x * freq, y * freq);
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return v / norm;
}

class WatercolorCanvas {
  readonly w: number;
  readonly h: number;
  readonly data: Float32Array;
  readonly paper: Float32Array; // [0..1] cold-press paper height map

  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.data = new Float32Array(w * h * 3);
    this.paper = new Float32Array(w * h);
    this.initPaper();
  }

  private initPaper() {
    const basePaper: RGB = [0.978, 0.956, 0.916];
    for (let y = 0; y < this.h; y++) {
      for (let x = 0; x < this.w; x++) {
        // Cold-press cotton paper: gentle undulation + medium tooth + faint fiber weave
        const macro = fbm(x * 0.008, y * 0.008, 2);
        const tooth = fbm(x * 0.095 + 17.3, y * 0.095 + 31.7, 2);
        const fiberH = valueNoise(x * 0.04, y * 0.28);
        const fiberV = valueNoise(x * 0.28, y * 0.04);
        const hVal = clamp(macro * 0.35 + tooth * 0.45 + (fiberH + fiberV) * 0.1, 0, 1);
        this.paper[y * this.w + x] = hVal;

        const shade = 0.972 + hVal * 0.028;
        const idx = (y * this.w + x) * 3;
        this.data[idx] = clamp(basePaper[0] * shade, 0, 1);
        this.data[idx + 1] = clamp(basePaper[1] * shade, 0, 1);
        this.data[idx + 2] = clamp(basePaper[2] * shade, 0, 1);
      }
    }
  }

  blendPixel(x: number, y: number, r: number, g: number, b: number, a: number) {
    if (x < 0 || x >= this.w || y < 0 || y >= this.h || a <= 0.001) return;
    const idx = (y * this.w + x) * 3;
    const inv = 1 - a;
    this.data[idx] = this.data[idx] * inv + r * a;
    this.data[idx + 1] = this.data[idx + 1] * inv + g * a;
    this.data[idx + 2] = this.data[idx + 2] * inv + b * a;
  }

  // Translucent watercolor glaze: blends pigment while letting paper tooth modulate density
  glazePixel(x: number, y: number, r: number, g: number, b: number, a: number, granulate = 0.28) {
    if (x < 0 || x >= this.w || y < 0 || y >= this.h || a <= 0.001) return;
    const pIdx = y * this.w + x;
    const valley = 1 - this.paper[pIdx]; // deeper in paper valleys
    const effA = clamp(a * (1 - granulate * 0.35 + valley * granulate * 0.65), 0, 1);
    const idx = pIdx * 3;
    // Slight multiply + normal blend for authentic watercolor luminosity
    const mr = this.data[idx] * lerp(1, r, 0.65);
    const mg = this.data[idx + 1] * lerp(1, g, 0.65);
    const mb = this.data[idx + 2] * lerp(1, b, 0.65);
    const nr = lerp(mr, r, 0.55);
    const ng = lerp(mg, g, 0.55);
    const nb = lerp(mb, b, 0.55);
    const inv = 1 - effA;
    this.data[idx] = this.data[idx] * inv + nr * effA;
    this.data[idx + 1] = this.data[idx + 1] * inv + ng * effA;
    this.data[idx + 2] = this.data[idx + 2] * inv + nb * effA;
  }

  addPixel(x: number, y: number, r: number, g: number, b: number, a: number) {
    if (x < 0 || x >= this.w || y < 0 || y >= this.h || a <= 0.001) return;
    const idx = (y * this.w + x) * 3;
    this.data[idx] = Math.min(1, this.data[idx] + r * a);
    this.data[idx + 1] = Math.min(1, this.data[idx + 1] + g * a);
    this.data[idx + 2] = Math.min(1, this.data[idx + 2] + b * a);
  }

  drawSoftCircle(cx: number, cy: number, radius: number, color: RGB, alpha: number, feather = 0.5, additive = false) {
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
        if (additive) this.addPixel(x, y, color[0], color[1], color[2], a);
        else this.blendPixel(x, y, color[0], color[1], color[2], a);
      }
    }
  }

  // Organic watercolor wash with perturbed boundary, wet-edge pigment bloom, and directional lighting
  drawWatercolorWash(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    angleRad: number,
    baseColor: RGB,
    lightColor: RGB,
    shadowColor: RGB,
    alpha = 0.85,
    opts?: {
      featherPx?: number;
      wobbleAmp?: number;
      wobbleFreq?: number;
      seed?: number;
      wetEdge?: number;
      opaque?: boolean;
      lightDir?: [number, number];
    }
  ) {
    const featherPx = opts?.featherPx ?? 4.5;
    const wobbleAmp = opts?.wobbleAmp ?? 0.055;
    const wobbleFreq = opts?.wobbleFreq ?? 4;
    const seed = opts?.seed ?? 1.7;
    const wetEdge = opts?.wetEdge ?? 0.25;
    const opaque = opts?.opaque ?? false;
    const lightDir = opts?.lightDir ?? [-0.52, -0.72];

    const cosA = Math.cos(angleRad);
    const sinA = Math.sin(angleRad);
    const maxR = Math.hypot(rx, ry) * (1 + wobbleAmp * 1.4) + featherPx + 4;
    const x0 = Math.max(0, Math.floor(cx - maxR));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + maxR));
    const y0 = Math.max(0, Math.floor(cy - maxR));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + maxR));
    const minAxis = Math.min(rx, ry);
    const maxAxis = Math.max(rx, ry);

    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const lx = dx * cosA + dy * sinA;
        const ly = -dx * sinA + dy * cosA;
        const nx = lx / rx;
        const ny = ly / ry;
        const rRaw = Math.hypot(nx, ny);
        if (rRaw > 1.25 + wobbleAmp) continue;

        const theta = Math.atan2(ny, nx);
        const wob =
          wobbleAmp *
          (0.6 * Math.sin(theta * wobbleFreq + seed) +
            0.4 * Math.cos(theta * (wobbleFreq + 3) - seed * 1.9));
        const rNorm = rRaw / (1 + wob);
        const edgeDist = (1 - rNorm) * minAxis;
        if (edgeDist < -featherPx) continue;

        const edgeAlpha = clamp(edgeDist / featherPx + 0.5, 0, 1);
        if (edgeAlpha <= 0.001) continue;

        const nz = Math.sqrt(Math.max(0, 1 - Math.min(1, rNorm * rNorm)));
        const dot = (dx / maxAxis) * lightDir[0] + (dy / maxAxis) * lightDir[1] + nz * 0.42;
        let col = baseColor;
        if (dot > 0.12) {
          col = mixRGB(baseColor, lightColor, clamp((dot - 0.12) / 0.85, 0, 1));
        } else if (dot < -0.04) {
          col = mixRGB(baseColor, shadowColor, clamp((-0.04 - dot) / 0.8, 0, 1));
        }

        // Watercolor backrun / wet-edge pigment ring
        const rim = smoothstep(0.76, 0.97, rNorm) * (1 - smoothstep(0.97, 1.03, rNorm));
        if (wetEdge > 0 && rim > 0) {
          col = mixRGB(col, shadowColor, rim * wetEdge);
        }

        const a = alpha * edgeAlpha * (1 + rim * wetEdge * 0.25);
        if (opaque) {
          this.blendPixel(x, y, col[0], col[1], col[2], clamp(a, 0, 1));
        } else {
          this.glazePixel(x, y, col[0], col[1], col[2], clamp(a, 0, 1), 0.24);
        }
      }
    }
  }

  // Crisp anti-aliased tapered Bezier stroke for fur strands and fine ink linework
  drawTaperedCurve(
    p0: [number, number],
    p1: [number, number],
    p2: [number, number],
    w0: number,
    w1: number,
    col0: RGB,
    col1: RGB,
    alpha: number,
    samples = 16,
    paperBreak = 0
  ) {
    const pad = Math.max(w0, w1) + 2;
    const minX = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0]) - pad));
    const maxX = Math.min(this.w - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0]) + pad));
    const minY = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1]) - pad));
    const maxY = Math.min(this.h - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1]) + pad));
    if (minX > maxX || minY > maxY) return;

    const ptsX = new Float32Array(samples + 1);
    const ptsY = new Float32Array(samples + 1);
    for (let i = 0; i <= samples; i++) {
      const t = i / samples;
      const it = 1 - t;
      ptsX[i] = it * it * p0[0] + 2 * it * t * p1[0] + t * t * p2[0];
      ptsY[i] = it * it * p0[1] + 2 * it * t * p1[1] + t * t * p2[1];
    }

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        let bestD2 = 1e9;
        let bestT = 0;
        for (let i = 0; i < samples; i++) {
          const ax = ptsX[i];
          const ay = ptsY[i];
          const bx = ptsX[i + 1];
          const by = ptsY[i + 1];
          const abx = bx - ax;
          const aby = by - ay;
          const ab2 = abx * abx + aby * aby + 1e-6;
          const proj = clamp(((x - ax) * abx + (y - ay) * aby) / ab2, 0, 1);
          const cx = ax + abx * proj;
          const cy = ay + aby * proj;
          const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
          if (d2 < bestD2) {
            bestD2 = d2;
            bestT = (i + proj) / samples;
          }
        }
        const radius = lerp(w0, w1, bestT);
        const d = Math.sqrt(bestD2);
        if (d < radius + 1.0) {
          let cov = clamp(radius + 0.55 - d, 0, 1);
          if (paperBreak > 0) {
            const pVal = this.paper[y * this.w + x];
            cov *= clamp(1 - paperBreak * Math.max(0, pVal - 0.55) * 1.8, 0.25, 1);
          }
          // Soft fade at very start and tip
          const tipFade = smoothstep(0, 0.08, bestT) * (1 - smoothstep(0.88, 1.0, bestT) * 0.45);
          const col = mixRGB(col0, col1, bestT);
          this.blendPixel(x, y, col[0], col[1], col[2], alpha * cov * tipFade);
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

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function encodePngRGB(canvas: WatercolorCanvas): Buffer {
  const { w, h, data } = canvas;
  const rowBytes = w * 3;
  const stride = 1 + rowBytes;
  const raw = Buffer.allocUnsafe(stride * h);
  let prevRow = new Uint8Array(rowBytes);
  let currRow = new Uint8Array(rowBytes);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 3;
      currRow[x * 3] = Math.round(clamp(data[idx], 0, 1) * 255);
      currRow[x * 3 + 1] = Math.round(clamp(data[idx + 1], 0, 1) * 255);
      currRow[x * 3 + 2] = Math.round(clamp(data[idx + 2], 0, 1) * 255);
    }

    const rowOff = y * stride;
    raw[rowOff] = 4; // Paeth filter for compact compression on textured watercolor
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= 3 ? currRow[i - 3] : 0;
      const b = prevRow[i];
      const c = i >= 3 ? prevRow[i - 3] : 0;
      raw[rowOff + 1 + i] = (currRow[i] - paethPredictor(a, b, c)) & 0xff;
    }

    const tmp = prevRow;
    prevRow = currRow;
    currRow = tmp;
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function drawCutePuppy(): WatercolorCanvas {
  const c = new WatercolorCanvas(WIDTH, HEIGHT);
  const rng = createRng(20261206);

  // 1. Dreamy watercolor background washes (warm golden-hour sky + sunlit meadow)
  const skyWash1: RGB = [0.81, 0.91, 0.96];
  const skyWash2: RGB = [0.99, 0.93, 0.78];
  const honeyGlow: RGB = [1.0, 0.95, 0.76];
  const meadowLight: RGB = [0.76, 0.89, 0.56];
  const meadowMid: RGB = [0.53, 0.76, 0.42];
  const meadowDeep: RGB = [0.34, 0.56, 0.28];

  // Soft watercolor washes on the paper (preserving airy paper border glow)
  c.drawWatercolorWash(512, 260, 490, 320, 0.05, skyWash1, honeyGlow, [0.71, 0.84, 0.93], 0.55, {
    featherPx: 85,
    wobbleAmp: 0.07,
    seed: 1.2,
  });
  c.drawWatercolorWash(340, 220, 340, 250, -0.1, skyWash2, honeyGlow, [0.95, 0.86, 0.68], 0.52, {
    featherPx: 75,
    wobbleAmp: 0.08,
    seed: 2.8,
  });
  c.drawWatercolorWash(760, 320, 280, 220, 0.2, [0.85, 0.93, 0.88], honeyGlow, skyWash1, 0.42, {
    featherPx: 70,
    wobbleAmp: 0.07,
    seed: 4.1,
  });

  // Meadow watercolor washes
  c.drawWatercolorWash(512, 830, 560, 260, 0, meadowMid, meadowLight, meadowDeep, 0.72, {
    featherPx: 65,
    wobbleAmp: 0.06,
    seed: 5.4,
    wetEdge: 0.15,
  });
  c.drawWatercolorWash(230, 740, 260, 170, 0.15, meadowLight, [0.88, 0.94, 0.66], meadowMid, 0.48, {
    featherPx: 55,
    wobbleAmp: 0.08,
    seed: 7.1,
  });
  c.drawWatercolorWash(820, 750, 270, 180, -0.15, meadowMid, meadowLight, meadowDeep, 0.48, {
    featherPx: 55,
    wobbleAmp: 0.08,
    seed: 8.3,
  });

  // Soft sunlit bokeh/watercolor blooms in upper background
  for (let i = 0; i < 20; i++) {
    const bx = 90 + rng() * 844;
    const by = 80 + rng() * 440;
    const br = 24 + rng() * 58;
    const col: RGB = rng() > 0.35 ? [1.0, 0.97, 0.86] : [0.89, 0.96, 0.9];
    c.drawSoftCircle(bx, by, br, col, 0.1 + rng() * 0.1, 0.68, true);
  }

  // 2. Cozy sage-and-cream quilted picnic blanket under the puppy
  const blanketCream: RGB = [0.98, 0.95, 0.88];
  const blanketLight: RGB = [1.0, 0.99, 0.96];
  const blanketShadow: RGB = [0.83, 0.79, 0.7];
  const sageStripe: RGB = [0.68, 0.8, 0.68];

  c.drawWatercolorWash(512, 845, 315, 92, -0.02, blanketCream, blanketLight, blanketShadow, 0.94, {
    featherPx: 14,
    wobbleAmp: 0.04,
    wobbleFreq: 5,
    seed: 9.2,
    wetEdge: 0.22,
    opaque: true,
  });
  // Soft woven sage stripes along the blanket
  for (let s = -2; s <= 2; s++) {
    const sx = 512 + s * 96;
    c.drawTaperedCurve(
      [sx - 40, 796],
      [sx, 842],
      [sx + 22, 902],
      7.0,
      9.0,
      sageStripe,
      [0.58, 0.72, 0.59],
      0.32,
      18,
      0.35
    );
  }
  // Subtle stitched hem following the blanket's lower contour
  c.drawTaperedCurve([218, 862], [512, 926], [804, 856], 1.6, 1.6, [0.48, 0.37, 0.28], [0.48, 0.37, 0.28], 0.36, 36, 0.45);

  // Ground contact shadow under puppy & yarn ball
  c.drawWatercolorWash(512, 840, 195, 48, 0, [0.54, 0.48, 0.39], [0.66, 0.6, 0.5], [0.4, 0.35, 0.28], 0.46, {
    featherPx: 24,
    wobbleAmp: 0.04,
  });

  // Puppy watercolor palette (warm golden apricot & cream)
  const furBase: RGB = [0.91, 0.67, 0.39];
  const furLight: RGB = [0.99, 0.86, 0.62];
  const furShadow: RGB = [0.67, 0.42, 0.21];
  const creamBase: RGB = [0.98, 0.94, 0.85];
  const creamLight: RGB = [1.0, 0.99, 0.95];
  const creamShadow: RGB = [0.83, 0.75, 0.62];
  const earBase: RGB = [0.74, 0.45, 0.23];
  const earLight: RGB = [0.9, 0.64, 0.36];
  const earShadow: RGB = [0.46, 0.25, 0.12];
  const inkSepia: RGB = [0.24, 0.14, 0.08];

  // 3. Wagging fluffy tail peeking out on the right
  c.drawWatercolorWash(690, 745, 72, 34, -0.58, furBase, furLight, furShadow, 0.94, {
    featherPx: 8,
    wobbleAmp: 0.08,
    opaque: true,
  });
  c.drawWatercolorWash(740, 708, 38, 28, -0.45, creamBase, creamLight, creamShadow, 0.95, {
    featherPx: 7,
    wobbleAmp: 0.09,
    opaque: true,
  });
  for (let i = 0; i < 85; i++) {
    const t = rng();
    const bx = lerp(655, 765, t) + (rng() - 0.5) * 28;
    const by = lerp(765, 695, t) + (rng() - 0.5) * 26;
    const ang = -0.55 + (rng() - 0.5) * 0.6;
    const len = 16 + rng() * 18;
    const col0 = t > 0.62 ? creamLight : furLight;
    const col1 = t > 0.62 ? creamShadow : furShadow;
    c.drawTaperedCurve([bx, by], [bx + Math.cos(ang) * len * 0.5, by + Math.sin(ang) * len * 0.5], [bx + Math.cos(ang) * len, by + Math.sin(ang) * len], 2.4, 0.4, col0, col1, 0.72, 10);
  }

  // 4. Sitting torso, haunches, chest & shoulders
  c.drawWatercolorWash(392, 748, 98, 82, 0.24, furBase, furLight, furShadow, 0.96, {
    featherPx: 9,
    wobbleAmp: 0.05,
    seed: 2.1,
    opaque: true,
  });
  c.drawWatercolorWash(632, 748, 98, 82, -0.24, furBase, furLight, furShadow, 0.96, {
    featherPx: 9,
    wobbleAmp: 0.05,
    seed: 3.7,
    opaque: true,
  });
  c.drawWatercolorWash(512, 682, 152, 155, 0, furBase, furLight, furShadow, 0.98, {
    featherPx: 10,
    wobbleAmp: 0.04,
    seed: 4.5,
    opaque: true,
  });
  c.drawWatercolorWash(512, 566, 112, 86, 0, furBase, furLight, furShadow, 0.98, {
    featherPx: 10,
    wobbleAmp: 0.04,
    opaque: true,
  });
  // Cream chest bib
  c.drawWatercolorWash(512, 675, 96, 114, 0, creamBase, creamLight, creamShadow, 0.96, {
    featherPx: 14,
    wobbleAmp: 0.06,
    seed: 6.2,
    opaque: true,
  });

  // Plump front legs
  c.drawWatercolorWash(424, 738, 44, 88, 0.08, furBase, furLight, furShadow, 0.98, {
    featherPx: 8,
    wobbleAmp: 0.04,
    opaque: true,
  });
  c.drawWatercolorWash(600, 738, 44, 88, -0.08, furBase, furLight, furShadow, 0.98, {
    featherPx: 8,
    wobbleAmp: 0.04,
    opaque: true,
  });

  // Soft silky fur strands across chest, shoulders, haunches & legs
  for (let i = 0; i < 820; i++) {
    const px = 315 + rng() * 394;
    const py = 560 + rng() * 265;
    const dx = (px - 512) / 195;
    const dy = (py - 705) / 140;
    if (dx * dx + dy * dy > 1.05) continue;
    const inChest = Math.abs(px - 512) < 76 && py < 775;
    const ang = Math.PI * 0.5 + (px - 512) * 0.0022 + (rng() - 0.5) * 0.26;
    const len = 14 + rng() * 14;
    const isLight = rng() > 0.38;
    const col0 = inChest ? creamBase : isLight ? furBase : furShadow;
    const col1 = inChest ? creamLight : isLight ? furLight : furBase;
    const bend = (px - 512) * 0.015;
    c.drawTaperedCurve(
      [px, py],
      [px + Math.cos(ang) * len * 0.5 + bend, py + Math.sin(ang) * len * 0.5],
      [px + Math.cos(ang) * len, py + Math.sin(ang) * len],
      2.4,
      0.5,
      col0,
      col1,
      0.38,
      10
    );
  }

  // Oversized cute puppy paws with sculpted toes & soft sepia ink creases
  const drawPaw = (px: number, py: number, side: number) => {
    c.drawWatercolorWash(px, py, 52, 32, side * 0.06, creamBase, creamLight, creamShadow, 0.98, {
      featherPx: 5,
      wobbleAmp: 0.03,
      opaque: true,
    });
    c.drawWatercolorWash(px - 25, py + 6, 17, 15, 0.1, creamBase, creamLight, creamShadow, 0.98, { featherPx: 3, opaque: true });
    c.drawWatercolorWash(px, py + 9, 18, 16, 0, creamBase, creamLight, creamShadow, 0.98, { featherPx: 3, opaque: true });
    c.drawWatercolorWash(px + 25, py + 6, 17, 15, -0.1, creamBase, creamLight, creamShadow, 0.98, { featherPx: 3, opaque: true });
    c.drawTaperedCurve([px - 14, py + 5], [px - 15, py + 13], [px - 12, py + 21], 1.5, 0.8, inkSepia, creamShadow, 0.58, 10);
    c.drawTaperedCurve([px + 14, py + 5], [px + 15, py + 13], [px + 12, py + 21], 1.5, 0.8, inkSepia, creamShadow, 0.58, 10);
    // Tiny paw fluff strands
    for (let k = 0; k < 28; k++) {
      const a = Math.PI + rng() * Math.PI;
      const sx = px + Math.cos(a) * (34 + rng() * 14);
      const sy = py + Math.sin(a) * (18 + rng() * 8);
      const len = 8 + rng() * 8;
      c.drawTaperedCurve([sx, sy], [sx + Math.cos(a) * len * 0.5, sy + Math.sin(a) * len * 0.5], [sx + Math.cos(a) * len, sy + Math.sin(a) * len], 1.8, 0.3, creamLight, creamShadow, 0.65, 8);
    }
  };
  drawPaw(424, 826, 1);
  drawPaw(600, 826, -1);

  // 5. Charming coral-terracotta polka-dot bandana around the neck
  const bandBase: RGB = [0.89, 0.32, 0.31];
  const bandLight: RGB = [0.97, 0.54, 0.49];
  const bandShadow: RGB = [0.64, 0.18, 0.19];

  // Bandana triangle bib + neck wrap
  for (let y = 550; y <= 658; y++) {
    const t = (y - 550) / 108;
    const halfW = lerp(92, 6, Math.pow(t, 0.85));
    const yTop = 552 + 26 * (1 - t);
    for (let x = Math.floor(512 - halfW); x <= Math.ceil(512 + halfW); x++) {
      const nx = (x - 512) / Math.max(1, halfW);
      if (y < yTop - 14 * (1 - nx * nx)) continue;
      const fold = 0.08 * Math.sin(nx * 9.0 + t * 3.0);
      const shade = clamp(0.5 - nx * 0.25 - t * 0.2 + fold, 0, 1);
      let col = shade > 0.5 ? mixRGB(bandBase, bandLight, (shade - 0.5) * 2) : mixRGB(bandShadow, bandBase, shade * 2);
      // Cream polka dots!
      const gx = (x - 512) / 24;
      const gy = (y - 555) / 22;
      const cellX = Math.round(gx);
      const cellY = Math.round(gy);
      const dDot = Math.hypot((gx - cellX) * 24, (gy - cellY) * 22);
      if (dDot < 5.2 && ((cellX + cellY) & 1) === 0) {
        const dotA = smoothstep(5.2, 3.6, dDot);
        col = mixRGB(col, creamLight, dotA * 0.9);
      }
      c.blendPixel(x, y, col[0], col[1], col[2], 0.96);
    }
  }
  // Bandana collar band + crisp V-bib ink outline + cute side knot
  c.drawTaperedCurve([418, 548], [512, 592], [606, 548], 13, 13, bandBase, bandShadow, 0.95, 28);
  c.drawTaperedCurve([422, 544], [512, 586], [602, 544], 4.5, 4.5, bandLight, bandBase, 0.55, 24);
  c.drawTaperedCurve([422, 562], [462, 618], [512, 658], 1.7, 1.5, inkSepia, inkSepia, 0.52, 20, 0.25);
  c.drawTaperedCurve([602, 562], [562, 618], [512, 658], 1.7, 1.5, inkSepia, inkSepia, 0.52, 20, 0.25);
  // Small bandana knot peeking on the right side of neck
  c.drawWatercolorWash(604, 558, 12, 10, 0.3, bandBase, bandLight, bandShadow, 0.96, { featherPx: 2, opaque: true });
  c.drawTaperedCurve([608, 560], [626, 578], [634, 598], 7.0, 2.5, bandBase, bandShadow, 0.92, 12);

  // 6. Head (tilted ~7 degrees for maximum puppy charm!)
  const tilt = -0.11;
  const hx = 512;
  const hy = 372;
  const rotH = (dx: number, dy: number): [number, number] => [
    hx + dx * Math.cos(tilt) - dy * Math.sin(tilt),
    hy + dx * Math.sin(tilt) + dy * Math.cos(tilt),
  ];

  // Floppy velvety ears with watercolor washes + cascading fur strands
  const [leX, leY] = rotH(-192, 48);
  const [reX, reY] = rotH(192, 48);
  c.drawWatercolorWash(leX, leY, 74, 148, 0.28 + tilt, earBase, earLight, earShadow, 0.98, {
    featherPx: 8,
    wobbleAmp: 0.06,
    seed: 1.4,
    opaque: true,
  });
  c.drawWatercolorWash(reX, reY, 74, 148, -0.28 + tilt, earBase, earLight, earShadow, 0.98, {
    featherPx: 8,
    wobbleAmp: 0.06,
    seed: 3.1,
    opaque: true,
  });

  // Silky wavy ear fur strands following the rotated ear ellipse contour
  for (const side of [-1, 1]) {
    const earAngle = side * -0.28;
    const cosE = Math.cos(earAngle);
    const sinE = Math.sin(earAngle);
    for (let i = 0; i < 340; i++) {
      const a = rng() * Math.PI * 2;
      const rad = Math.pow(rng(), 0.55);
      const lx = Math.cos(a) * rad * 72;
      const ly = Math.sin(a) * rad * 144;
      const dx = side * 192 + (lx * cosE - ly * sinE);
      const dy = 48 + (lx * sinE + ly * cosE);
      const [sx, sy] = rotH(dx, dy);
      const wave = Math.sin(ly * 0.04) * 0.18 * side;
      const ang = Math.PI * 0.5 - side * 0.22 + wave + (rng() - 0.5) * 0.2 + tilt;
      const len = 18 + rng() * 18;
      const isLight = rng() > 0.42;
      const col0 = isLight ? earBase : earShadow;
      const col1 = isLight ? earLight : earBase;
      c.drawTaperedCurve(
        [sx, sy],
        [sx + Math.cos(ang) * len * 0.5 + side * 3, sy + Math.sin(ang) * len * 0.5],
        [sx + Math.cos(ang) * len, sy + Math.sin(ang) * len],
        2.6,
        0.5,
        col0,
        col1,
        0.42,
        10
      );
    }
  }

  // Cranium & fluffy cheeks
  const [crX, crY] = rotH(0, -16);
  c.drawWatercolorWash(crX, crY, 192, 174, tilt, furBase, furLight, furShadow, 0.99, {
    featherPx: 8,
    wobbleAmp: 0.04,
    seed: 5.1,
    opaque: true,
  });
  const [lcX, lcY] = rotH(-94, 52);
  const [rcX, rcY] = rotH(94, 52);
  c.drawWatercolorWash(lcX, lcY, 110, 90, tilt, furBase, furLight, furShadow, 0.96, {
    featherPx: 10,
    wobbleAmp: 0.05,
    opaque: true,
  });
  c.drawWatercolorWash(rcX, rcY, 110, 90, tilt, furBase, furLight, furShadow, 0.96, {
    featherPx: 10,
    wobbleAmp: 0.05,
    opaque: true,
  });

  // Cream blaze & expressive eyebrow spots
  const [blX, blY] = rotH(0, -48);
  c.drawWatercolorWash(blX, blY, 30, 76, tilt, creamBase, creamLight, creamShadow, 0.88, {
    featherPx: 18,
    wobbleAmp: 0.08,
    opaque: true,
  });
  const [lbX, lbY] = rotH(-76, -86);
  const [rbX, rbY] = rotH(76, -86);
  c.drawWatercolorWash(lbX, lbY, 26, 15, -0.25 + tilt, creamBase, creamLight, furLight, 0.9, { featherPx: 8, opaque: true });
  c.drawWatercolorWash(rbX, rbY, 26, 15, 0.25 + tilt, creamBase, creamLight, furLight, 0.9, { featherPx: 8, opaque: true });

  // Soft silky flow-field fur strands across crown, forehead, and cheeks
  for (let i = 0; i < 1350; i++) {
    const a = rng() * Math.PI * 2;
    const rad = Math.pow(rng(), 0.58) * 188;
    const dx = Math.cos(a) * rad * 1.05;
    const dy = Math.sin(a) * rad * 0.9 + 4;
    if (Math.hypot(dx - -78, dy - -14) < 54 || Math.hypot(dx - 78, dy - -14) < 54) continue;
    if (Math.hypot(dx, dy - 66) < 62) continue;

    const [sx, sy] = rotH(dx, dy);
    // Gentle downward-and-outward silky flow around the cheeks rather than spiky radial quills
    const flowX = dx * 0.75;
    const flowY = dy < -40 ? dy * 0.5 - 20 : Math.abs(dx) * 0.35 + 45;
    const outAngle = Math.atan2(flowY, flowX) + (rng() - 0.5) * 0.28 + tilt;
    const len = 13 + rng() * 14;
    const isBlaze = Math.abs(dx) < 28 && dy < 20;
    const isLight = rng() > 0.35;
    const col0 = isBlaze ? creamBase : isLight ? furBase : furShadow;
    const col1 = isBlaze ? creamLight : isLight ? furLight : furBase;
    c.drawTaperedCurve(
      [sx, sy],
      [sx + Math.cos(outAngle) * len * 0.5, sy + Math.sin(outAngle) * len * 0.5 + 2],
      [sx + Math.cos(outAngle) * len, sy + Math.sin(outAngle) * len],
      2.3,
      0.55,
      col0,
      col1,
      0.38,
      10
    );
  }

  // Playful crown cowlick tufts
  const [t1x, t1y] = rotH(-10, -186);
  const [t2x, t2y] = rotH(8, -188);
  const [t3x, t3y] = rotH(26, -180);
  c.drawTaperedCurve([t1x, t1y + 12], [t1x - 10, t1y - 4], [t1x - 20, t1y - 16], 5.5, 0.5, furBase, furLight, 0.92, 12);
  c.drawTaperedCurve([t2x, t2y + 12], [t2x + 4, t2y - 8], [t2x + 12, t2y - 22], 6.0, 0.5, furLight, creamLight, 0.92, 12);
  c.drawTaperedCurve([t3x, t3y + 10], [t3x + 12, t3y - 2], [t3x + 24, t3y - 10], 4.8, 0.5, furBase, furLight, 0.88, 12);

  // Cream muzzle & rosy blush
  const [mzX, mzY] = rotH(0, 68);
  c.drawWatercolorWash(mzX, mzY, 92, 68, tilt, creamBase, creamLight, creamShadow, 0.98, { featherPx: 12, opaque: true });
  const [lmzX, lmzY] = rotH(-35, 62);
  const [rmzX, rmzY] = rotH(35, 62);
  c.drawWatercolorWash(lmzX, lmzY, 45, 36, tilt, creamLight, creamLight, creamShadow, 0.9, { featherPx: 9, opaque: true });
  c.drawWatercolorWash(rmzX, rmzY, 45, 36, tilt, creamLight, creamLight, creamShadow, 0.9, { featherPx: 9, opaque: true });

  const [lblX, lblY] = rotH(-114, 46);
  const [rblX, rblY] = rotH(114, 46);
  c.drawSoftCircle(lblX, lblY, 36, [0.98, 0.58, 0.54], 0.25, 0.88);
  c.drawSoftCircle(rblX, rblY, 36, [0.98, 0.58, 0.54], 0.25, 0.88);

  // 7. Deep soulful glossy puppy eyes (upper-lid cast shadow, radial iris fibers, dual catchlights!)
  const drawSoulfulEye = (exOffset: number, eyOffset: number, side: number) => {
    const [ex, ey] = rotH(exOffset, eyOffset);
    // Warm socket shadow
    c.drawSoftCircle(ex, ey + 3, 56, [0.46, 0.26, 0.13], 0.34, 0.65);

    const eyeR = 46;
    const x0 = Math.max(0, Math.floor(ex - eyeR - 4));
    const x1 = Math.min(WIDTH - 1, Math.ceil(ex + eyeR + 4));
    const y0 = Math.max(0, Math.floor(ey - eyeR - 4));
    const y1 = Math.min(HEIGHT - 1, Math.ceil(ey + eyeR + 4));

    for (let y = y0; y <= y1; y++) {
      const dy = y - ey;
      for (let x = x0; x <= x1; x++) {
        const dx = x - ex;
        const d = Math.hypot(dx, dy);
        if (d > eyeR + 1.5) continue;

        const edgeA = clamp(eyeR + 0.6 - d, 0, 1);
        const angle = Math.atan2(dy, dx);
        const rNorm = d / eyeR;

        // Radial iris fibers
        const fiber =
          0.5 +
          0.5 *
            Math.sin(angle * 28 + Math.sin(angle * 7) * 1.5) *
            Math.cos(angle * 17 + rNorm * 4);
        let col: RGB = [0.24, 0.11, 0.05];
        if (rNorm < 0.56) {
          // Deep glossy pupil
          const pEdge = smoothstep(0.5, 0.56, rNorm);
          col = mixRGB([0.03, 0.02, 0.02], [0.22, 0.1, 0.04], pEdge);
        } else if (rNorm < 0.92) {
          // Rich chestnut-amber iris with radial fibers & lower warm bounce glow
          const baseIris: RGB = [0.36, 0.17, 0.07];
          const warmAmber: RGB = [0.68, 0.39, 0.15];
          const lowerGlow = clamp((dy / eyeR + 0.1) * 0.9, 0, 1) * (1 - Math.abs(dx / eyeR) * 0.5);
          col = mixRGB(baseIris, warmAmber, clamp(fiber * 0.45 + lowerGlow * 0.6, 0, 1));
        } else {
          // Crisp dark limbal ring
          col = [0.08, 0.04, 0.03];
        }

        // Upper-lid cast shadow (top ~28% of eye)
        const lidY = -eyeR * 0.36 + (dx * dx) / (eyeR * 3.2);
        if (dy < lidY) {
          const sh = smoothstep(lidY, lidY - 16, dy);
          col = mixRGB(col, [0.04, 0.02, 0.02], sh * 0.62);
        }

        c.blendPixel(x, y, col[0], col[1], col[2], edgeA);
      }
    }

    // Dual curved catchlights + micro-sparkle
    c.drawWatercolorWash(ex - 14, ey - 15, 13, 9.5, -0.45, [1, 1, 1], [1, 1, 1], [0.9, 0.95, 1.0], 0.98, {
      featherPx: 1.8,
      wobbleAmp: 0.02,
      opaque: true,
    });
    c.drawSoftCircle(ex + 16, ey + 15, 6.0, [1, 1, 1], 0.92, 0.32, true);
    c.drawSoftCircle(ex - 3, ey - 22, 3.2, [1, 1, 1], 0.8, 0.35, true);

    // Crisp sepia-ink upper lash line + delicate outer lash flick
    c.drawTaperedCurve(
      [ex - eyeR * 0.95, ey - 8],
      [ex, ey - eyeR * 1.08],
      [ex + eyeR * 0.95, ey - 8],
      2.6,
      2.6,
      inkSepia,
      inkSepia,
      0.85,
      22
    );
    const lx0 = ex + side * eyeR * 0.88;
    const ly0 = ey - 10;
    c.drawTaperedCurve([lx0, ly0], [lx0 + side * 8, ly0 - 5], [lx0 + side * 14, ly0 - 11], 2.2, 0.4, inkSepia, inkSepia, 0.78, 10);
  };

  drawSoulfulEye(-78, -14, -1);
  drawSoulfulEye(78, -14, 1);

  // 8. Shiny button nose, ":3" ink smile & cute pink tongue
  const [nx, ny] = rotH(0, 44);
  c.drawWatercolorWash(nx, ny, 28, 20, tilt, [0.16, 0.1, 0.09], [0.29, 0.2, 0.18], [0.06, 0.04, 0.04], 1.0, {
    featherPx: 2.2,
    wobbleAmp: 0.03,
    opaque: true,
  });
  c.drawWatercolorWash(nx - 7, ny - 7, 9, 4.5, -0.15 + tilt, [0.95, 0.93, 0.96], [1, 1, 1], [0.78, 0.78, 0.84], 0.8, {
    featherPx: 1.5,
    opaque: true,
  });

  const [tx, ty] = rotH(0, 92);
  c.drawWatercolorWash(tx, ty, 18, 21, tilt, [0.96, 0.49, 0.55], [1.0, 0.72, 0.76], [0.8, 0.32, 0.4], 0.98, {
    featherPx: 2.2,
    opaque: true,
  });
  c.drawTaperedCurve(rotH(0, 80), rotH(0, 89), rotH(0, 99), 1.4, 0.8, [0.72, 0.28, 0.34], [0.72, 0.28, 0.34], 0.55, 10);
  c.drawTaperedCurve(rotH(0, 62), rotH(0, 71), rotH(0, 78), 2.3, 2.0, inkSepia, inkSepia, 0.9, 12);
  c.drawTaperedCurve(rotH(-36, 71), rotH(-18, 93), rotH(0, 78), 2.4, 2.0, inkSepia, inkSepia, 0.92, 16);
  c.drawTaperedCurve(rotH(0, 78), rotH(18, 93), rotH(36, 71), 2.0, 2.4, inkSepia, inkSepia, 0.92, 16);

  // 9. Cozy yarn ball prop resting by the puppy's left paw + trailing curled yarn
  const yx = 248;
  const yy = 838;
  const yr = 48;
  c.drawSoftCircle(yx + 8, yy + 36, 44, [0.45, 0.38, 0.3], 0.35, 0.75);
  c.drawWatercolorWash(yx, yy, yr, yr, 0, [0.49, 0.74, 0.86], [0.74, 0.9, 0.97], [0.28, 0.5, 0.65], 0.98, {
    featherPx: 3,
    wobbleAmp: 0.02,
    opaque: true,
  });
  for (let w = 0; w < 11; w++) {
    const a = (w / 11) * Math.PI;
    const p0: [number, number] = [yx + Math.cos(a) * (yr - 4), yy + Math.sin(a) * (yr - 4)];
    const p2: [number, number] = [yx - Math.cos(a) * (yr - 4), yy - Math.sin(a) * (yr - 4)];
    const p1: [number, number] = [yx + Math.sin(a) * 18, yy - Math.cos(a) * 18];
    c.drawTaperedCurve(p0, p1, p2, 1.8, 1.8, [0.25, 0.45, 0.58], [0.78, 0.92, 0.98], 0.55, 16);
  }
  c.drawTaperedCurve([yx + 44, yy + 18], [yx + 92, yy + 48], [yx + 128, yy + 32], 2.2, 1.6, [0.38, 0.62, 0.76], [0.28, 0.5, 0.64], 0.85, 18);

  // 10. Soft curved watercolor grass blades, daisies & 4-wing golden butterfly
  for (let i = 0; i < 150; i++) {
    const gx = 75 + rng() * 874;
    const gy = 865 + rng() * 115;
    if (gx > 280 && gx < 740 && gy < 928) continue;
    const lean = (rng() - 0.5) * 44;
    const gh = 24 + rng() * 38;
    const gCol: RGB = rng() > 0.45 ? [0.48, 0.74, 0.34] : [0.64, 0.86, 0.46];
    c.drawTaperedCurve([gx, gy], [gx + lean * 0.25, gy - gh * 0.65], [gx + lean, gy - gh], 2.5, 0.35, [0.26, 0.48, 0.18], gCol, 0.72, 12);
  }

  const drawDaisy = (dx: number, dy: number, scale: number) => {
    for (let p = 0; p < 8; p++) {
      const ang = (p / 8) * Math.PI * 2 + 0.15;
      c.drawWatercolorWash(
        dx + Math.cos(ang) * 12 * scale,
        dy + Math.sin(ang) * 12 * scale,
        9.5 * scale,
        5.2 * scale,
        ang,
        [0.99, 0.98, 0.95],
        [1, 1, 1],
        [0.85, 0.86, 0.9],
        0.96,
        { featherPx: 1.5, wobbleAmp: 0.04, opaque: true }
      );
    }
    c.drawSoftCircle(dx, dy, 6.5 * scale, [0.98, 0.8, 0.2], 1.0, 0.25);
  };
  drawDaisy(165, 882, 1.25);
  drawDaisy(215, 922, 0.9);
  drawDaisy(825, 875, 1.25);
  drawDaisy(776, 916, 0.9);
  drawDaisy(870, 912, 0.8);

  // Delicate 4-wing warm-gold butterfly in upper right
  const bfx = 795;
  const bfy = 205;
  // Upper forewings
  c.drawWatercolorWash(bfx - 14, bfy - 8, 16, 11, -0.55, [0.99, 0.78, 0.32], [1, 0.94, 0.62], [0.85, 0.5, 0.16], 0.92, {
    featherPx: 2,
    opaque: true,
  });
  c.drawWatercolorWash(bfx + 14, bfy - 6, 15, 10, 0.55, [0.99, 0.78, 0.32], [1, 0.94, 0.62], [0.85, 0.5, 0.16], 0.92, {
    featherPx: 2,
    opaque: true,
  });
  // Lower hindwings
  c.drawWatercolorWash(bfx - 9, bfy + 7, 10, 8, -0.2, [0.98, 0.72, 0.28], [1, 0.9, 0.55], [0.82, 0.45, 0.15], 0.9, {
    featherPx: 2,
    opaque: true,
  });
  c.drawWatercolorWash(bfx + 9, bfy + 8, 10, 8, 0.2, [0.98, 0.72, 0.28], [1, 0.9, 0.55], [0.82, 0.45, 0.15], 0.9, {
    featherPx: 2,
    opaque: true,
  });
  // Body & tiny antennae
  c.drawTaperedCurve([bfx, bfy - 8], [bfx, bfy + 2], [bfx, bfy + 12], 2.0, 1.2, inkSepia, inkSepia, 0.88, 8);
  c.drawTaperedCurve([bfx - 1, bfy - 8], [bfx - 6, bfy - 16], [bfx - 10, bfy - 19], 0.9, 0.4, inkSepia, inkSepia, 0.75, 8);
  c.drawTaperedCurve([bfx + 1, bfy - 8], [bfx + 6, bfy - 16], [bfx + 10, bfy - 19], 0.9, 0.4, inkSepia, inkSepia, 0.75, 8);

  // Subtle warm golden-hour rim glow on top of head
  c.drawSoftCircle(468, 195, 145, [1.0, 0.95, 0.76], 0.13, 0.85, true);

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
