import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import catalogData from "./wedo45300_catalog.json";

const STUDIO_LDRAW_DIR = "D:/Studio 2.0/ldraw";
const STUDIO_COLOR_DEF_PATH = "D:/Studio 2.0/data/StudioColorDefinition.txt";
const FALLBACK_MPD_FOR_COLOURS = "D:/RekaBricks/rekastudio/public/assets/models/rover-tilt-sample.mpd";

export interface CatalogEntry {
  elementId: string;
  designId: string;
  blItemNo: string;
  qty: number;
  colour: string;
  ldrawColorCode: number;
  ldrawColorName: string;
  colorHex: string;
  category: string;
  elementName: string;
  ldrawDescription: string;
  datFile: string;
  studioDiskPath: string;
  imageUrl: string;
  bbox: {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
    sizeX: number;
    sizeY: number;
    sizeZ: number;
  };
  studCount: number;
  studs: [number, number, number][];
  holeCount: number;
  holes: [number, number, number][];
}

interface ColorInfo {
  name: string;
  rgb: [number, number, number];
  edgeRgb: [number, number, number];
  alpha: number;
}

const catalog: CatalogEntry[] = catalogData as unknown as CatalogEntry[];

let cachedFileMap: Map<string, string> | null = null;
let cachedColorTable: Record<number, ColorInfo> | null = null;
let cachedColourHeaderLines: string[] | null = null;

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, "");
  return [
    parseInt(clean.slice(0, 2), 16) || 0,
    parseInt(clean.slice(2, 4), 16) || 0,
    parseInt(clean.slice(4, 6), 16) || 0,
  ];
}

function ensureStudioIndex() {
  if (!cachedFileMap) {
    cachedFileMap = new Map<string, string>();
    const cacheFile = path.join(STUDIO_LDRAW_DIR, "cachedLibraryPath_0.txt");
    if (fs.existsSync(cacheFile)) {
      const lines = fs.readFileSync(cacheFile, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const [key, relPath] = line.split("\t");
        if (key && relPath) {
          cachedFileMap.set(key.trim().toLowerCase(), relPath.trim());
        }
      }
    }
  }

  if (!cachedColorTable || !cachedColourHeaderLines) {
    cachedColorTable = {};
    cachedColourHeaderLines = [];

    if (fs.existsSync(FALLBACK_MPD_FOR_COLOURS)) {
      const mpdLines = fs.readFileSync(FALLBACK_MPD_FOR_COLOURS, "utf8").split(/\r?\n/);
      for (const l of mpdLines) {
        const trimmed = l.trim();
        if (trimmed.startsWith("0 !COLOUR ")) {
          cachedColourHeaderLines.push(trimmed);
          const m = trimmed.match(
            /^0 !COLOUR\s+(\S+)\s+CODE\s+(\d+)\s+VALUE\s+#([0-9A-Fa-f]{6})\s+EDGE\s+#([0-9A-Fa-f]{6})(?:.*?ALPHA\s+(\d+))?/
          );
          if (m) {
            const code = parseInt(m[2], 10);
            cachedColorTable[code] = {
              name: m[1],
              rgb: hexToRgb(m[3]),
              edgeRgb: hexToRgb(m[4]),
              alpha: m[5] ? parseInt(m[5], 10) : 255,
            };
          }
        }
      }
    }

    if (Object.keys(cachedColorTable).length === 0 && fs.existsSync(STUDIO_COLOR_DEF_PATH)) {
      const lines = fs.readFileSync(STUDIO_COLOR_DEF_PATH, "utf8").split(/\r?\n/).slice(1);
      for (const l of lines) {
        const cols = l.split("\t");
        if (cols.length < 10) continue;
        const code = parseInt(cols[2], 10);
        const name = cols[6]?.trim() || cols[4]?.trim() || `Color_${code}`;
        const hex = cols[8]?.trim() || "#CCCCCC";
        const alphaFloat = parseFloat(cols[9] || "1");
        if (!Number.isNaN(code) && !(code in cachedColorTable)) {
          const alpha = Math.round(Math.min(1, Math.max(0, alphaFloat)) * 255);
          cachedColorTable[code] = {
            name,
            rgb: hexToRgb(hex),
            edgeRgb: [51, 51, 51],
            alpha,
          };
          const alphaClause = alpha < 255 ? ` ALPHA ${alpha}` : "";
          cachedColourHeaderLines.push(
            `0 !COLOUR ${name} CODE ${code} VALUE ${hex} EDGE #333333${alphaClause}`
          );
        }
      }
    }
  }
}

export function normalizeLDrawLoaderFileName(rawName: string): string {
  const cleaned = rawName.trim().replace(/\\/g, "/");
  if (cleaned.startsWith("s/")) return `parts/${cleaned}`;
  if (cleaned.startsWith("48/")) return `p/${cleaned}`;
  if (cleaned.startsWith("8/")) return `p/${cleaned}`;
  return cleaned;
}

