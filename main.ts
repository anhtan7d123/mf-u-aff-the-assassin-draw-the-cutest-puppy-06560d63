import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

const WIDTH = 1024;
const HEIGHT = 1024;

type RGB = [number, number, number];
type Vec2 = [number, number];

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

function rotatePoint(p: Vec2, center: Vec2, angle: number): Vec2 {
  const dx = p[0] - center[0];
  const dy = p[1] - center[1];
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [center[0] + dx * c - dy * s, center[1] + dx * s + dy * c];
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq > 1e-6 ? clamp((wx * vx + wy * vy) / lenSq, 0, 1) : 0;
  const cx = ax + t * vx;
  const cy = ay + t * vy;
  return Math.hypot(px - cx, py - cy);
}

// Smooth minimum for organic SDF blending
function smin(a: number, b: number, k: number): number {
  const h = clamp(0.5 + (0.5 * (b - a)) / k, 0, 1);
  return lerp(b, a, h) - k * h * (1 - h);
}

// Exact-ish heart SDF in normalized coordinates (centered around 0,0, upright)
function sdHeart(px: number, py: number): number {
  const x = Math.abs(px);
  const y = -py + 0.55;
  if (y + x > 1.0) {
    return Math.hypot(x - 0.25, y - 0.75) - Math.SQRT2 / 4;
  }
  const d1 = Math.hypot(x, y - 1.0);
  const t = Math.max(x + y, 0) * 0.5;
  const d2 = Math.hypot(x - t, y - t);
  return Math.min(d1, d2) * Math.sign(x - y);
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

  blendPixel(x: number, y: number, color: RGB, alpha: number) {
    if (x < 0 || x >= this.w || y < 0 || y >= this.h || alpha <= 0.0005) return;
    const p3 = (y * this.w + x) * 3;
    const a = clamp(alpha, 0, 1);
    this.data[p3] = lerp(this.data[p3], color[0], a);
    this.data[p3 + 1] = lerp(this.data[p3 + 1], color[1], a);
    this.data[p3 + 2] = lerp(this.data[p3 + 2], color[2], a);
  }

  addGlowPixel(x: number, y: number, color: RGB, alpha: number) {
    if (x < 0 || x >= this.w || y < 0 || y >= this.h || alpha <= 0.0005) return;
    const p3 = (y * this.w + x) * 3;
    const a = clamp(alpha, 0, 1);
    this.data[p3] = clamp(this.data[p3] + color[0] * a, 0, 1);
    this.data[p3 + 1] = clamp(this.data[p3 + 1] + color[1] * a, 0, 1);
    this.data[p3 + 2] = clamp(this.data[p3 + 2] + color[2] * a, 0, 1);
  }

  fillCircle(cx: number, cy: number, r: number, color: RGB, alpha = 1, feather = 1.4) {
    const maxR = r + feather + 1;
    const x0 = Math.max(0, Math.floor(cx - maxR));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + maxR));
    const y0 = Math.max(0, Math.floor(cy - maxR));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + maxR));

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy) - r;
        if (d < feather) {
          const cov = 1 - smoothstep(-feather * 0.5, feather * 0.5, d);
          this.blendPixel(x, y, color, alpha * cov);
        }
      }
    }
  }

  fillEllipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    angle: number,
    color: RGB,
    alpha = 1,
    feather = 1.4
  ) {
    const cosA = Math.cos(-angle);
    const sinA = Math.sin(-angle);
    const maxR = Math.max(rx, ry) + feather + 2;
    const x0 = Math.max(0, Math.floor(cx - maxR));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + maxR));
    const y0 = Math.max(0, Math.floor(cy - maxR));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + maxR));
    const minR = Math.min(rx, ry);

    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const lx = dx * cosA - dy * sinA;
        const ly = dx * sinA + dy * cosA;
        const norm = Math.hypot(lx / rx, ly / ry);
        const dist = (norm - 1) * minR;
        if (dist < feather) {
          const cov = 1 - smoothstep(-feather * 0.5, feather * 0.5, dist);
          this.blendPixel(x, y, color, alpha * cov);
        }
      }
    }
  }

  fillCapsule(ax: number, ay: number, bx: number, by: number, r: number, color: RGB, alpha = 1, feather = 1.3) {
    const pad = r + feather + 2;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - pad));
    const x1 = Math.min(this.w - 1, Math.ceil(Math.max(ax, bx) + pad));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by) - pad));
    const y1 = Math.min(this.h - 1, Math.ceil(Math.max(ay, by) + pad));

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = distToSegment(x, y, ax, ay, bx, by) - r;
        if (d < feather) {
          const cov = 1 - smoothstep(-feather * 0.5, feather * 0.5, d);
          this.blendPixel(x, y, color, alpha * cov);
        }
      }
    }
  }

  drawPolyline(pts: Vec2[], radius: number, color: RGB, alpha = 1, feather = 1.3) {
    if (pts.length < 2) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
    }
    const pad = radius + feather + 2;
    const x0 = Math.max(0, Math.floor(minX - pad));
    const x1 = Math.min(this.w - 1, Math.ceil(maxX + pad));
    const y0 = Math.max(0, Math.floor(minY - pad));
    const y1 = Math.min(this.h - 1, Math.ceil(maxY + pad));

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        let minD = Infinity;
        for (let i = 0; i < pts.length - 1; i++) {
          const d = distToSegment(x, y, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
          if (d < minD) minD = d;
        }
        const dist = minD - radius;
        if (dist < feather) {
          const cov = 1 - smoothstep(-feather * 0.5, feather * 0.5, dist);
          this.blendPixel(x, y, color, alpha * cov);
        }
      }
    }
  }

  drawHeart(cx: number, cy: number, size: number, angle: number, color: RGB, alpha: number, glowColor: RGB) {
    const cosA = Math.cos(-angle);
    const sinA = Math.sin(-angle);
    const pad = size * 1.9;
    const x0 = Math.max(0, Math.floor(cx - pad));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + pad));
    const y0 = Math.max(0, Math.floor(cy - pad));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + pad));

    for (let y = y0; y <= y1; y++) {
      const dy = y - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const lx = (dx * cosA - dy * sinA) / size;
        const ly = (dx * sinA + dy * cosA) / size;
        const d = sdHeart(lx, ly) * size;

        // Soft outer glow
        if (d > -2 && d < size * 0.75) {
          const glow = Math.exp(-Math.max(0, d) / (size * 0.28)) * 0.35 * alpha;
          this.addGlowPixel(x, y, glowColor, glow);
        }

        // Crisp heart body with subtle top-left highlight
        if (d < 1.5) {
          const cov = 1 - smoothstep(-0.7, 0.7, d);
          const hi = smoothstep(0.6, -0.6, lx * 0.7 + ly * 0.9);
          const col = mixRGB(color, [1.0, 0.92, 0.95], hi * 0.35);
          this.blendPixel(x, y, col, alpha * cov);
        }
      }
    }
  }

  toPNG(): Buffer {
    const stride = this.w * 3 + 1;
    const raw = Buffer.alloc(stride * this.h);
    for (let y = 0; y < this.h; y++) {
      const rowStart = y * stride;
      raw[rowStart] = 1; // Sub filter
      let prevR = 0, prevG = 0, prevB = 0;
      for (let x = 0; x < this.w; x++) {
        const p3 = (y * this.w + x) * 3;
        const r = Math.round(clamp(this.data[p3], 0, 1) * 255);
        const g = Math.round(clamp(this.data[p3 + 1], 0, 1) * 255);
        const b = Math.round(clamp(this.data[p3 + 2], 0, 1) * 255);
        const out = rowStart + 1 + x * 3;
        raw[out] = (r - prevR) & 0xff;
        raw[out + 1] = (g - prevG) & 0xff;
        raw[out + 2] = (b - prevB) & 0xff;
        prevR = r;
        prevG = g;
        prevB = b;
      }
    }

    const compressed = zlib.deflateSync(raw, { level: 9 });
    const chunks: Buffer[] = [];
    chunks.push(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }

    const crc32 = (buf: Buffer): number => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i++) {
        c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
      }
      return (c ^ 0xffffffff) >>> 0;
    };

    const writeChunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeBuf = Buffer.from(type, 'ascii');
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
      chunks.push(len, typeBuf, data, crcBuf);
    };

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.w, 0);
    ihdr.writeUInt32BE(this.h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    writeChunk('IHDR', ihdr);
    writeChunk('IDAT', compressed);
    writeChunk('IEND', Buffer.alloc(0));

    return Buffer.concat(chunks);
  }
}

