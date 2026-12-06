import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

const WIDTH = 1024;
const HEIGHT = 1024;

type RGB = [number, number, number];
type Vec2 = [number, number];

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
  readonly paper: Float32Array;

  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.data = new Float32Array(w * h * 3);
    this.paper = new Float32Array(w * h);
    this.initPaper();
  }

  private initPaper() {
    // Bright warm-white cold-press watercolor paper
    const basePaper: RGB = [0.986, 0.976, 0.958];
    for (let y = 0; y < this.h; y++) {
      for (let x = 0; x < this.w; x++) {
        const idx = y * this.w + x;
        const undulation = fbm(x * 0.008, y * 0.008, 2);
        const tooth = fbm(x * 0.085, y * 0.085, 3);
        const fine = valueNoise(x * 0.35, y * 0.35);
        const hVal = clamp(0.25 * undulation + 0.5 * tooth + 0.25 * fine, 0, 1);
        this.paper[idx] = hVal;

        // Subtle cold-press paper shading (very bright, clean)
        const shade = 0.978 + 0.024 * hVal;
        const p3 = idx * 3;
        this.data[p3] = clamp(basePaper[0] * shade, 0, 1);
        this.data[p3 + 1] = clamp(basePaper[1] * shade, 0, 1);
        this.data[p3 + 2] = clamp(basePaper[2] * shade, 0, 1);
      }
    }
  }

  blendPixel(x: number, y: number, color: RGB, alpha: number, mode: 'normal' | 'multiply' = 'normal') {
    if (x < 0 || x >= this.w || y < 0 || y >= this.h || alpha <= 0.001) return;
    const idx = y * this.w + x;
    const p3 = idx * 3;
    const a = clamp(alpha, 0, 1);
    const dr = this.data[p3];
    const dg = this.data[p3 + 1];
    const db = this.data[p3 + 2];

    if (mode === 'multiply') {
      this.data[p3] = lerp(dr, dr * color[0], a);
      this.data[p3 + 1] = lerp(dg, dg * color[1], a);
      this.data[p3 + 2] = lerp(db, db * color[2], a);
    } else {
      this.data[p3] = lerp(dr, color[0], a);
      this.data[p3 + 1] = lerp(dg, color[1], a);
      this.data[p3 + 2] = lerp(db, color[2], a);
    }
  }

  // Soft watercolor wash blob with organic edge, wet-edge pigment ring, and paper granulation
  washBlob(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    angle: number,
    color: RGB,
    alpha: number,
    opts: { edgeRing?: number; noiseScale?: number; noiseAmp?: number; mode?: 'normal' | 'multiply'; seed?: number } = {}
  ) {
    const edgeRing = opts.edgeRing ?? 0.25;
    const noiseScale = opts.noiseScale ?? 0.025;
    const noiseAmp = opts.noiseAmp ?? 0.22;
    const mode = opts.mode ?? 'multiply';
    const seed = opts.seed ?? 17;

    const cosA = Math.cos(-angle);
    const sinA = Math.sin(-angle);
    const maxR = Math.max(rx, ry) * (1 + noiseAmp + 0.15);
    const x0 = Math.max(0, Math.floor(cx - maxR));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + maxR));
    const y0 = Math.max(0, Math.floor(cy - maxR));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + maxR));

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const dy = y - cy;
        const lx = dx * cosA - dy * sinA;
        const ly = dx * sinA + dy * cosA;
        const n = fbm((x + seed * 31) * noiseScale, (y + seed * 17) * noiseScale, 2) - 0.5;
        const dist = Math.hypot(lx / rx, ly / ry) + n * noiseAmp;
        if (dist > 1.08) continue;

        const body = 1 - smoothstep(0.65, 1.04, dist);
        const ring = Math.exp(-Math.pow((dist - 0.88) / 0.1, 2)) * edgeRing;
        const tooth = 0.82 + 0.36 * this.paper[y * this.w + x];
        const a = clamp(alpha * (body + ring) * tooth, 0, 1);
        this.blendPixel(x, y, color, a, mode);
      }
    }
  }

  // Smooth filled ellipse (for eyes, nose, highlights, polka dots)
  fillEllipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    angle: number,
    color: RGB,
    alpha: number,
    softness = 1.2,
    mode: 'normal' | 'multiply' = 'normal'
  ) {
    const cosA = Math.cos(-angle);
    const sinA = Math.sin(-angle);
    const maxR = Math.max(rx, ry) + softness + 2;
    const x0 = Math.max(0, Math.floor(cx - maxR));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + maxR));
    const y0 = Math.max(0, Math.floor(cy - maxR));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + maxR));

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const dy = y - cy;
        const lx = dx * cosA - dy * sinA;
        const ly = dx * sinA + dy * cosA;
        const d = Math.hypot(lx / rx, ly / ry);
        if (d > 1 + softness / Math.min(rx, ry)) continue;
        const edge = 1 - smoothstep(1 - softness / Math.max(2, Math.min(rx, ry)), 1 + softness / Math.max(2, Math.min(rx, ry)), d);
        this.blendPixel(x, y, color, alpha * edge, mode);
      }
    }
  }

  // Filled polygon with anti-aliased edge and optional watercolor texture
  fillPoly(
    pts: Vec2[],
    color: RGB,
    alpha: number,
    opts: { mode?: 'normal' | 'multiply'; paperGranulation?: number } = {}
  ) {
    if (pts.length < 3) return;
    const mode = opts.mode ?? 'normal';
    const gran = opts.paperGranulation ?? 0;
    let minX = this.w, minY = this.h, maxX = 0, maxY = 0;
    for (const [px, py] of pts) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const x0 = Math.max(0, Math.floor(minX - 1));
    const x1 = Math.min(this.w - 1, Math.ceil(maxX + 1));
    const y0 = Math.max(0, Math.floor(minY - 1));
    const y1 = Math.min(this.h - 1, Math.ceil(maxY + 1));

    const n = pts.length;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        let inside = false;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const xi = pts[i][0], yi = pts[i][1];
          const xj = pts[j][0], yj = pts[j][1];
          const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi;
          if (intersect) inside = !inside;
        }
        if (!inside) continue;
        const tooth = gran > 0 ? lerp(1, 0.78 + 0.44 * this.paper[y * this.w + x], gran) : 1;
        this.blendPixel(x, y, color, alpha * tooth, mode);
      }
    }
  }

  // Tapered ink/fur stroke along a quadratic or cubic bezier
  drawStroke(
    pts: Vec2[],
    wStart: number,
    wEnd: number,
    color: RGB,
    alpha: number,
    mode: 'normal' | 'multiply' = 'normal'
  ) {
    if (pts.length < 2) return;
    let totalLen = 0;
    for (let i = 1; i < pts.length; i++) {
      totalLen += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    }
    const steps = Math.max(4, Math.ceil(totalLen * 1.4));
    let accLen = 0;
    let segIdx = 0;
    let segStartLen = 0;
    let segLen = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]) || 1;

    for (let s = 0; s <= steps; s++) {
      const targetLen = (s / steps) * totalLen;
      while (segIdx < pts.length - 2 && accLen + segLen < targetLen) {
        accLen += segLen;
        segIdx++;
        segStartLen = accLen;
        segLen = Math.hypot(pts[segIdx + 1][0] - pts[segIdx][0], pts[segIdx + 1][1] - pts[segIdx][1]) || 1;
      }
      const localT = clamp((targetLen - segStartLen) / segLen, 0, 1);
      const px = lerp(pts[segIdx][0], pts[segIdx + 1][0], localT);
      const py = lerp(pts[segIdx][1], pts[segIdx + 1][1], localT);
      const t = s / steps;
      const r = lerp(wStart, wEnd, t) * 0.5;
      const ix0 = Math.max(0, Math.floor(px - r - 1));
      const ix1 = Math.min(this.w - 1, Math.ceil(px + r + 1));
      const iy0 = Math.max(0, Math.floor(py - r - 1));
      const iy1 = Math.min(this.h - 1, Math.ceil(py + r + 1));

      for (let y = iy0; y <= iy1; y++) {
        for (let x = ix0; x <= ix1; x++) {
          const d = Math.hypot(x - px, y - py);
          if (d > r + 1) continue;
          const cov = 1 - smoothstep(Math.max(0, r - 0.8), r + 0.9, d);
          this.blendPixel(x, y, color, alpha * cov, mode);
        }
      }
    }
  }

  toPNG(): Buffer {
    const raw = Buffer.alloc((this.w * 3 + 1) * this.h);
    for (let y = 0; y < this.h; y++) {
      const rowStart = y * (this.w * 3 + 1);
      raw[rowStart] = 0; // filter type 0
      for (let x = 0; x < this.w; x++) {
        const s = (y * this.w + x) * 3;
        const d = rowStart + 1 + x * 3;
        raw[d] = Math.round(clamp(this.data[s], 0, 1) * 255);
        raw[d + 1] = Math.round(clamp(this.data[s + 1], 0, 1) * 255);
        raw[d + 2] = Math.round(clamp(this.data[s + 2], 0, 1) * 255);
      }
    }

    const compressed = zlib.deflateSync(raw, { level: 9 });
    const chunks: Buffer[] = [];
    chunks.push(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    const crc32 = (buf: Buffer) => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const makeChunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const tBuf = Buffer.from(type, 'ascii');
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(Buffer.concat([tBuf, data])), 0);
      return Buffer.concat([len, tBuf, data, crcBuf]);
    };

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.w, 0);
    ihdr.writeUInt32BE(this.h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    chunks.push(makeChunk('IHDR', ihdr));
    chunks.push(makeChunk('IDAT', compressed));
    chunks.push(makeChunk('IEND', Buffer.alloc(0)));
    return Buffer.concat(chunks);
  }
}