export function resolveLocalLDrawPath(rawName: string): string | null {
  ensureStudioIndex();
  const cleaned = rawName.trim().replace(/\\/g, "/");
  const lower = cleaned.toLowerCase();
  const candidates = [
    lower,
    lower.startsWith("parts/s/") ? lower.slice(6) : null,
    lower.startsWith("p/48/") ? lower.slice(2) : null,
    lower.startsWith("p/8/") ? lower.slice(2) : null,
    lower.startsWith("s/") ? `parts/${lower}` : null,
    lower.startsWith("48/") ? `p/${lower}` : null,
    lower.startsWith("8/") ? `p/${lower}` : null,
  ].filter(Boolean) as string[];

  for (const c of candidates) {
    const mapped = cachedFileMap?.get(c);
    if (mapped) {
      const full = path.join(STUDIO_LDRAW_DIR, mapped);
      if (fs.existsSync(full)) return full;
    }
  }

  for (const dir of ["parts", "p", "UnOfficial/parts", "UnOfficial/p", "LEGO", ""]) {
    for (const c of candidates) {
      const full = dir ? path.join(STUDIO_LDRAW_DIR, dir, c) : path.join(STUDIO_LDRAW_DIR, c);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    }
  }
  return null;
}

function mulMat4(A: number[], B: number[]): number[] {
  const C = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      C[r * 4 + c] =
        A[r * 4 + 0] * B[0 * 4 + c] +
        A[r * 4 + 1] * B[1 * 4 + c] +
        A[r * 4 + 2] * B[2 * 4 + c] +
        A[r * 4 + 3] * B[3 * 4 + c];
    }
  }
  return C;
}

function transformPt(M: number[], x: number, y: number, z: number): [number, number, number] {
  return [
    +(M[0] * x + M[1] * y + M[2] * z + M[3]).toFixed(2),
    +(M[4] * x + M[5] * y + M[6] * z + M[7]).toFixed(2),
    +(M[8] * x + M[9] * y + M[10] * z + M[11]).toFixed(2),
  ];
}