function quadBezier(p0: Vec2, p1: Vec2, p2: Vec2, steps = 20): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    pts.push([
      mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0],
      mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1],
    ]);
  }
  return pts;
}

const PAL = {
  bgTop: [1.0, 0.94, 0.84] as RGB,
  bgMid: [1.0, 0.86, 0.72] as RGB,
  bgBot: [0.98, 0.77, 0.63] as RGB,
  sunGlow: [1.0, 0.97, 0.85] as RGB,
  creamLight: [1.0, 0.97, 0.91] as RGB,
  creamBase: [0.98, 0.91, 0.80] as RGB,
  creamShade: [0.91, 0.79, 0.65] as RGB,
  caramelLight: [0.92, 0.72, 0.50] as RGB,
  caramelBase: [0.84, 0.59, 0.36] as RGB,
  caramelDark: [0.68, 0.43, 0.24] as RGB,
  outline: [0.38, 0.23, 0.14] as RGB,
  blush: [1.0, 0.60, 0.64] as RGB,
  tongue: [1.0, 0.52, 0.60] as RGB,
  tongueShade: [0.88, 0.36, 0.46] as RGB,
  toePad: [1.0, 0.68, 0.72] as RGB,
  heartPink: [1.0, 0.58, 0.68] as RGB,
  heartCoral: [1.0, 0.49, 0.52] as RGB,
  heartPeach: [1.0, 0.70, 0.64] as RGB,
};