function quadBezier(p0: Vec2, p1: Vec2, p2: Vec2, steps = 18): Vec2[] {
  const out: Vec2[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    out.push([
      u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0],
      u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1],
    ]);
  }
  return out;
}

function cubicBezier(p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, steps = 22): Vec2[] {
  const out: Vec2[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    out.push([
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  return out;
}

function rotatePt(p: Vec2, center: Vec2, angle: number): Vec2 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const dx = p[0] - center[0];
  const dy = p[1] - center[1];
  return [center[0] + dx * c - dy * s, center[1] + dx * s + dy * c];
}

// Palette matching the warm storybook watercolor illustration
const PAL = {
  sepiaInk: [0.31, 0.21, 0.14] as RGB,
  sepiaSoft: [0.44, 0.31, 0.21] as RGB,
  creamFur: [0.97, 0.92, 0.83] as RGB,
  apricotLight: [0.93, 0.81, 0.62] as RGB,
  apricotMid: [0.85, 0.66, 0.43] as RGB,
  caramelEar: [0.76, 0.51, 0.29] as RGB,
  caramelDark: [0.58, 0.36, 0.19] as RGB,
  washOchre: [0.91, 0.78, 0.55] as RGB,
  washBlue: [0.74, 0.84, 0.89] as RGB,
  bandanaRed: [0.84, 0.31, 0.17] as RGB,
  bandanaDark: [0.64, 0.19, 0.10] as RGB,
  bandanaHighlight: [0.93, 0.45, 0.28] as RGB,
  tonguePink: [0.92, 0.52, 0.54] as RGB,
  tongueDark: [0.75, 0.33, 0.36] as RGB,
  wickerLight: [0.78, 0.64, 0.48] as RGB,
  wickerMid: [0.62, 0.47, 0.32] as RGB,
  wickerDark: [0.43, 0.31, 0.20] as RGB,
  blanket: [0.86, 0.77, 0.67] as RGB,
  blanketShade: [0.72, 0.61, 0.51] as RGB,
  yarnTeal: [0.54, 0.77, 0.82] as RGB,
  yarnDark: [0.33, 0.56, 0.63] as RGB,
  yarnLight: [0.75, 0.90, 0.93] as RGB,
  mapleOrange: [0.91, 0.43, 0.14] as RGB,
  mapleDark: [0.74, 0.25, 0.08] as RGB,
  leafGreen: [0.49, 0.62, 0.37] as RGB,
  leafDark: [0.34, 0.46, 0.25] as RGB,
  daisyYellow: [0.96, 0.78, 0.28] as RGB,
  groundWash: [0.83, 0.76, 0.65] as RGB,
};

function drawBackgroundWashes(c: WatercolorCanvas, rng: () => number) {
  // Soft golden-ochre wash on the left/behind puppy
  c.washBlob(290, 560, 175, 160, -0.2, PAL.washOchre, 0.26, { edgeRing: 0.28, seed: 11 });
  c.washBlob(220, 620, 115, 110, 0.3, PAL.washOchre, 0.20, { edgeRing: 0.24, seed: 23 });
  c.washBlob(350, 440, 130, 110, 0.1, PAL.washOchre, 0.16, { edgeRing: 0.18, seed: 37 });

  // Soft pale-blue & warm-grey-blue wash on the right behind puppy & basket
  c.washBlob(730, 510, 155, 165, 0.25, PAL.washBlue, 0.28, { edgeRing: 0.26, seed: 41 });
  c.washBlob(780, 610, 120, 120, -0.15, PAL.washOchre, 0.16, { edgeRing: 0.2, seed: 53 });
  c.washBlob(690, 420, 95, 110, 0.4, PAL.washBlue, 0.20, { edgeRing: 0.22, seed: 67 });

  // Ground watercolor wash under puppy, basket, and yarn
  c.washBlob(490, 845, 360, 55, 0.01, PAL.groundWash, 0.34, { edgeRing: 0.28, noiseAmp: 0.28, seed: 79 });
  c.washBlob(310, 840, 180, 40, -0.04, PAL.groundWash, 0.25, { edgeRing: 0.22, seed: 83 });
  c.washBlob(710, 845, 190, 42, 0.03, PAL.groundWash, 0.25, { edgeRing: 0.22, seed: 97 });

  // Delicate watercolor splatters around the aura
  for (let i = 0; i < 42; i++) {
    const angle = rng() * Math.PI * 2;
    const dist = 230 + rng() * 170;
    const sx = 500 + Math.cos(angle) * dist;
    const sy = 480 + Math.sin(angle) * dist * 0.9;
    if (sy > 840) continue;
    const r = 1.5 + rng() * 4.5;
    const col = rng() > 0.35 ? PAL.washOchre : PAL.washBlue;
    c.fillEllipse(sx, sy, r, r * (0.8 + rng() * 0.4), rng() * 3, col, 0.28 + rng() * 0.25, 1.0, 'multiply');
  }
}

function drawDaisy(c: WatercolorCanvas, cx: number, cy: number, scale: number, isYellow: boolean, rot: number) {
  const petalCount = isYellow ? 7 : 8;
  for (let i = 0; i < petalCount; i++) {
    const a = rot + (i / petalCount) * Math.PI * 2;
    const px = cx + Math.cos(a) * 14 * scale;
    const py = cy + Math.sin(a) * 14 * scale;
    const petalCol: RGB = isYellow ? [0.97, 0.83, 0.42] : [0.99, 0.98, 0.96];
    c.fillEllipse(px, py, 10 * scale, 5.2 * scale, a, petalCol, 0.92, 1.0, 'normal');
    // Delicate sepia outline around petal
    const tipX = cx + Math.cos(a) * 23 * scale;
    const tipY = cy + Math.sin(a) * 23 * scale;
    const perpX = -Math.sin(a) * 4.8 * scale;
    const perpY = Math.cos(a) * 4.8 * scale;
    const pStart: Vec2 = [cx + Math.cos(a) * 5 * scale + perpX * 0.5, cy + Math.sin(a) * 5 * scale + perpY * 0.5];
    const pMid1: Vec2 = [px + perpX, py + perpY];
    const pTip: Vec2 = [tipX, tipY];
    const pMid2: Vec2 = [px - perpX, py - perpY];
    const pEnd: Vec2 = [cx + Math.cos(a) * 5 * scale - perpX * 0.5, cy + Math.sin(a) * 5 * scale - perpY * 0.5];
    c.drawStroke(quadBezier(pStart, pMid1, pTip, 10), 1.4 * scale, 1.1 * scale, PAL.sepiaSoft, 0.72, 'multiply');
    c.drawStroke(quadBezier(pTip, pMid2, pEnd, 10), 1.1 * scale, 1.4 * scale, PAL.sepiaSoft, 0.72, 'multiply');
  }
  c.fillEllipse(cx, cy, 6.2 * scale, 6.2 * scale, 0, PAL.daisyYellow, 0.96, 1.0, 'normal');
  c.fillEllipse(cx - 1.5 * scale, cy - 1.5 * scale, 2.5 * scale, 2.5 * scale, 0, [1, 0.94, 0.65], 0.7, 1.0, 'normal');
}

function drawGrassAndFlowers(c: WatercolorCanvas, rng: () => number) {
  // Left flower stems
  const stems: [Vec2, Vec2, Vec2][] = [
    [[195, 790], [168, 690], [150, 610]],
    [[215, 785], [218, 675], [225, 570]],
    [[175, 795], [140, 735], [126, 680]],
    [[820, 620], [835, 575], [848, 535]],
    [[845, 625], [865, 590], [878, 558]],
  ];
  for (const [p0, p1, p2] of stems) {
    const pts = quadBezier(p0, p1, p2, 16);
    c.drawStroke(pts, 3.2, 1.8, PAL.leafGreen, 0.85, 'multiply');
    c.drawStroke(pts, 1.5, 0.9, PAL.sepiaSoft, 0.55, 'multiply');
  }

  // Left & right daisies
  drawDaisy(c, 150, 608, 1.05, false, 0.2);
  drawDaisy(c, 225, 566, 0.95, false, 0.6);
  drawDaisy(c, 126, 678, 0.82, true, 0.4);
  drawDaisy(c, 345, 868, 0.92, false, 0.15); // bottom foreground daisy
  drawDaisy(c, 848, 534, 0.72, false, 0.3);
  drawDaisy(c, 878, 558, 0.78, true, 0.8);

  // Grass tufts on left, bottom, and right
  const grassClusters: [number, number, number, number][] = [
    [155, 795, 11, 1.0],
    [205, 800, 9, 0.9],
    [265, 865, 6, 0.65],
    [605, 868, 5, 0.55],
    [775, 875, 6, 0.6],
    [895, 800, 9, 0.85],
  ];
  for (const [gx, gy, count, sc] of grassClusters) {
    for (let i = 0; i < count; i++) {
      const lean = (i / (count - 1) - 0.5) * 95 * sc + (rng() - 0.5) * 14;
      const h = (55 + rng() * 55) * sc;
      const p0: Vec2 = [gx + (rng() - 0.5) * 18, gy];
      const p1: Vec2 = [p0[0] + lean * 0.45, gy - h * 0.55];
      const p2: Vec2 = [p0[0] + lean, gy - h];
      const pts = quadBezier(p0, p1, p2, 12);
      c.drawStroke(pts, 4.5 * sc, 0.8, PAL.leafGreen, 0.78, 'multiply');
      c.drawStroke(pts, 1.6 * sc, 0.5, PAL.leafDark, 0.55, 'multiply');
    }
  }
}

function drawWickerBasket(c: WatercolorCanvas) {
  // Basket body silhouette
  const basketPoly: Vec2[] = [
    [620, 625], [918, 625], [900, 745], [860, 815], [750, 835], [645, 810], [622, 720],
  ];
  c.fillPoly(basketPoly, PAL.wickerLight, 0.94, { paperGranulation: 0.35 });

  // Soft shadow inside & left side of basket
  c.washBlob(690, 735, 95, 90, 0.1, PAL.wickerDark, 0.42, { edgeRing: 0.1, seed: 101 });
  c.washBlob(765, 635, 130, 32, 0, PAL.wickerDark, 0.55, { edgeRing: 0.1, seed: 103 });

  // Folded beige blanket draped over the left/front rim
  const blanketPoly: Vec2[] = [
    [630, 620], [720, 612], [825, 628], [840, 665], [790, 692], [735, 738], [692, 768], [640, 710],
  ];
  c.fillPoly(blanketPoly, PAL.blanket, 0.96, { paperGranulation: 0.4 });
  c.washBlob(735, 650, 70, 32, -0.1, PAL.blanketShade, 0.45, { edgeRing: 0.15, seed: 109 });
  c.drawStroke(quadBezier([640, 710], [678, 742], [692, 768], 14), 2.2, 1.6, PAL.sepiaSoft, 0.78, 'multiply');
  c.drawStroke(quadBezier([692, 768], [745, 718], [835, 665], 18), 2.0, 1.6, PAL.sepiaSoft, 0.78, 'multiply');

  // Woven wicker horizontal rows
  for (let row = 0; row < 7; row++) {
    const y = 655 + row * 24;
    const xLeft = 632 + row * 4;
    const xRight = 910 - row * 7;
    const pts = quadBezier([xLeft, y], [(xLeft + xRight) * 0.5, y + 18], [xRight, y - 4], 20);
    c.drawStroke(pts, 10, 9, row % 2 === 0 ? PAL.wickerMid : PAL.wickerLight, 0.65, 'multiply');
    c.drawStroke(pts, 2.0, 1.6, PAL.sepiaInk, 0.65, 'multiply');

    // Vertical weave ticks
    for (let x = xLeft + 18; x < xRight - 14; x += 28) {
      const t = (x - xLeft) / (xRight - xLeft);
      const wy = y + Math.sin(t * Math.PI) * 10;
      c.drawStroke([[x, wy - 7], [x + 2, wy + 8]], 2.2, 1.8, PAL.wickerDark, 0.65, 'multiply');
    }
  }

  // Braided top rim
  const rimPts = quadBezier([622, 622], [770, 646], [916, 620], 24);
  c.drawStroke(rimPts, 14, 13, PAL.wickerMid, 0.85, 'normal');
  c.drawStroke(rimPts, 2.2, 2.0, PAL.sepiaInk, 0.75, 'multiply');

  // Braided handle on the right
  const handlePts = cubicBezier([865, 632], [908, 562], [952, 565], [925, 648], 22);
  c.drawStroke(handlePts, 16, 14, PAL.wickerLight, 0.92, 'normal');
  c.drawStroke(handlePts, 10, 9, PAL.wickerMid, 0.55, 'multiply');
  c.drawStroke(handlePts, 2.4, 2.2, PAL.sepiaInk, 0.78, 'multiply');
}

function drawYarnAndLeaf(c: WatercolorCanvas) {
  // Trailing teal yarn thread
  const threadPts = cubicBezier([665, 842], [610, 868], [585, 860], [635, 882], 24);
  c.drawStroke(threadPts, 5.0, 3.6, PAL.yarnTeal, 0.92, 'normal');
  c.drawStroke(threadPts, 1.6, 1.2, PAL.yarnDark, 0.65, 'multiply');

  // Yarn ball
  const yx = 735, yy = 835, yr = 54;
  c.fillEllipse(yx, yy, yr, yr * 0.96, 0, PAL.yarnTeal, 0.95, 1.2, 'normal');
  c.washBlob(yx + 12, yy + 14, yr * 0.7, yr * 0.6, 0.2, PAL.yarnDark, 0.45, { edgeRing: 0.1, seed: 131 });
  c.fillEllipse(yx - 16, yy - 18, 22, 16, -0.4, PAL.yarnLight, 0.55, 4.0, 'normal');

  // Yarn wrap strands
  const wraps: [Vec2, Vec2, Vec2][] = [
    [[688, 815], [730, 845], [782, 815]],
    [[686, 835], [735, 865], [786, 835]],
    [[705, 790], [748, 832], [755, 882]],
    [[725, 785], [710, 832], [728, 885]],
    [[752, 790], [765, 835], [742, 884]],
  ];
  for (const [p0, p1, p2] of wraps) {
    const pts = quadBezier(p0, p1, p2, 16);
    c.drawStroke(pts, 2.6, 2.2, PAL.yarnDark, 0.65, 'multiply');
  }
  // Soft sepia outline around yarn ball
  for (let i = 0; i < 24; i++) {
    const a1 = (i / 24) * Math.PI * 2;
    const a2 = ((i + 1) / 24) * Math.PI * 2;
    c.drawStroke(
      [[yx + Math.cos(a1) * yr, yy + Math.sin(a1) * yr * 0.96], [yx + Math.cos(a2) * yr, yy + Math.sin(a2) * yr * 0.96]],
      2.2,
      2.2,
      PAL.sepiaInk,
      0.72,
      'multiply'
    );
  }

  // Orange maple leaf on the lower-right
  const lx = 852, ly = 842;
  const leafPts: Vec2[] = [
    [lx - 38, ly + 8], [lx - 22, ly - 10], [lx - 34, ly - 32], [lx - 10, ly - 24],
    [lx + 4, ly - 48], [lx + 16, ly - 24], [lx + 46, ly - 32], [lx + 30, ly - 6],
    [lx + 48, ly + 10], [lx + 18, ly + 16], [lx + 8, ly + 36], [lx - 12, ly + 18],
  ];
  c.fillPoly(leafPts, PAL.mapleOrange, 0.94, { paperGranulation: 0.25 });
  c.washBlob(lx + 8, ly + 8, 28, 22, 0.2, PAL.mapleDark, 0.42, { edgeRing: 0.12, seed: 149 });
  // Leaf veins & stem
  c.drawStroke([[lx - 52, ly + 28], [lx - 10, ly + 4], [lx + 4, ly - 42]], 2.8, 1.4, PAL.sepiaInk, 0.78, 'multiply');
  c.drawStroke([[lx - 10, ly + 4], [lx + 40, ly - 26]], 1.8, 1.0, PAL.sepiaSoft, 0.65, 'multiply');
  c.drawStroke([[lx - 10, ly + 4], [lx - 30, ly - 26]], 1.8, 1.0, PAL.sepiaSoft, 0.65, 'multiply');
  c.drawStroke([[lx - 10, ly + 4], [lx + 40, ly + 8]], 1.6, 0.9, PAL.sepiaSoft, 0.65, 'multiply');
}

function drawPuppyBody(c: WatercolorCanvas, rng: () => number) {
  // Tail on the left
  const tailPts = cubicBezier([205, 795], [140, 825], [105, 810], [95, 785], 18);
  c.drawStroke(tailPts, 34, 18, PAL.apricotLight, 0.95, 'normal');
  c.drawStroke(tailPts, 20, 10, PAL.apricotMid, 0.45, 'multiply');
  c.drawStroke(tailPts, 2.2, 1.2, PAL.sepiaSoft, 0.65, 'multiply');

  // Main sitting body
  c.fillEllipse(455, 675, 165, 155, -0.08, PAL.creamFur, 0.98, 2.0, 'normal');
  c.washBlob(390, 680, 115, 125, 0.1, PAL.apricotLight, 0.48, { edgeRing: 0.12, seed: 151 });
  c.washBlob(520, 650, 95, 110, -0.1, PAL.apricotLight, 0.42, { edgeRing: 0.12, seed: 157 });

  // Hind-left leg & paw
  c.fillEllipse(355, 785, 68, 52, -0.15, PAL.creamFur, 0.98, 1.5, 'normal');
  c.washBlob(340, 780, 50, 38, 0, PAL.apricotLight, 0.45, { edgeRing: 0.1, seed: 163 });
  // Front-left leg & paw (grounded)
  c.fillEllipse(495, 775, 55, 92, -0.05, PAL.creamFur, 0.98, 1.5, 'normal');
  c.washBlob(495, 775, 42, 72, 0, PAL.apricotLight, 0.4, { edgeRing: 0.1, seed: 167 });
  // Front-right paw (raised slightly near basket)
  c.fillEllipse(618, 692, 54, 66, 0.22, PAL.creamFur, 0.98, 1.5, 'normal');
  c.washBlob(622, 692, 42, 52, 0.2, PAL.apricotLight, 0.45, { edgeRing: 0.1, seed: 173 });

  // Hind-right paw peeking under raised paw with cute dark toe pads
  c.fillEllipse(605, 815, 44, 32, 0.1, PAL.creamFur, 0.98, 1.5, 'normal');
  c.fillEllipse(588, 822, 8, 6, -0.2, PAL.sepiaInk, 0.85, 0.8, 'normal');
  c.fillEllipse(606, 826, 8, 6, 0.0, PAL.sepiaInk, 0.85, 0.8, 'normal');
  c.fillEllipse(623, 820, 7, 5.5, 0.2, PAL.sepiaInk, 0.85, 0.8, 'normal');
  c.fillEllipse(605, 807, 11, 8, 0.0, PAL.sepiaInk, 0.8, 0.8, 'normal');

  // Toe pad hints on grounded paws
  c.fillEllipse(365, 825, 6, 4.5, 0, PAL.sepiaInk, 0.78, 0.8, 'normal');
  c.fillEllipse(382, 826, 6, 4.5, 0, PAL.sepiaInk, 0.78, 0.8, 'normal');
  c.drawStroke(quadBezier([478, 845], [482, 858], [484, 864], 8), 2.0, 1.4, PAL.sepiaInk, 0.7, 'multiply');
  c.drawStroke(quadBezier([505, 846], [508, 860], [509, 866], 8), 2.0, 1.4, PAL.sepiaInk, 0.7, 'multiply');

  // Fluffy fur tuft strokes across chest and legs
  for (let i = 0; i < 95; i++) {
    const fx = 305 + rng() * 335;
    const fy = 560 + rng() * 270;
    const distCenter = Math.hypot((fx - 465) / 170, (fy - 695) / 145);
    if (distCenter > 1.0) continue;
    const len = 14 + rng() * 20;
    const ang = Math.PI * 0.5 + (fx - 465) * 0.002 + (rng() - 0.5) * 0.35;
    const p0: Vec2 = [fx, fy];
    const p1: Vec2 = [fx + Math.cos(ang) * len * 0.5, fy + Math.sin(ang) * len * 0.5];
    const p2: Vec2 = [fx + Math.cos(ang) * len, fy + Math.sin(ang) * len];
    const col = rng() > 0.45 ? PAL.apricotMid : PAL.sepiaSoft;
    c.drawStroke(quadBezier(p0, p1, p2, 8), 2.0, 0.6, col, 0.35 + rng() * 0.25, 'multiply');
  }
}

function drawBandana(c: WatercolorCanvas) {
  // Main triangular red-orange bandana draped around neck
  const bandanaPts: Vec2[] = [
    [352, 488], [420, 528], [520, 530], [652, 466], [648, 535], [548, 646], [422, 595], [358, 532],
  ];
  c.fillPoly(bandanaPts, PAL.bandanaRed, 0.97, { paperGranulation: 0.2 });

  // Soft folds & shading
  c.washBlob(435, 560, 75, 42, 0.3, PAL.bandanaDark, 0.48, { edgeRing: 0.1, seed: 181 });
  c.washBlob(575, 535, 65, 38, -0.3, PAL.bandanaHighlight, 0.42, { edgeRing: 0.08, seed: 191 });

  // Knot & fluttering tails on the right
  const tail1: Vec2[] = [[650, 472], [712, 452], [768, 468], [722, 495], [662, 492]];
  const tail2: Vec2[] = [[652, 484], [698, 512], [715, 545], [676, 530], [648, 498]];
  c.fillPoly(tail1, PAL.bandanaRed, 0.96, { paperGranulation: 0.2 });
  c.fillPoly(tail2, PAL.bandanaRed, 0.94, { paperGranulation: 0.2 });
  c.fillEllipse(654, 482, 16, 14, 0.2, PAL.bandanaDark, 0.88, 1.0, 'normal');

  // Crisp white polka dots
  const dots: Vec2[] = [
    [388, 522], [418, 548], [452, 536], [488, 548], [526, 538], [562, 526], [600, 505],
    [438, 578], [478, 588], [516, 576], [556, 565], [596, 548],
    [492, 616], [536, 614], [568, 595], [542, 636],
    [688, 472], [726, 474], [678, 512],
  ];
  for (const [dx, dy] of dots) {
    c.fillEllipse(dx, dy, 4.4, 4.0, 0.2, [0.99, 0.97, 0.94], 0.92, 0.8, 'normal');
  }

  // Delicate sepia ink outline
  c.drawStroke(quadBezier([354, 532], [435, 608], [548, 646], 18), 2.6, 2.2, PAL.sepiaInk, 0.82, 'multiply');
  c.drawStroke(quadBezier([548, 646], [622, 575], [652, 485], 18), 2.2, 2.6, PAL.sepiaInk, 0.82, 'multiply');
  c.drawStroke(quadBezier([654, 470], [715, 452], [768, 468], 14), 2.2, 1.8, PAL.sepiaInk, 0.78, 'multiply');
  c.drawStroke(quadBezier([768, 468], [722, 495], [662, 492], 14), 1.8, 2.2, PAL.sepiaInk, 0.78, 'multiply');
}

function drawPuppyHead(c: WatercolorCanvas, rng: () => number) {
  const center: Vec2 = [500, 355];
  const tilt = -0.14; // Cute head tilt
  const R = (p: Vec2): Vec2 => rotatePt(p, center, tilt);

  // Floppy caramel ears (left & right)
  const drawEar = (cx: number, cy: number, rx: number, ry: number, ang: number, flip: number) => {
    const ec = R([cx, cy]);
    c.fillEllipse(ec[0], ec[1], rx, ry, ang + tilt, PAL.caramelEar, 0.96, 2.0, 'normal');
    c.washBlob(ec[0] + flip * 12, ec[1] + 28, rx * 0.85, ry * 0.75, ang + tilt, PAL.caramelDark, 0.45, { edgeRing: 0.12, seed: 211 });
    // Wavy fur strands on ear
    for (let i = 0; i < 24; i++) {
      const ox = (rng() - 0.5) * rx * 1.4;
      const oy = (rng() - 0.6) * ry * 1.3;
      const p0: Vec2 = [ec[0] + ox, ec[1] + oy];
      const p1: Vec2 = [p0[0] + flip * 8, p0[1] + 16];
      const p2: Vec2 = [p0[0] + flip * 4, p0[1] + 30];
      c.drawStroke(quadBezier(p0, p1, p2, 8), 2.2, 0.7, PAL.sepiaSoft, 0.5, 'multiply');
    }
  };
  drawEar(285, 365, 68, 118, 0.28, -1);
  drawEar(708, 362, 68, 118, -0.28, 1);

  // Fluffy head base
  c.fillEllipse(center[0], center[1], 178, 152, tilt, PAL.creamFur, 0.99, 2.5, 'normal');
  c.washBlob(center[0] - 55, center[1] - 35, 110, 95, tilt, PAL.apricotLight, 0.46, { edgeRing: 0.1, seed: 223 });
  c.washBlob(center[0] + 65, center[1] - 25, 105, 95, tilt, PAL.apricotLight, 0.46, { edgeRing: 0.1, seed: 227 });

  // Soft muzzle puff
  const muz = R([500, 422]);
  c.fillEllipse(muz[0], muz[1], 88, 66, tilt, [0.99, 0.96, 0.90], 0.96, 2.5, 'normal');

  // Fluffy crown & cheek fur tufts
  for (let i = 0; i < 110; i++) {
    const a = (i / 110) * Math.PI * 2 + (rng() - 0.5) * 0.1;
    const rad = 148 + (rng() - 0.5) * 28;
    const p0: Vec2 = [center[0] + Math.cos(a) * rad * 1.08, center[1] + Math.sin(a) * rad * 0.9];
    const p2: Vec2 = [center[0] + Math.cos(a) * (rad + 24) * 1.08, center[1] + Math.sin(a) * (rad + 24) * 0.9];
    const p1: Vec2 = [(p0[0] + p2[0]) * 0.5 + (rng() - 0.5) * 8, (p0[1] + p2[1]) * 0.5 + (rng() - 0.5) * 8];
    c.drawStroke(quadBezier(p0, p1, p2, 8), 2.2, 0.5, PAL.sepiaSoft, 0.48, 'multiply');
  }

  // Big glossy dark eyes with crisp white catchlights
  const drawEye = (ex: number, ey: number) => {
    const ep = R([ex, ey]);
    c.fillEllipse(ep[0], ep[1], 29, 31, tilt, [0.06, 0.04, 0.03], 0.98, 1.0, 'normal');
    // Subtle warm-brown iris rim
    c.fillEllipse(ep[0] + 4, ep[1] + 5, 19, 20, tilt, [0.24, 0.13, 0.07], 0.45, 2.0, 'normal');
    // Main upper-left catchlight + secondary lower-right catchlight
    c.fillEllipse(ep[0] - 9, ep[1] - 10, 7.5, 6.5, -0.3, [1, 1, 1], 0.98, 0.6, 'normal');
    c.fillEllipse(ep[0] + 9, ep[1] + 9, 3.2, 3.0, 0, [1, 1, 1], 0.85, 0.5, 'normal');
  };
  drawEye(402, 355);
  drawEye(595, 355);

  // Small shiny black nose
  const np = R([500, 412]);
  c.fillEllipse(np[0], np[1], 26, 18, tilt, [0.08, 0.07, 0.07], 0.98, 1.0, 'normal');
  c.fillEllipse(np[0] - 7, np[1] - 6, 9, 4.5, tilt - 0.15, [0.95, 0.96, 0.98], 0.85, 0.8, 'normal');

  // Happy smile & pink tongue
  const mp = R([500, 444]);
  c.fillEllipse(mp[0], mp[1] + 14, 18, 16, tilt, PAL.tonguePink, 0.96, 1.0, 'normal');
  c.drawStroke([R([500, 444]), R([500, 464])], 2.0, 1.2, PAL.tongueDark, 0.75, 'multiply');
  c.drawStroke(quadBezier(R([465, 440]), R([485, 456]), R([500, 434]), 10), 2.8, 2.2, PAL.sepiaInk, 0.88, 'multiply');
  c.drawStroke(quadBezier(R([500, 434]), R([515, 456]), R([535, 440]), 10), 2.2, 2.8, PAL.sepiaInk, 0.88, 'multiply');
}

function main() {
  const rng = createRng(20261206);
  const canvas = new WatercolorCanvas(WIDTH, HEIGHT);

  drawBackgroundWashes(canvas, rng);
  drawGrassAndFlowers(canvas, rng);
  drawWickerBasket(canvas);
  drawPuppyBody(canvas, rng);
  drawBandana(canvas);
  drawPuppyHead(canvas, rng);
  drawYarnAndLeaf(canvas);

  const outPath = process.env.ENTRY_OUT || '/output/entry.png';
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const png = canvas.toPNG();
  fs.writeFileSync(outPath, png);
  console.log(`Wrote ${png.length} bytes to ${outPath}`);
}

main();