function encodePngRGBA(width: number, height: number, rgba: Buffer): Buffer {
  const rawData = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    rawData[rowStart] = 0;
    rgba.copy(rawData, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const compressed = zlib.deflateSync(rawData, { level: 6 });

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
    const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData), 0);
    return Buffer.concat([len, typeAndData, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

export interface StepPlacementSummary {
  step: number;
  line: string;
  part: string;
  colorCode: number;
  position: [number, number, number];
  worldBBox: {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
  };
}

export function renderLDrawToPngAndAnalyze(
  ldrText: string,
  options: {
    width?: number;
    height?: number;
    stepNumber?: number;
    showAxes?: boolean;
    yawDeg?: number;
    pitchDeg?: number;
    highlightCurrentStep?: boolean;
  } = {}
): {
  pngBuffer: Buffer;
  totalSteps: number;
  activeStep: number;
  placements: StepPlacementSummary[];
  overallBBox: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
} {
  ensureStudioIndex();
  const colorTable = cachedColorTable!;
  const outW = options.width || 720;
  const outH = options.height || 540;
  const ss = 2;
  const W = outW * ss;
  const H = outH * ss;
  const showAxes = options.showAxes ?? true;
  const yawDeg = options.yawDeg ?? -35;
  const pitchDeg = options.pitchDeg ?? 30;
  const highlightCurrentStep = options.highlightCurrentStep ?? false;

  const embedded = new Map<string, string[]>();
  let mainLines: string[] = [];
  const allLines = ldrText.replace(/\r\n/g, "\n").split("\n");
  if (allLines.some((l) => l.trim().startsWith("0 FILE "))) {
    let curName: string | null = null;
    let buf: string[] = [];
    let isFirst = true;
    const commit = () => {
      if (!curName) return;
      if (isFirst) {
        mainLines = buf.slice();
        isFirst = false;
      }
      embedded.set(curName.toLowerCase().replace(/\\/g, "/"), buf.slice());
    };
    for (const l of allLines) {
      if (l.trim().startsWith("0 FILE ")) {
        commit();
        curName = l.trim().slice(7).trim();
        buf = [];
      } else {
        buf.push(l);
      }
    }
    commit();
  } else {
    mainLines = allLines;
  }

  let totalSteps = 1;
  for (const l of mainLines) {
    if (l.trim() === "0 STEP") totalSteps++;
  }
  const targetStep = options.stepNumber ? Math.min(options.stepNumber, totalSteps) : totalSteps;

  interface Tri {
    p1: [number, number, number];
    p2: [number, number, number];
    p3: [number, number, number];
    rgb: [number, number, number];
    alpha: number;
    step: number;
  }
  interface Edge {
    p1: [number, number, number];
    p2: [number, number, number];
    rgb: [number, number, number];
    step: number;
  }

  const tris: Tri[] = [];
  const edges: Edge[] = [];
  const placements: StepPlacementSummary[] = [];

  function resolveColor(code: number, inheritedColor: number): number {
    if (code === 16) return inheritedColor;
    if (code === 24) {
      return colorTable[inheritedColor] ? -(inheritedColor + 10000) : 24;
    }
    return code;
  }

  function getRgb(code: number, isEdge = false): [number, number, number] {
    if (code < -9999) {
      const orig = -(code + 10000);
      return colorTable[orig]?.edgeRgb || [40, 40, 40];
    }
    const c = colorTable[code];
    if (!c) return isEdge ? [40, 40, 40] : [200, 200, 200];
    return isEdge ? c.edgeRgb : c.rgb;
  }

  function getLinesForFile(fileName: string): string[] | null {
    const clean = fileName.trim().replace(/\\/g, "/").toLowerCase();
    if (embedded.has(clean)) return embedded.get(clean)!;
    if (clean.startsWith("s/") && embedded.has(`parts/${clean}`)) return embedded.get(`parts/${clean}`)!;
    if (clean.startsWith("48/") && embedded.has(`p/${clean}`)) return embedded.get(`p/${clean}`)!;
    const p = resolveLocalLDrawPath(fileName);
    if (p && fs.existsSync(p)) return fs.readFileSync(p, "utf8").split(/\r?\n/);
    return null;
  }

  function walkLines(
    lines: string[] | null,
    M: number[],
    inheritedCol: number,
    isRoot: boolean,
    stepNum: number,
    depth: number,
    partBBox?: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }
  ) {
    if (depth > 14 || !lines) return;
    let curStep = stepNum;

    const expandBBox = (pt: [number, number, number]) => {
      if (!partBBox) return;
      if (pt[0] < partBBox.minX) partBBox.minX = pt[0];
      if (pt[1] < partBBox.minY) partBBox.minY = pt[1];
      if (pt[2] < partBBox.minZ) partBBox.minZ = pt[2];
      if (pt[0] > partBBox.maxX) partBBox.maxX = pt[0];
      if (pt[1] > partBBox.maxY) partBBox.maxY = pt[1];
      if (pt[2] > partBBox.maxZ) partBBox.maxZ = pt[2];
    };

    for (const rawLine of lines) {
      const l = rawLine.trim();
      if (!l) continue;
      if (l === "0 STEP") {
        if (isRoot) {
          curStep++;
          if (curStep > targetStep) break;
        }
        continue;
      }
      if (l.startsWith("0")) continue;
      const t = l.split(/\s+/);
      const type = t[0];
      const rawCol = parseInt(t[1], 10);
      const col = resolveColor(rawCol, inheritedCol);

      if (type === "1" && t.length >= 15) {
        const tx = parseFloat(t[2]),
          ty = parseFloat(t[3]),
          tz = parseFloat(t[4]);
        const a = parseFloat(t[5]),
          b = parseFloat(t[6]),
          c = parseFloat(t[7]);
        const d = parseFloat(t[8]),
          e = parseFloat(t[9]),
          f = parseFloat(t[10]);
        const g = parseFloat(t[11]),
          h = parseFloat(t[12]),
          k = parseFloat(t[13]);
        const subFile = t.slice(14).join(" ");
        const childM = [a, b, c, tx, d, e, f, ty, g, h, k, tz, 0, 0, 0, 1];
        const nextM = mulMat4(M, childM);
        const childLines = getLinesForFile(subFile);

        if (isRoot) {
          const bbox = {
            minX: Infinity,
            minY: Infinity,
            minZ: Infinity,
            maxX: -Infinity,
            maxY: -Infinity,
            maxZ: -Infinity,
          };
          walkLines(childLines, nextM, col, false, curStep, depth + 1, bbox);
          placements.push({
            step: curStep,
            line: l,
            part: subFile,
            colorCode: col,
            position: [tx, ty, tz],
            worldBBox: bbox,
          });
        } else {
          walkLines(childLines, nextM, col, false, curStep, depth + 1, partBBox);
        }
      } else if (type === "2" && t.length >= 8) {
        const p1 = transformPt(M, parseFloat(t[2]), parseFloat(t[3]), parseFloat(t[4]));
        const p2 = transformPt(M, parseFloat(t[5]), parseFloat(t[6]), parseFloat(t[7]));
        expandBBox(p1);
        expandBBox(p2);
        edges.push({ p1, p2, rgb: getRgb(col, true), step: curStep });
      } else if (type === "3" && t.length >= 11) {
        const p1 = transformPt(M, parseFloat(t[2]), parseFloat(t[3]), parseFloat(t[4]));
        const p2 = transformPt(M, parseFloat(t[5]), parseFloat(t[6]), parseFloat(t[7]));
        const p3 = transformPt(M, parseFloat(t[8]), parseFloat(t[9]), parseFloat(t[10]));
        expandBBox(p1);
        expandBBox(p2);
        expandBBox(p3);
        tris.push({
          p1,
          p2,
          p3,
          rgb: getRgb(col, false),
          alpha: colorTable[col]?.alpha ?? 255,
          step: curStep,
        });
      } else if (type === "4" && t.length >= 14) {
        const p1 = transformPt(M, parseFloat(t[2]), parseFloat(t[3]), parseFloat(t[4]));
        const p2 = transformPt(M, parseFloat(t[5]), parseFloat(t[6]), parseFloat(t[7]));
        const p3 = transformPt(M, parseFloat(t[8]), parseFloat(t[9]), parseFloat(t[10]));
        const p4 = transformPt(M, parseFloat(t[11]), parseFloat(t[12]), parseFloat(t[13]));
        expandBBox(p1);
        expandBBox(p2);
        expandBBox(p3);
        expandBBox(p4);
        const rgb = getRgb(col, false);
        const alpha = colorTable[col]?.alpha ?? 255;
        tris.push({ p1, p2, p3, rgb, alpha, step: curStep });
        tris.push({ p1, p2: p3, p3: p4, rgb, alpha, step: curStep });
      }
    }
  }

  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  walkLines(mainLines, I, 15, true, 1, 0);

  let wMinX = Infinity,
    wMinY = Infinity,
    wMinZ = Infinity,
    wMaxX = -Infinity,
    wMaxY = -Infinity,
    wMaxZ = -Infinity;
  for (const t of tris) {
    for (const p of [t.p1, t.p2, t.p3]) {
      if (p[0] < wMinX) wMinX = p[0];
      if (p[1] < wMinY) wMinY = p[1];
      if (p[2] < wMinZ) wMinZ = p[2];
      if (p[0] > wMaxX) wMaxX = p[0];
      if (p[1] > wMaxY) wMaxY = p[1];
      if (p[2] > wMaxZ) wMaxZ = p[2];
    }
  }

  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const cy = Math.cos(yaw),
    sy = Math.sin(yaw);
  const cp = Math.cos(pitch),
    sp = Math.sin(pitch);

  function projectVec([x, y, z]: [number, number, number]): [number, number, number] {
    const x1 = x * cy - z * sy;
    const z1 = x * sy + z * cy;
    const sx = x1;
    const syScreen = y * cp - z1 * sp;
    const szDepth = y * sp + z1 * cp;
    return [sx, syScreen, szDepth];
  }

  let minSX = Infinity,
    minSY = Infinity,
    maxSX = -Infinity,
    maxSY = -Infinity;
  for (const t of tris) {
    for (const p of [t.p1, t.p2, t.p3]) {
      const [sx, sy] = projectVec(p);
      if (sx < minSX) minSX = sx;
      if (sy < minSY) minSY = sy;
      if (sx > maxSX) maxSX = sx;
      if (sy > maxSY) maxSY = sy;
    }
  }
  if (!Number.isFinite(minSX)) {
    minSX = -50;
    maxSX = 50;
    minSY = -50;
    maxSY = 50;
  }

  const pad = showAxes ? 0.72 : 0.84;
  const spanX = Math.max(maxSX - minSX, 20);
  const spanY = Math.max(maxSY - minSY, 20);
  const scale = Math.min((W * pad) / spanX, (H * pad) / spanY);
  const cxWorld = (minSX + maxSX) / 2;
  const cyWorld = (minSY + maxSY) / 2;

  function toScreen(pt: [number, number, number]): [number, number, number] {
    const [sx, sy, sz] = projectVec(pt);
    return [(sx - cxWorld) * scale + W / 2, (sy - cyWorld) * scale + H / 2, sz];
  }

  const rgba = Buffer.alloc(W * H * 4, 255);
  const zbuf = new Float32Array(W * H).fill(Infinity);
  const lx = -0.45,
    ly = -0.75,
    lz = -0.48;

  for (const t of tris) {
    const ux = t.p2[0] - t.p1[0],
      uy = t.p2[1] - t.p1[1],
      uz = t.p2[2] - t.p1[2];
    const vx = t.p3[0] - t.p1[0],
      vy = t.p3[1] - t.p1[1],
      vz = t.p3[2] - t.p1[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nlen = Math.hypot(nx, ny, nz) || 1;
    nx /= nlen;
    ny /= nlen;
    nz /= nlen;
    const dot = Math.abs(nx * lx + ny * ly + nz * lz);
    const shade = 0.68 + 0.35 * dot;
    let r = Math.min(255, Math.round(t.rgb[0] * shade));
    let g = Math.min(255, Math.round(t.rgb[1] * shade));
    let b = Math.min(255, Math.round(t.rgb[2] * shade));

    if (highlightCurrentStep && totalSteps > 1 && t.step < targetStep) {
      r = Math.round(r * 0.55 + 255 * 0.45);
      g = Math.round(g * 0.55 + 255 * 0.45);
      b = Math.round(b * 0.55 + 255 * 0.45);
    }

    const v1 = toScreen(t.p1);
    const v2 = toScreen(t.p2);
    const v3 = toScreen(t.p3);

    const x0 = Math.max(0, Math.floor(Math.min(v1[0], v2[0], v3[0])));
    const x1 = Math.min(W - 1, Math.ceil(Math.max(v1[0], v2[0], v3[0])));
    const y0 = Math.max(0, Math.floor(Math.min(v1[1], v2[1], v3[1])));
    const y1 = Math.min(H - 1, Math.ceil(Math.max(v1[1], v2[1], v3[1])));

    const denom = (v2[1] - v3[1]) * (v1[0] - v3[0]) + (v3[0] - v2[0]) * (v1[1] - v3[1]);
    if (Math.abs(denom) < 1e-5) continue;
    const invDenom = 1 / denom;

    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const w1 = ((v2[1] - v3[1]) * (px - v3[0]) + (v3[0] - v2[0]) * (py - v3[1])) * invDenom;
        const w2 = ((v3[1] - v1[1]) * (px - v3[0]) + (v1[0] - v3[0]) * (py - v3[1])) * invDenom;
        const w3 = 1 - w1 - w2;
        if (w1 >= -1e-4 && w2 >= -1e-4 && w3 >= -1e-4) {
          const z = w1 * v1[2] + w2 * v2[2] + w3 * v3[2];
          const idx = py * W + px;
          if (z < zbuf[idx]) {
            zbuf[idx] = z;
            const pIdx = idx * 4;
            if (t.alpha < 255) {
              const a = t.alpha / 255;
              rgba[pIdx] = Math.round(r * a + rgba[pIdx] * (1 - a));
              rgba[pIdx + 1] = Math.round(g * a + rgba[pIdx + 1] * (1 - a));
              rgba[pIdx + 2] = Math.round(b * a + rgba[pIdx + 2] * (1 - a));
            } else {
              rgba[pIdx] = r;
              rgba[pIdx + 1] = g;
              rgba[pIdx + 2] = b;
            }
          }
        }
      }
    }
  }

  function drawLine3D(
    p1: [number, number, number],
    p2: [number, number, number],
    rgb: [number, number, number],
    thickness = 2,
    ignoreZ = false
  ) {
    const s1 = toScreen(p1);
    const s2 = toScreen(p2);
    const dx = s2[0] - s1[0],
      dy = s2[1] - s1[1];
    const steps = Math.max(Math.ceil(Math.hypot(dx, dy)), 1);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = Math.round(s1[0] + dx * t);
      const y = Math.round(s1[1] + dy * t);
      const z = s1[2] + (s2[2] - s1[2]) * t - 1.5;
      for (let oy = -thickness + 1; oy < thickness; oy++) {
        for (let ox = -thickness + 1; ox < thickness; ox++) {
          const px = x + ox,
            py = y + oy;
          if (px >= 0 && px < W && py >= 0 && py < H) {
            const idx = py * W + px;
            if (ignoreZ || z <= zbuf[idx]) {
              const pIdx = idx * 4;
              rgba[pIdx] = rgb[0];
              rgba[pIdx + 1] = rgb[1];
              rgba[pIdx + 2] = rgb[2];
            }
          }
        }
      }
    }
  }

  for (const e of edges) {
    drawLine3D(e.p1, e.p2, e.rgb, 2, false);
  }

  if (showAxes) {
    drawLine3D([0, 0, 0], [80, 0, 0], [220, 38, 38], 3, true); // +X Red
    drawLine3D([0, 0, 0], [0, -80, 0], [22, 163, 74], 3, true); // -Y (Up) Green
    drawLine3D([0, 0, 0], [0, 0, 80], [37, 99, 235], 3, true); // +Z Blue
  }

  const finalRgba = Buffer.alloc(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      let r = 0,
        g = 0,
        b = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const idx = ((y * ss + sy) * W + (x * ss + sx)) * 4;
          r += rgba[idx];
          g += rgba[idx + 1];
          b += rgba[idx + 2];
        }
      }
      const oIdx = (y * outW + x) * 4;
      finalRgba[oIdx] = r >> 2;
      finalRgba[oIdx + 1] = g >> 2;
      finalRgba[oIdx + 2] = b >> 2;
      finalRgba[oIdx + 3] = 255;
    }
  }

  return {
    pngBuffer: encodePngRGBA(outW, outH, finalRgba),
    totalSteps,
    activeStep: targetStep,
    placements: placements.filter((p) => p.step === targetStep),
    overallBBox: {
      minX: +wMinX.toFixed(1),
      minY: +wMinY.toFixed(1),
      minZ: +wMinZ.toFixed(1),
      maxX: +wMaxX.toFixed(1),
      maxY: +wMaxY.toFixed(1),
      maxZ: +wMaxZ.toFixed(1),
    },
  };
}