function drawBackground(c: Canvas) {
  // Warm golden-peach / honey-cream gradient with soft sunlit top-left glow
  for (let y = 0; y < c.h; y++) {
    const ty = y / (c.h - 1);
    const base = ty < 0.55 ? mixRGB(PAL.bgTop, PAL.bgMid, ty / 0.55) : mixRGB(PAL.bgMid, PAL.bgBot, (ty - 0.55) / 0.45);
    for (let x = 0; x < c.w; x++) {
      const p3 = (y * c.w + x) * 3;
      const dx = (x - 240) / 760;
      const dy = (y - 180) / 760;
      const sun = Math.exp(-(dx * dx + dy * dy) * 1.4) * 0.35;
      c.data[p3] = clamp(lerp(base[0], PAL.sunGlow[0], sun), 0, 1);
      c.data[p3 + 1] = clamp(lerp(base[1], PAL.sunGlow[1], sun), 0, 1);
      c.data[p3 + 2] = clamp(lerp(base[2], PAL.sunGlow[2], sun), 0, 1);
    }
  }

  // Dreamy sunlit bokeh circles
  const bokehs: Array<[number, number, number, number]> = [
    [150, 170, 95, 0.24],
    [290, 110, 55, 0.20],
    [840, 160, 110, 0.22],
    [910, 320, 62, 0.18],
    [120, 440, 72, 0.18],
    [880, 560, 82, 0.16],
    [180, 740, 65, 0.16],
    [760, 260, 42, 0.22],
    [420, 130, 48, 0.18],
    [660, 120, 36, 0.20],
  ];
  for (const [bx, by, br, ba] of bokehs) {
    c.fillCircle(bx, by, br, [1.0, 0.98, 0.90], ba, br * 0.45);
  }

  // Soft warm ground shadow under the puppy
  c.fillEllipse(512, 858, 250, 42, 0, [0.76, 0.48, 0.34], 0.34, 28);
  c.fillEllipse(512, 855, 180, 26, 0, [0.64, 0.36, 0.24], 0.28, 18);
}