export function packLDrawMpdOffline(inputLdrText: string, mainModelName = "main.ldr"): {
  mpdContent: string;
  embeddedCount: number;
  missingParts: string[];
} {
  ensureStudioIndex();
  const colourLines = cachedColourHeaderLines!;

  const extractRefs = (text: string): string[] => {
    const refs: string[] = [];
    for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
      const l = raw.trim();
      if (!l.startsWith("1 ")) continue;
      const tokens = l.split(/\s+/);
      if (tokens.length < 15) continue;
      refs.push(normalizeLDrawLoaderFileName(tokens.slice(14).join(" ")));
    }
    return refs;
  };

  const embeddedFiles = new Map<string, { canonicalName: string; content: string }>();
  let mainFileName = mainModelName;
  let mainFileLines: string[] = [];

  const rawLines = inputLdrText.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.some((l) => l.trim().startsWith("0 FILE "))) {
    let curName: string | null = null;
    let buf: string[] = [];
    let isFirst = true;
    const commit = () => {
      if (!curName) return;
      const norm = normalizeLDrawLoaderFileName(curName);
      const body = buf.join("\n").trim();
      if (isFirst) {
        mainFileName = norm;
        mainFileLines = body.split("\n").filter((l) => !l.trim().startsWith("0 !COLOUR "));
        isFirst = false;
      } else {
        embeddedFiles.set(norm.toLowerCase(), { canonicalName: norm, content: body });
      }
    };
    for (const l of rawLines) {
      if (l.trim().startsWith("0 FILE ")) {
        commit();
        curName = l.trim().slice(7).trim();
        buf = [];
      } else {
        buf.push(l);
      }
    }
    commit();
  } else {
    mainFileLines = rawLines.filter((l) => !l.trim().startsWith("0 !COLOUR "));
  }

  const queue: string[] = [...extractRefs(mainFileLines.join("\n"))];
  for (const item of embeddedFiles.values()) {
    queue.push(...extractRefs(item.content));
  }

  const missingParts: string[] = [];
  while (queue.length > 0) {
    const next = queue.shift()!;
    const key = next.toLowerCase();
    if (embeddedFiles.has(key)) continue;

    const localPath = resolveLocalLDrawPath(next);
    if (!localPath || !fs.existsSync(localPath)) {
      if (!missingParts.includes(next)) missingParts.push(next);
      continue;
    }

    const content = fs
      .readFileSync(localPath, "utf8")
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter((l) => !l.trim().startsWith("0 FILE ") && l.trim() !== "0 NOFILE")
      .join("\n")
      .trim();

    embeddedFiles.set(key, { canonicalName: next, content });
    for (const child of extractRefs(content)) {
      if (!embeddedFiles.has(child.toLowerCase())) {
        queue.push(child);
      }
    }
  }

  const outChunks: string[] = [];
  outChunks.push(`0 FILE ${mainFileName}`);
  outChunks.push(...colourLines);
  outChunks.push(...mainFileLines);

  for (const entry of embeddedFiles.values()) {
    let content = entry.content;
    if (!content.includes("!LDRAW_ORG")) {
      const orgType = entry.canonicalName.startsWith("parts/s/") ? "Subpart" : "Part";
      content = `0 !LDRAW_ORG ${orgType}\n${content}`;
    }
    outChunks.push(`\n0 FILE ${entry.canonicalName}\n${content}`);
  }

  return {
    mpdContent: outChunks.join("\n") + "\n",
    embeddedCount: embeddedFiles.size + 1,
    missingParts,
  };
}