function drawFloatingHearts(c: Canvas) {
  const hearts: Array<[number, number, number, number, RGB, number]> = [
    [175, 275, 34, -0.22, PAL.heartPink, 0.90],
    [255, 195, 20, 0.18, PAL.heartCoral, 0.82],
    [135, 390, 16, -0.35, PAL.heartPeach, 0.78],
    [835, 245, 38, 0.24, PAL.heartCoral, 0.92],
    [755, 175, 22, -0.15, PAL.heartPink, 0.84],
    [895, 360, 18, 0.32, PAL.heartPeach, 0.80],
    [810, 520, 24, 0.16, PAL.heartPink, 0.76],
    [205, 595, 22, -0.20, PAL.heartCoral, 0.75],
  ];
  for (const [hx, hy, hs, ha, hcol, halpha] of hearts) {
    c.drawHeart(hx, hy, hs, ha, hcol, halpha, [1.0, 0.78, 0.82]);
  }
}

function drawWaggingTail(c: Canvas) {
  // Subtle cute motion arcs behind/around the wagging tail
  c.drawPolyline(quadBezier([705, 565], [755, 525], [785, 475], 18), 3.2, [1.0, 0.97, 0.92], 0.75, 1.5);
  c.drawPolyline(quadBezier([735, 595], [785, 558], [812, 512], 18), 2.5, [1.0, 0.97, 0.92], 0.55, 1.5);

  // Fluffy raised caramel tail
  const tailPts = quadBezier([595, 720], [705, 675], [735, 555], 24);
  // Soft outline
  c.drawPolyline(tailPts, 34, PAL.outline, 0.92, 1.5);
  // Caramel fill
  c.drawPolyline(tailPts, 28, PAL.caramelBase, 1.0, 1.4);
  // Cream fluffy tip
  c.fillCircle(735, 555, 30, PAL.creamLight, 1.0, 1.4);
  c.fillCircle(725, 548, 22, [1.0, 0.99, 0.95], 0.6, 4.0);
}

function drawPuppyBodyAndPaws(c: Canvas) {
  // Chubby sitting body (smooth SDF-like layered ellipses)
  c.fillEllipse(512, 715, 148, 138, 0, PAL.outline, 0.95, 1.6);
  c.fillEllipse(512, 715, 141, 131, 0, PAL.creamBase, 1.0, 1.5);

  // Soft caramel saddle/back shading on sides
  c.fillEllipse(420, 725, 48, 86, 0.15, PAL.caramelLight, 0.42, 18);
  c.fillEllipse(604, 725, 48, 86, -0.15, PAL.caramelLight, 0.42, 18);

  // Fluffy chest tuft
  c.fillEllipse(512, 675, 76, 66, 0, PAL.creamLight, 0.95, 12);
  c.fillCircle(512, 635, 42, PAL.creamLight, 0.9, 8);

  // Hind paws tucked at the sides
  const drawHindPaw = (px: number, py: number, angle: number) => {
    c.fillEllipse(px, py, 54, 38, angle, PAL.outline, 0.95, 1.5);
    c.fillEllipse(px, py, 48, 32, angle, PAL.creamBase, 1.0, 1.4);
    c.fillEllipse(px, py - 4, 36, 20, angle, PAL.creamLight, 0.7, 6);
  };
  drawHindPaw(375, 815, -0.25);
  drawHindPaw(649, 815, 0.25);

  // Chunky front paws with cute pink toe-bean pads
  const drawFrontPaw = (px: number, py: number, tilt: number) => {
    // Leg column
    c.fillEllipse(px, py - 58, 42, 68, tilt * 0.5, PAL.outline, 0.95, 1.5);
    c.fillEllipse(px, py - 58, 36, 62, tilt * 0.5, PAL.creamBase, 1.0, 1.4);

    // Chunky paw pad
    c.fillEllipse(px, py, 48, 36, tilt, PAL.outline, 0.95, 1.5);
    c.fillEllipse(px, py, 42, 30, tilt, PAL.creamLight, 1.0, 1.4);

    // Soft pink toe-bean pads (main pad + 3 little toes)
    c.fillEllipse(px, py + 7, 16, 12, tilt, PAL.toePad, 0.95, 1.2);
    c.fillCircle(px - 17, py - 7, 6.5, PAL.toePad, 0.95, 1.1);
    c.fillCircle(px, py - 12, 7.0, PAL.toePad, 0.95, 1.1);
    c.fillCircle(px + 17, py - 7, 6.5, PAL.toePad, 0.95, 1.1);
  };
  drawFrontPaw(438, 825, -0.08);
  drawFrontPaw(586, 825, 0.08);
}

function drawPuppyHead(c: Canvas) {
  const center: Vec2 = [506, 422];
  const tilt = -0.21; // ~12 degrees cute head tilt
  const R = (p: Vec2): Vec2 => rotatePoint(p, center, tilt);

  // Floppy caramel ears behind head
  const drawEar = (ex: number, ey: number, rx: number, ry: number, earAngle: number) => {
    const ep = R([ex, ey]);
    c.fillEllipse(ep[0], ep[1], rx + 6, ry + 6, tilt + earAngle, PAL.outline, 0.95, 1.6);
    c.fillEllipse(ep[0], ep[1], rx, ry, tilt + earAngle, PAL.caramelBase, 1.0, 1.4);
    c.fillEllipse(ep[0] - Math.sin(earAngle) * 8, ep[1] - 14, rx * 0.72, ry * 0.75, tilt + earAngle, PAL.caramelLight, 0.75, 10);
  };
  drawEar(300, 410, 62, 118, 0.34);
  drawEar(712, 410, 62, 118, -0.34);

  // Clean, smooth fluffy head silhouette (no scratchy lines!)
  const cosT = Math.cos(-tilt);
  const sinT = Math.sin(-tilt);
  const pad = 260;
  const x0 = Math.max(0, Math.floor(center[0] - pad));
  const x1 = Math.min(c.w - 1, Math.ceil(center[0] + pad));
  const y0 = Math.max(0, Math.floor(center[1] - pad));
  const y1 = Math.min(c.h - 1, Math.ceil(center[1] + pad));

  for (let y = y0; y <= y1; y++) {
    const dy = y - center[1];
    for (let x = x0; x <= x1; x++) {
      const dx = x - center[0];
      const lx = dx * cosT - dy * sinT;
      const ly = dx * sinT + dy * cosT;

      // Main rounded chibi head
      const dMain = (Math.hypot(lx / 186, ly / 156) - 1) * 156;
      // Soft cheek puffs
      const dCheekL = Math.hypot(lx + 115, ly - 32) - 82;
      const dCheekR = Math.hypot(lx - 115, ly - 32) - 82;
      // Gentle crown fluff tuft
      const dTuft1 = Math.hypot(lx + 12, ly + 150) - 34;
      const dTuft2 = Math.hypot(lx - 18, ly + 144) - 28;

      let d = smin(dMain, dCheekL, 26);
      d = smin(d, dCheekR, 26);
      d = smin(d, dTuft1, 14);
      d = smin(d, dTuft2, 12);

      if (d < 8) {
        // Outer outline
        const outCov = 1 - smoothstep(4.5, 6.8, d);
        if (outCov > 0.001) {
          c.blendPixel(x, y, PAL.outline, outCov * 0.96);
        }
        // Inner fur fill with smooth 3D shading
        const inCov = 1 - smoothstep(-0.8, 0.8, d);
        if (inCov > 0.001) {
          const shade = smoothstep(-130, 150, ly);
          const hi = smoothstep(90, -140, lx * 0.4 + ly * 0.85);
          let col = mixRGB(PAL.creamBase, PAL.creamShade, shade * 0.42);
          col = mixRGB(col, PAL.creamLight, hi * 0.65);

          // Soft caramel patches around the eyes/forehead
          const patchL = Math.exp(-(Math.hypot((lx + 92) / 76, (ly + 32) / 68) ** 2) * 1.6);
          const patchR = Math.exp(-(Math.hypot((lx - 92) / 76, (ly + 32) / 68) ** 2) * 1.6);
          col = mixRGB(col, PAL.caramelLight, clamp(patchL + patchR, 0, 1) * 0.48);

          c.blendPixel(x, y, col, inCov);
        }
      }
    }
  }

  // Soft muzzle puff
  const muz = R([506, 466]);
  c.fillEllipse(muz[0], muz[1], 74, 52, tilt, PAL.creamLight, 0.96, 12);

  // Soft rosy pink blush cheeks under the eyes
  const blushL = R([378, 456]);
  const blushR = R([634, 456]);
  c.fillEllipse(blushL[0], blushL[1], 36, 22, tilt, PAL.blush, 0.56, 14);
  c.fillEllipse(blushR[0], blushR[1], 36, 22, tilt, PAL.blush, 0.56, 14);

  // Huge, round, glossy sparkling eyes with rich amber-brown iris gradient
  const drawSparklingEye = (ex: number, ey: number) => {
    const ep = R([ex, ey]);
    const r = 40;
    const ex0 = Math.max(0, Math.floor(ep[0] - r - 4));
    const ex1 = Math.min(c.w - 1, Math.ceil(ep[0] + r + 4));
    const ey0 = Math.max(0, Math.floor(ep[1] - r - 4));
    const ey1 = Math.min(c.h - 1, Math.ceil(ep[1] + r + 4));

    for (let y = ey0; y <= ey1; y++) {
      for (let x = ex0; x <= ex1; x++) {
        const dx = x - ep[0];
        const dy = y - ep[1];
        const dist = Math.hypot(dx, dy);
        if (dist < r + 2) {
          const cov = 1 - smoothstep(r - 0.8, r + 0.8, dist);
          // Rich dark-brown to warm amber-brown iris gradient toward bottom
          const t = clamp((dy + r) / (2 * r), 0, 1);
          const irisCol = mixRGB([0.09, 0.05, 0.04], [0.48, 0.24, 0.10], Math.pow(t, 1.55));
          // Deep pupil in center
          const pupil = 1 - smoothstep(18, 24, dist);
          const col = mixRGB(irisCol, [0.04, 0.02, 0.02], pupil * 0.85);
          c.blendPixel(x, y, col, cov);
        }
      }
    }

    // Multiple crisp white catchlights (sparkle!)
    c.fillEllipse(ep[0] - 13, ep[1] - 14, 11.5, 9.5, -0.35, [1, 1, 1], 0.98, 0.8);
    c.fillCircle(ep[0] + 13, ep[1] + 13, 5.2, [1, 1, 1], 0.92, 0.7);
    c.fillCircle(ep[0] + 15, ep[1] - 12, 3.2, [1, 1, 1], 0.88, 0.6);
  };
  drawSparklingEye(414, 398);
  drawSparklingEye(598, 398);

  // Cute tiny expressive eyebrows
  c.drawPolyline(quadBezier(R([390, 342]), R([414, 330]), R([438, 338]), 12), 3.6, PAL.caramelDark, 0.85, 1.2);
  c.drawPolyline(quadBezier(R([574, 338]), R([598, 330]), R([622, 342]), 12), 3.6, PAL.caramelDark, 0.85, 1.2);

  // Tiny shiny nose
  const np = R([506, 446]);
  c.fillEllipse(np[0], np[1], 22, 15, tilt, [0.12, 0.08, 0.07], 0.98, 1.1);
  c.fillEllipse(np[0] - 6, np[1] - 5, 7.5, 3.5, tilt - 0.15, [1, 0.98, 0.98], 0.88, 0.8);

  // Happy little pink tongue smile
  const tp = R([506, 492]);
  c.fillEllipse(tp[0], tp[1], 18, 20, tilt, PAL.outline, 0.92, 1.2);
  c.fillEllipse(tp[0], tp[1], 14, 16, tilt, PAL.tongue, 1.0, 1.1);
  c.drawPolyline([R([506, 478]), R([506, 498])], 1.8, PAL.tongueShade, 0.7, 1.0);

  // Clean ":3" smile curves
  c.drawPolyline(quadBezier(R([468, 474]), R([488, 492]), R([506, 468]), 14), 3.2, PAL.outline, 0.95, 1.2);
  c.drawPolyline(quadBezier(R([506, 468]), R([524, 492]), R([544, 474]), 14), 3.2, PAL.outline, 0.95, 1.2);
}

function main() {
  const canvas = new Canvas(WIDTH, HEIGHT);

  drawBackground(canvas);
  drawFloatingHearts(canvas);
  drawWaggingTail(canvas);
  drawPuppyBodyAndPaws(canvas);
  drawPuppyHead(canvas);

  const outPath = process.env.ENTRY_OUT || '/output/entry.png';
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const png = canvas.toPNG();
  fs.writeFileSync(outPath, png);
  console.log(`Wrote ${png.length} bytes (${(png.length / 1024).toFixed(1)} KiB) to ${outPath}`);
}

main();