export default function (pi: ExtensionAPI) {
  const { z } = pi.zod;

  pi.registerTool({
    name: "ldraw_lookup_part",
    label: "LDraw Lookup WeDo 45300 Part",
    description:
      "Search the LEGO Education WeDo 2.0 (45300-1) 104-part catalog by keyword, colour, category, designId, or elementId. Returns exact .dat filename, LDraw color code, LDU bounding box, and stud/hole coordinates.",
    parameters: z.object({
      query: z
        .string()
        .optional()
        .describe("Search keyword (e.g. '1x12', '2x4', 'plate', 'gear', 'axle', 'motor', 'hub', '3895')"),
      colour: z
        .string()
        .optional()
        .describe("Filter by color name or LDraw color name (e.g. 'Lime', 'Orange', 'Bright Green', 'White', 'Black', 'Azure')"),
      category: z
        .string()
        .optional()
        .describe("Filter by category (e.g. 'Bricks', 'Plates', 'Connectors', 'Technic Beams', 'Vehicles & Transportation', 'Power Functions')"),
    }),
    async execute(_id, params) {
      const { query, colour, category } = params as {
        query?: string;
        colour?: string;
        category?: string;
      };
      const q = (query || "").trim().toLowerCase();
      const col = (colour || "").trim().toLowerCase();
      const cat = (category || "").trim().toLowerCase();

      const matches = catalog.filter((item) => {
        if (col) {
          const matchCol =
            item.colour.toLowerCase().includes(col) ||
            item.ldrawColorName.toLowerCase().includes(col) ||
            String(item.ldrawColorCode) === col;
          if (!matchCol) return false;
        }
        if (cat && !item.category.toLowerCase().includes(cat)) return false;
        if (q) {
          const hay = [
            item.elementId,
            item.designId,
            item.blItemNo,
            item.datFile,
            item.elementName,
            item.ldrawDescription,
            item.category,
          ]
            .join(" ")
            .toLowerCase();
          const tokens = q.split(/\s+/);
          if (!tokens.every((tok) => hay.includes(tok))) return false;
        }
        return true;
      });

      const summary = matches.map((m) => ({
        elementId: m.elementId,
        designId: m.designId,
        datFile: m.datFile,
        ldrawDescription: m.ldrawDescription,
        elementName: m.elementName,
        colour: m.colour,
        ldrawColorCode: m.ldrawColorCode,
        ldrawColorName: m.ldrawColorName,
        qtyInSet: m.qty,
        bbox: m.bbox,
        studCount: m.studCount,
        studsSample: m.studs.slice(0, 8),
        holeCount: m.holeCount,
        holesSample: m.holes.slice(0, 8),
      }));

      return {
        content: [
          {
            type: "text",
            text: `Found ${matches.length} matching part(s) in WeDo 2.0 (45300-1) catalog:\n${JSON.stringify(
              summary,
              null,
              2
            )}`,
          },
        ],
        details: { count: matches.length },
      };
    },
  });

  pi.registerTool({
    name: "ldraw_inspect_part",
    label: "LDraw 3D Inspect Part & Orientation",
    description:
      "Inspect a single LDraw .dat part at a given color and 3x3 rotation matrix. Returns its transformed LDU bounding box, stud/hole coordinates, and a rendered 3D isometric PNG with +X (Red), -Y Up (Green), and +Z (Blue) axis arrows.",
    parameters: z.object({
      datFile: z.string().describe("LDraw .dat filename (e.g. '3895.dat', '3709b.dat', '32526.dat')"),
      colorCode: z.number().optional().default(15).describe("LDraw color code (default 15 White)"),
      matrix: z
        .string()
        .optional()
        .default("1 0 0 0 1 0 0 0 1")
        .describe("9-number 3x3 rotation matrix 'a b c d e f g h i' (default identity '1 0 0 0 1 0 0 0 1')"),
      yawDeg: z.number().optional().default(-35).describe("Camera yaw in degrees (default -35)"),
      pitchDeg: z.number().optional().default(30).describe("Camera pitch in degrees (default 30)"),
    }),
    async execute(_id, params) {
      const {
        datFile,
        colorCode = 15,
        matrix = "1 0 0 0 1 0 0 0 1",
        yawDeg = -35,
        pitchDeg = 30,
      } = params as {
        datFile: string;
        colorCode?: number;
        matrix?: string;
        yawDeg?: number;
        pitchDeg?: number;
      };

      const ldrLine = `1 ${colorCode} 0 0 0 ${matrix.trim()} ${datFile.trim()}`;
      const res = renderLDrawToPngAndAnalyze(ldrLine, {
        width: 560,
        height: 440,
        showAxes: true,
        yawDeg,
        pitchDeg,
      });

      const catEntry = catalog.find(
        (c) => c.datFile.toLowerCase() === datFile.trim().toLowerCase()
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                datFile,
                matrix,
                worldBBoxAtOrigin: res.overallBBox,
                axisLegend: {
                  "+X (Red line)": "LDraw +X axis (1 stud = 20 LDU)",
                  "-Y (Green line UP)": "LDraw -Y axis points UP (1 plate = 8 LDU, 1 brick = 24 LDU)",
                  "+Z (Blue line)": "LDraw +Z axis (1 stud = 20 LDU)",
                },
                catalogMetadata: catEntry
                  ? {
                      ldrawDescription: catEntry.ldrawDescription,
                      unrotatedStuds: catEntry.studs,
                      unrotatedHoles: catEntry.holes,
                    }
                  : null,
              },
              null,
              2
            ),
          },
          {
            type: "image",
            mimeType: "image/png",
            data: res.pngBuffer.toString("base64"),
          },
        ],
        details: { datFile, bbox: res.overallBBox },
      };
    },
  });

  pi.registerTool({
    name: "ldraw_render_step",
    label: "LDraw Render & Verify Step",
    description:
      "Render an LDraw .ldr or .mpd model up to a specific stepNumber into a 2x-supersampled 3D isometric PNG with world bounding-box diagnostics for every part placed in that step. IMPORTANT: Always build and verify ONE STEP AT A TIME (Step 1 -> ldraw_render_step -> Step 2 -> ldraw_render_step) and pass instructionImagePath to compare exposed stud/hole counts before advancing.",
    parameters: z.object({
      ldrPath: z.string().optional().describe("Path to .ldr or .mpd file"),
      ldrContent: z.string().optional().describe("Inline LDraw content (if ldrPath not provided)"),
      stepNumber: z
        .number()
        .optional()
        .describe("1-based step number to render up to (omit for final step)"),
      instructionImagePath: z
        .string()
        .optional()
        .describe("Optional path to the reference LEGO instruction page PNG/JPG for side-by-side visual stud-count verification"),
      yawDeg: z
        .number()
        .optional()
        .default(-35)
        .describe("Camera azimuth angle in degrees (default -35 matches LEGO WeDo 2.0 booklet)"),
      pitchDeg: z
        .number()
        .optional()
        .default(30)
        .describe("Camera elevation angle in degrees (default 30)"),
      showAxes: z
        .boolean()
        .optional()
        .default(true)
        .describe("Draw +X (Red), -Y Up (Green), +Z (Blue) axes from world origin (0,0,0)"),
      highlightCurrentStep: z
        .boolean()
        .optional()
        .default(false)
        .describe("Fade previous steps slightly so newly added parts in stepNumber stand out"),
      savePngPath: z
        .string()
        .optional()
        .describe("Optional file path to save the rendered PNG on disk"),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const {
        ldrPath,
        ldrContent,
        stepNumber,
        instructionImagePath,
        yawDeg = -35,
        pitchDeg = 30,
        showAxes = true,
        highlightCurrentStep = false,
        savePngPath,
      } = params as {
        ldrPath?: string;
        ldrContent?: string;
        stepNumber?: number;
        instructionImagePath?: string;
        yawDeg?: number;
        pitchDeg?: number;
        showAxes?: boolean;
        highlightCurrentStep?: boolean;
        savePngPath?: string;
      };

      const rawText = ldrPath
        ? fs.readFileSync(path.resolve(ctx.cwd, ldrPath), "utf8")
        : ldrContent || "";
      if (!rawText.trim()) {
        return {
          content: [{ type: "text", text: "Error: Provide either ldrPath or ldrContent." }],
          isError: true,
        };
      }

      const res = renderLDrawToPngAndAnalyze(rawText, {
        stepNumber,
        yawDeg,
        pitchDeg,
        showAxes,
        highlightCurrentStep,
      });

      if (savePngPath) {
        const outAbs = path.resolve(ctx.cwd, savePngPath);
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, res.pngBuffer);
      }

      const contentItems: Array<
        | { type: "text"; text: string }
        | { type: "image"; mimeType: string; data: string }
      > = [
        {
          type: "text",
          text: JSON.stringify(
            {
              renderedStep: `${res.activeStep} / ${res.totalSteps}`,
              verificationChecklist: [
                "1. Count exposed studs/holes on the left, middle, and right of each beam.",
                "2. Check flush edges and part orientations against the reference instruction page.",
                "3. Fix any 1-stud (20 LDU) or 1-plate (8 LDU) offset on THIS step before moving to the next step.",
              ],
              overallWorldBBox: res.overallBBox,
              activeStepPlacements: res.placements,
            },
            null,
            2
          ),
        },
      ];

      if (instructionImagePath) {
        const instrAbs = path.resolve(ctx.cwd, instructionImagePath);
        if (fs.existsSync(instrAbs)) {
          const ext = path.extname(instrAbs).toLowerCase();
          const mimeType = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "image/png";
          contentItems.push({
            type: "image",
            mimeType,
            data: fs.readFileSync(instrAbs).toString("base64"),
          });
        }
      }

      contentItems.push({
        type: "image",
        mimeType: "image/png",
        data: res.pngBuffer.toString("base64"),
      });

      return {
        content: contentItems,
        details: { activeStep: res.activeStep, totalSteps: res.totalSteps },
      };
    },
  });

  pi.registerTool({
    name: "ldraw_pack_mpd",
    label: "LDraw Pack Self-Contained Offline MPD",
    description:
      "Bundle an LDraw .ldr/.mpd file with LDConfig.ldr colours and all recursively referenced .dat parts/subparts/primitives from local D:/Studio 2.0/ldraw/ into a single 100% offline-ready .mpd file for Three.js LDrawLoader.",
    parameters: z.object({
      inputLdrPath: z.string().describe("Path to source .ldr or .mpd file"),
      outputMpdPath: z.string().describe("Destination path for self-contained .mpd file"),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const { inputLdrPath, outputMpdPath } = params as {
        inputLdrPath: string;
        outputMpdPath: string;
      };
      const inAbs = path.resolve(ctx.cwd, inputLdrPath);
      const outAbs = path.resolve(ctx.cwd, outputMpdPath);
      const rawText = fs.readFileSync(inAbs, "utf8");
      const packed = packLDrawMpdOffline(rawText, path.basename(inAbs));

      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, packed.mpdContent, "utf8");
      const sizeKb = (Buffer.byteLength(packed.mpdContent, "utf8") / 1024).toFixed(1);

      return {
        content: [
          {
            type: "text",
            text: `Packed self-contained MPD written to ${outAbs} (${sizeKb} KB, ${packed.embeddedCount} embedded files, missing: ${
              packed.missingParts.length ? packed.missingParts.join(", ") : "none"
            })`,
          },
        ],
        details: {
          outputMpdPath: outAbs,
          sizeKb: Number(sizeKb),
          embeddedCount: packed.embeddedCount,
          missingParts: packed.missingParts,
        },
      };
    },
  });
}
