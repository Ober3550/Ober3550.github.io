// Planet export viewer: renders an export (src/export.zig, docs/export.md)
// as the icosphere it came from, with WebGPU. The height and class PNGs are
// decoded exactly (png.js) and sampled per texel on the GPU; clicking picks
// a tile region (the same tile coordinates the PNGs use), outlined in
// wireframe, and its slice of each layer can be saved.

import { decodePng, encodePng } from './png.js';

const params = new URLSearchParams(location.search);
// ?gen=ID: a published generation (the site's g/ID/); ?data=URL: any export folder.
const GEN = params.get('gen');
const DATA = (GEN ? `../g/${encodeURIComponent(GEN)}/` : params.get('data') || 'data/').replace(/\/?$/, '/');
const MESH = 257; // vertices per tile side
const FOV = 45 * Math.PI / 180;
const TILE_ARC = 1.1071487177940904; // radians per tile side
const BIOMES = 14, COVERS = 14;

const $ = (id) => document.getElementById(id);
const status = (s) => { $('status').textContent = s; };

// ── Small vector and matrix helpers ─────────────────────────────────────────

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => scale(a, 1 / len(a));

function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, far / (near - far), -1, 0, 0, near * far / (near - far), 0];
}
function lookAt(eye, target, up) {
  const z = norm(sub(eye, target)), x = norm(cross(up, z)), y = cross(z, x);
  return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1];
}
function mul(a, b) {
  const r = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) r[c * 4 + row] += a[k * 4 + row] * b[c * 4 + k];
  return r;
}

// ── The export ──────────────────────────────────────────────────────────────

let meta, n, corners, heightTiles = [], classTiles = [], palette, alpha, classByIndex = new Map();
let rBlocks = 1;

function planar(tile, s, t) {
  const [c00, c10, c01, c11] = corners[tile];
  if (s + t <= 1) return add(c00, add(scale(sub(c10, c00), s), scale(sub(c01, c00), t)));
  return add(c11, add(scale(sub(c10, c11), 1 - t), scale(sub(c01, c11), 1 - s)));
}
const forward = (tile, s, t) => norm(planar(tile, s, t));
const texel = (v) => Math.min(n - 1, Math.max(0, Math.floor(v * n)));
const blockY = (value) => meta.height.bottom_y + value / meta.height.units_per_block;
function yAt(tile, x, y) { return blockY(heightTiles[tile][y * n + x]); }
function lift(yb) {
  const e = +$('exag').value;
  const y = $('flatten').checked ? Math.max(yb, meta.height.sea_y) : yb;
  return e * (y - meta.height.sea_y) / rBlocks;
}

/** Direction → { tile, s, t }, or null (the inverse of `forward`). */
function inverse(p) {
  let best = null;
  for (let tile = 0; tile < 10; tile++) {
    const [c00, c10, c01, c11] = corners[tile];
    for (const upper of [false, true]) {
      const a = upper ? c11 : c00;
      const e1 = sub(c10, a), e2 = sub(c01, a);
      const nrm = cross(e1, e2);
      const den = dot(nrm, p);
      if (Math.abs(den) < 1e-12) continue;
      const k = dot(nrm, a) / den;
      if (k <= 0) continue;
      const w = sub(scale(p, k), a);
      const d11 = dot(e1, e1), d12 = dot(e1, e2), d22 = dot(e2, e2), b1 = dot(w, e1), b2 = dot(w, e2);
      const det = d11 * d22 - d12 * d12;
      const u = (b1 * d22 - b2 * d12) / det, v = (d11 * b2 - d12 * b1) / det;
      const eps = 1e-6;
      if (u < -eps || v < -eps || u + v > 1 + eps) continue;
      const s = upper ? 1 - v : u, t = upper ? 1 - u : v;
      const miss = Math.max(-Math.min(s, 0), -Math.min(t, 0), s - 1, t - 1, 0);
      if (!best || miss < best.miss) best = { tile, s: Math.min(1, Math.max(0, s)), t: Math.min(1, Math.max(0, t)), miss };
    }
  }
  return best;
}

function latLon(p) {
  return [Math.asin(Math.max(-1, Math.min(1, p[2]))) * 180 / Math.PI, Math.atan2(p[1], p[0]) * 180 / Math.PI];
}
const fmtLatLon = ([la, lo]) => `${Math.abs(la).toFixed(3)}°${la >= 0 ? 'N' : 'S'} ${Math.abs(lo).toFixed(3)}°${lo >= 0 ? 'E' : 'W'}`;
function className(index) {
  if (index === 0) return 'no data';
  const c = classByIndex.get(index);
  return c ? `${c.biome.replaceAll('_', ' ')} / ${c.cover.replaceAll('_', ' ')}` : `index ${index}`;
}

async function fetchPng(name) {
  const r = await fetch(DATA + name);
  if (!r.ok) throw new Error(`${name}: ${r.status}`);
  return decodePng(await r.arrayBuffer());
}

// ── WebGPU ──────────────────────────────────────────────────────────────────

const SURFACE_WGSL = /* wgsl */`
struct U {
  view_proj: mat4x4f,
  light: vec4f,
  p0: vec4f, // exaggeration, planet radius in blocks, sea y, bottom y
  p1: vec4f, // units per block, n, flatten sea, mesh side
  corners: array<vec4f, 40>,
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var heights: texture_2d_array<u32>;
@group(0) @binding(2) var classes: texture_2d_array<u32>;
@group(0) @binding(3) var<storage, read> palette: array<vec4f, 256>;

fn corner(tile: u32, k: u32) -> vec3f { return u.corners[tile * 4u + k].xyz; }
fn planar(tile: u32, st: vec2f) -> vec3f {
  let c0 = corner(tile, 0u); let c1 = corner(tile, 1u); let c2 = corner(tile, 2u); let c3 = corner(tile, 3u);
  if (st.x + st.y <= 1.0) { return c0 + st.x * (c1 - c0) + st.y * (c2 - c0); }
  return c3 + (1.0 - st.y) * (c1 - c3) + (1.0 - st.x) * (c2 - c3);
}
fn texel(st: vec2f) -> vec2i {
  let n = i32(u.p1.y);
  return clamp(vec2i(floor(st * f32(n))), vec2i(0), vec2i(n - 1));
}
fn lift_at(tile: u32, xy: vec2i) -> f32 {
  let n = i32(u.p1.y);
  let v = textureLoad(heights, clamp(xy, vec2i(0), vec2i(n - 1)), tile, 0).r;
  var y = u.p0.w + f32(v) / u.p1.x;
  if (u.p1.z > 0.5) { y = max(y, u.p0.z); }
  return u.p0.x * (y - u.p0.z) / u.p0.y;
}

struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) st: vec2f,
  @location(1) @interpolate(flat) tile: u32,
}

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) tile: u32) -> VOut {
  let m = u32(u.p1.w);
  let st = vec2f(f32(vi % m), f32(vi / m)) / f32(m - 1u);
  let p = normalize(planar(tile, st));
  let pos = p * (1.0 + lift_at(tile, texel(st)));
  var o: VOut;
  o.clip = u.view_proj * vec4f(pos, 1.0);
  o.st = st;
  o.tile = tile;
  return o;
}

@fragment
fn fs(i: VOut) -> @location(0) vec4f {
  let xy = texel(i.st);
  let idx = textureLoad(classes, xy, i.tile, 0).r;
  let col = palette[idx];
  // Per-texel normal from the heights around it, on the tile's frame.
  let q = planar(i.tile, i.st);
  let l = length(q);
  let p = q / l;
  let c0 = corner(i.tile, 0u); let c1 = corner(i.tile, 1u); let c2 = corner(i.tile, 2u); let c3 = corner(i.tile, 3u);
  var dqs = c1 - c0; var dqt = c2 - c0;
  if (i.st.x + i.st.y > 1.0) { dqs = c3 - c2; dqt = c3 - c1; }
  let es = (dqs - p * dot(p, dqs)) / l;
  let et = (dqt - p * dot(p, dqt)) / l;
  let n = u.p1.y;
  let hs = (lift_at(i.tile, xy + vec2i(1, 0)) - lift_at(i.tile, xy - vec2i(1, 0))) * n * 0.5;
  let ht = (lift_at(i.tile, xy + vec2i(0, 1)) - lift_at(i.tile, xy - vec2i(0, 1))) * n * 0.5;
  var nrm = normalize(cross(es + p * hs, et + p * ht));
  if (dot(nrm, p) < 0.0) { nrm = -nrm; }
  if (col.a < 0.5) { nrm = p; } // open water: flat
  let shade = 0.30 + 0.85 * max(dot(nrm, u.light.xyz), 0.0);
  return vec4f(col.rgb * shade, 1.0);
}
`;

const LINE_WGSL = /* wgsl */`
struct U { view_proj: mat4x4f }
@group(0) @binding(0) var<uniform> u: U;
struct VOut { @builtin(position) clip: vec4f, @location(0) colour: vec4f }
@vertex
fn vs(@location(0) pos: vec3f, @location(1) colour: vec4f) -> VOut {
  var o: VOut;
  o.clip = u.view_proj * vec4f(pos, 1.0);
  o.colour = colour;
  return o;
}
@fragment
fn fs(i: VOut) -> @location(0) vec4f { return i.colour; }
`;

let device, context, format, surfacePipeline, linePipeline, uniformBuf, lineUniformBuf, surfaceGroup, lineGroup, indexBuf, indexCount, depthTex;
let edgeLines = null, regionLines = null;

async function initGpu() {
  if (!navigator.gpu) throw new Error('This browser has no WebGPU. Try a recent Chrome, Edge or Safari.');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('No WebGPU adapter available.');
  device = await adapter.requestDevice();
  device.lost.then((info) => status(`GPU device lost: ${info.message}`));
  context = $('gpu').getContext('webgpu');
  format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: 'opaque' });

  const surfaceModule = device.createShaderModule({ code: SURFACE_WGSL });
  surfacePipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: surfaceModule, entryPoint: 'vs' },
    fragment: { module: surfaceModule, entryPoint: 'fs', targets: [{ format }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' },
  });
  const lineModule = device.createShaderModule({ code: LINE_WGSL });
  linePipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: {
      module: lineModule, entryPoint: 'vs',
      buffers: [{ arrayStride: 28, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x4' }] }],
    },
    fragment: { module: lineModule, entryPoint: 'fs', targets: [{ format, blend: { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } }] },
    primitive: { topology: 'line-list' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'less-equal' },
  });

  // The tile mesh: MESH² vertices (positions from the vertex index).
  const quads = (MESH - 1) * (MESH - 1);
  const idx = new Uint32Array(quads * 6);
  let k = 0;
  for (let j = 0; j < MESH - 1; j++) for (let i = 0; i < MESH - 1; i++) {
    const a = j * MESH + i, b = a + 1, c = a + MESH, d = c + 1;
    idx.set([a, b, c, b, d, c], k);
    k += 6;
  }
  indexCount = idx.length;
  indexBuf = device.createBuffer({ size: idx.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(indexBuf, 0, idx);

  uniformBuf = device.createBuffer({ size: 64 + 16 * 3 + 16 * 40, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  lineUniformBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  lineGroup = device.createBindGroup({ layout: linePipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: lineUniformBuf } }] });
}

function uploadExport() {
  const heightTex = device.createTexture({ size: [n, n, 10], format: 'r16uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const classTex = device.createTexture({ size: [n, n, 10], format: 'r8uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  for (let t = 0; t < 10; t++) {
    device.queue.writeTexture({ texture: heightTex, origin: [0, 0, t] }, heightTiles[t], { bytesPerRow: n * 2, rowsPerImage: n }, [n, n, 1]);
    device.queue.writeTexture({ texture: classTex, origin: [0, 0, t] }, classTiles[t], { bytesPerRow: n, rowsPerImage: n }, [n, n, 1]);
  }
  // Palette colours; alpha 0 marks open water (shaded flat).
  const pal = new Float32Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    if (palette && 3 * i + 2 < palette.length) {
      pal[4 * i] = palette[3 * i] / 255; pal[4 * i + 1] = palette[3 * i + 1] / 255; pal[4 * i + 2] = palette[3 * i + 2] / 255;
    }
    const c = classByIndex.get(i);
    pal[4 * i + 3] = c && ['deep_ocean', 'ocean', 'shallow_sea', 'lake', 'river'].includes(c.cover) ? 0 : 1;
  }
  const palBuf = device.createBuffer({ size: pal.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(palBuf, 0, pal);
  surfaceGroup = device.createBindGroup({
    layout: surfacePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: uniformBuf } },
      { binding: 1, resource: heightTex.createView({ dimension: '2d-array' }) },
      { binding: 2, resource: classTex.createView({ dimension: '2d-array' }) },
      { binding: 3, resource: { buffer: palBuf } },
    ],
  });
}

function lineBuffer(segments) {
  // segments: [[a, b, colour], ...] → a vertex buffer of line-list pairs.
  const data = new Float32Array(segments.length * 14);
  segments.forEach(([a, b, col], i) => { data.set([...a, ...col, ...b, ...col], i * 14); });
  const buf = device.createBuffer({ size: Math.max(data.byteLength, 28), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(buf, 0, data);
  return { buf, count: segments.length * 2 };
}

/** A path along tile coordinates, as line segments on the surface. */
function surfacePath(tile, from, to, steps, colour, raise) {
  const segs = [];
  let prev = null;
  for (let k = 0; k <= steps; k++) {
    const f = k / steps;
    const s = from[0] + (to[0] - from[0]) * f, t = from[1] + (to[1] - from[1]) * f;
    const p = forward(tile, s, t);
    const r = 1 + lift(yAt(tile, texel(s), texel(t))) + raise;
    const pos = scale(p, r);
    if (prev) segs.push([prev, pos, colour]);
    prev = pos;
  }
  return segs;
}

function buildEdgeLines() {
  if (edgeLines) edgeLines.buf.destroy();
  const segs = [];
  const edge = [1, 1, 1, 0.35], diag = [1, 1, 1, 0.15];
  for (let tile = 0; tile < 10; tile++) {
    segs.push(...surfacePath(tile, [0, 0], [1, 0], 96, edge, 0.0015));
    segs.push(...surfacePath(tile, [0, 0], [0, 1], 96, edge, 0.0015));
    segs.push(...surfacePath(tile, [1, 0], [0, 1], 96, diag, 0.0015));
  }
  edgeLines = lineBuffer(segs);
}

// ── Regions ─────────────────────────────────────────────────────────────────

let selected = null; // { tile, i, j, k }

function regionAt(hit) {
  const k = +$('gran').value;
  return { tile: hit.tile, k, i: Math.min(k - 1, Math.floor(hit.s * k)), j: Math.min(k - 1, Math.floor(hit.t * k)) };
}
function regionRect(r) {
  const size = n / r.k;
  return { x0: r.i * size, y0: r.j * size, x1: (r.i + 1) * size, y1: (r.j + 1) * size };
}
// The region's index, as the simulator app names it (src/region.zig): the
// tile, then one digit per halving of the side, coarsest first, each
// (s half) + 2 (t half). It names the same area at any resolution.
function regionIndex(r) {
  let out = String(r.tile);
  const level = Math.round(Math.log2(r.k));
  if (level > 0) out += '-';
  for (let l = level - 1; l >= 0; l--) out += String(((r.i >> l) & 1) + 2 * ((r.j >> l) & 1));
  return out;
}
function regionLabel(r) {
  const q = regionRect(r);
  return `tile ${r.tile}, x ${q.x0}–${q.x1 - 1}, y ${q.y0}–${q.y1 - 1}`;
}

function buildRegionLines() {
  if (regionLines) { regionLines.buf.destroy(); regionLines = null; }
  if (!selected) return;
  const q = regionRect(selected);
  const s0 = q.x0 / n, s1 = q.x1 / n, t0 = q.y0 / n, t1 = q.y1 / n;
  const steps = Math.max(16, Math.min(256, (q.x1 - q.x0) / 2));
  const col = [1, 0.82, 0.29, 1];
  const segs = [
    ...surfacePath(selected.tile, [s0, t0], [s1, t0], steps, col, 0.003),
    ...surfacePath(selected.tile, [s1, t0], [s1, t1], steps, col, 0.003),
    ...surfacePath(selected.tile, [s1, t1], [s0, t1], steps, col, 0.003),
    ...surfacePath(selected.tile, [s0, t1], [s0, t0], steps, col, 0.003),
  ];
  // Where the region crosses its tile's face diagonal (s + t = 1): the
  // rhombus folds there, so the mapping changes faces.
  const a = Math.max(s0, 1 - t1), b = Math.min(s1, 1 - t0);
  if (a < b) segs.push(...surfacePath(selected.tile, [a, 1 - a], [b, 1 - b], steps, [1, 0.82, 0.29, 0.5], 0.003));
  regionLines = lineBuffer(segs);
}

function regionJson(r) {
  const q = regionRect(r);
  const at = (x, y) => { const p = forward(r.tile, x / n, y / n); return { unit: p.map((v) => +v.toFixed(6)), lat_lon: latLon(p).map((v) => +v.toFixed(5)) }; };
  const cx = Math.floor((q.x0 + q.x1) / 2), cy = Math.floor((q.y0 + q.y1) / 2);
  return {
    index: regionIndex(r),
    tile: r.tile,
    tile_pixels: n,
    pixels: { x0: q.x0, y0: q.y0, x1_exclusive: q.x1, y1_exclusive: q.y1 },
    s_range: [q.x0 / n, q.x1 / n],
    t_range: [q.y0 / n, q.y1 / n],
    corners: { s0t0: at(q.x0, q.y0), s1t0: at(q.x1, q.y0), s0t1: at(q.x0, q.y1), s1t1: at(q.x1, q.y1) },
    crosses_face_diagonal: q.x0 / n + q.y0 / n < 1 && q.x1 / n + q.y1 / n > 1,
    centre: { x: cx, y: cy, height_y: +yAt(r.tile, cx, cy).toFixed(3), class: className(classTiles[r.tile][cy * n + cx]) },
    mapping: 'Pixel (x, y) of the tile is at s = (x + 0.5) / tile_pixels, t = (y + 0.5) / tile_pixels; the point on the face is c00 + s (c10 - c00) + t (c01 - c00) where s + t <= 1, else c11 + (1 - t) (c10 - c11) + (1 - s) (c01 - c11), normalised (z north). The cropped images start at pixel (x0, y0).',
    tile_corners: meta.tiles.corners[r.tile],
    height: meta.height,
    source: { target: meta.target, seed: meta.seed },
  };
}

function crop(src, r) {
  const q = regionRect(r), w = q.x1 - q.x0, h = q.y1 - q.y0;
  const out = new src.constructor(w * h);
  for (let y = 0; y < h; y++) out.set(src.subarray((q.y0 + y) * n + q.x0, (q.y0 + y) * n + q.x1), y * w);
  return { w, h, data: out };
}

function save(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function download(kind, r) {
  const q = regionRect(r);
  const tag = `t${r.tile}_x${q.x0}-${q.x1 - 1}_y${q.y0}-${q.y1 - 1}`;
  const where = `tile ${r.tile} pixels x ${q.x0}..${q.x1 - 1}, y ${q.y0}..${q.y1 - 1} of ${n}`;
  if (kind === 'json') {
    save(new Blob([JSON.stringify(regionJson(r), null, 2)], { type: 'application/json' }), `region_${tag}.json`);
  } else if (kind === 'height') {
    const c = crop(heightTiles[r.tile], r);
    const h = meta.height;
    save(await encodePng({ width: c.w, height: c.h, depth: 16, colorType: 0, data: c.data, comment: `y = ${h.bottom_y} + value / ${h.units_per_block}; sea level y ${h.sea_y}; ${where}` }), `height_${tag}.png`);
  } else if (kind === 'biomes') {
    const c = crop(classTiles[r.tile], r);
    save(await encodePng({ width: c.w, height: c.h, depth: 8, colorType: 3, data: c.data, palette, alpha, comment: `index 0 no data; else biome = (index - 1) / 14, cover = (index - 1) % 14; ${where}` }), `biomes_${tag}.png`);
  }
}

// ── Camera and input ────────────────────────────────────────────────────────

const cam = { yaw: 0.6, pitch: 0.5, dist: 3.2 };
let viewProj, camBasis;
let readyText = '';

function updateCamera() {
  const canvas = $('gpu');
  const aspect = canvas.width / Math.max(1, canvas.height);
  const eye = [cam.dist * Math.cos(cam.pitch) * Math.cos(cam.yaw), cam.dist * Math.cos(cam.pitch) * Math.sin(cam.yaw), cam.dist * Math.sin(cam.pitch)];
  const view = lookAt(eye, [0, 0, 0], [0, 0, 1]);
  const near = Math.max(0.0005, (cam.dist - 1 - Math.max(0.05, lift(meta.height.top_y))) * 0.5);
  viewProj = mul(perspective(FOV, aspect, near, cam.dist + 3), view);
  const f = norm(scale(eye, -1)), right = norm(cross(f, [0, 0, 1])), up = cross(right, f);
  camBasis = { eye, f, right, up, aspect };
}

/** Screen point → { tile, s, t, x, y, p } on the surface, or null. */
function pick(clientX, clientY) {
  const rect = $('gpu').getBoundingClientRect();
  const nx = ((clientX - rect.left) / rect.width) * 2 - 1, ny = 1 - ((clientY - rect.top) / rect.height) * 2;
  const th = Math.tan(FOV / 2);
  const { eye, f, right, up, aspect } = camBasis;
  const dir = norm(add(f, add(scale(right, nx * th * aspect), scale(up, ny * th))));
  // Intersect the sphere at the surface's height there, refined twice.
  let r = 1, hit = null;
  for (let it = 0; it < 3; it++) {
    const b = dot(eye, dir), c = dot(eye, eye) - r * r, disc = b * b - c;
    if (disc < 0) return it === 0 ? null : hit;
    const d = -b - Math.sqrt(disc);
    if (d < 0) return hit;
    const p = norm(add(eye, scale(dir, d)));
    const h = inverse(p);
    if (!h) return hit;
    const x = texel(h.s), y = texel(h.t);
    hit = { ...h, x, y, p };
    r = 1 + lift(yAt(h.tile, x, y));
  }
  return hit;
}

function showHover(hit) {
  if (!hit) { $('hover').innerHTML = '<dt>—</dt><dd>move over the planet</dd>'; return; }
  const idx = classTiles[hit.tile][hit.y * n + hit.x];
  const yb = yAt(hit.tile, hit.x, hit.y);
  const rows = [
    ['Tile', hit.tile],
    ['Pixel', `x ${hit.x}, y ${hit.y}`],
    ['s, t', `${hit.s.toFixed(5)}, ${hit.t.toFixed(5)}`],
    ['Face', hit.s + hit.t <= 1 ? 'lower (c00, c10, c01)' : 'upper (c11, c10, c01)'],
    ['Lat, lon', fmtLatLon(latLon(hit.p))],
    ['Height', `y ${yb.toFixed(2)} (${yb >= meta.height.sea_y ? '+' : ''}${(yb - meta.height.sea_y).toFixed(2)} from sea)`],
    ['Class', `${className(idx)} (index ${idx})`],
  ];
  $('hover').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}

function showRegion() {
  if (!selected) { $('region').innerHTML = '<dt>—</dt><dd>click the planet</dd>'; $('region-actions').hidden = true; return; }
  const j = regionJson(selected);
  const q = j.pixels;
  const rows = [
    ['Index', `<code>${j.index}</code>`],
    ['Tile', selected.tile],
    ['Pixels', `x ${q.x0}–${q.x1_exclusive - 1}, y ${q.y0}–${q.y1_exclusive - 1} (${q.x1_exclusive - q.x0}²)`],
    ['s', `${j.s_range[0].toFixed(4)} – ${j.s_range[1].toFixed(4)}`],
    ['t', `${j.t_range[0].toFixed(4)} – ${j.t_range[1].toFixed(4)}`],
    ['Corner s0 t0', fmtLatLon(j.corners.s0t0.lat_lon)],
    ['Corner s1 t1', fmtLatLon(j.corners.s1t1.lat_lon)],
    ['Folds', j.crosses_face_diagonal ? 'yes: crosses the face diagonal s + t = 1' : 'no: one face'],
  ];
  $('region').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
  $('region-actions').hidden = false;
}

function setupInput() {
  const canvas = $('gpu');
  // Pointers down on the canvas: one drags (orbit) or clicks; two pinch
  // (zoom). A pinch never ends in a click, even when a finger stays down.
  const down = new Map();
  let drag = null, pinch = null;
  const zoomBy = (f) => {
    cam.dist = 1 + Math.max(0.003, Math.min(8, (cam.dist - 1) * f));
    requestDraw();
  };
  const spread = () => { const [a, b] = [...down.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    down.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (down.size === 1) {
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: 0 };
      canvas.classList.add('dragging');
    } else if (down.size === 2) {
      drag = null;
      pinch = { d: spread() };
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!down.has(e.pointerId)) { if (e.pointerType === 'mouse') showHover(pick(e.clientX, e.clientY)); return; }
    down.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && down.size >= 2) {
      const d = spread();
      if (d > 0 && pinch.d > 0) zoomBy(pinch.d / d);
      pinch.d = d;
    } else if (drag && drag.id === e.pointerId) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.moved += Math.abs(dx) + Math.abs(dy);
      drag.x = e.clientX; drag.y = e.clientY;
      if (e.shiftKey) { zoomBy(Math.exp(dy * 0.01)); return; } // shift + drag: zoom
      const k = 0.005 * Math.min(1, (cam.dist - 1) * 0.8);
      cam.yaw -= dx * k;
      cam.pitch = Math.max(-1.55, Math.min(1.55, cam.pitch + dy * k));
      requestDraw();
    }
  });
  const release = (e, cancelled) => {
    if (!down.has(e.pointerId)) return;
    down.delete(e.pointerId);
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    if (!cancelled && !pinch && drag && drag.id === e.pointerId && drag.moved < 5) {
      const hit = pick(e.clientX, e.clientY);
      if (hit && e.pointerType !== 'mouse') showHover(hit);
      selected = hit ? regionAt(hit) : null;
      buildRegionLines();
      showRegion();
      requestDraw();
    }
    if (down.size === 1 && pinch) {
      // Back to one finger after a pinch: keep orbiting, no click.
      const [[id, p]] = [...down.entries()];
      drag = { id, x: p.x, y: p.y, moved: Infinity };
      pinch = null;
    } else if (down.size === 0) {
      drag = null; pinch = null;
      canvas.classList.remove('dragging');
    }
  };
  // Safari pinches with its own gesture events and would zoom the page;
  // take the gesture for the globe instead (its trackpad has no touches).
  let gestureScale = 1;
  canvas.addEventListener('gesturestart', (e) => { e.preventDefault(); gestureScale = 1; });
  canvas.addEventListener('gesturechange', (e) => {
    e.preventDefault();
    if (down.size < 2 && e.scale > 0) zoomBy(gestureScale / e.scale);
    gestureScale = e.scale;
  });
  canvas.addEventListener('gestureend', (e) => e.preventDefault());
  // Keep two-finger moves on the canvas from scrolling or zooming the page.
  canvas.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
  canvas.addEventListener('pointerup', (e) => release(e, false));
  canvas.addEventListener('pointercancel', (e) => release(e, true));
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    // A trackpad pinch (and Chrome's emulated one) arrives as ctrl + wheel
    // with small deltas; a mouse wheel's are larger.
    zoomBy(Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
  }, { passive: false });
  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const hit = pick(e.clientX, e.clientY);
    if (!hit) { hideMenu(); return; }
    selected = regionAt(hit);
    buildRegionLines();
    showRegion();
    requestDraw();
    const menu = $('menu'), stage = $('stage').getBoundingClientRect();
    $('menu-title').textContent = regionLabel(selected);
    menu.hidden = false;
    const x = Math.min(e.clientX - stage.left, stage.width - menu.offsetWidth - 8);
    const y = Math.min(e.clientY - stage.top, stage.height - menu.offsetHeight - 8);
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
  });
  const hideMenu = () => { $('menu').hidden = true; };
  window.addEventListener('pointerdown', (e) => { if (!$('menu').contains(e.target)) hideMenu(); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideMenu(); });
  for (const b of document.querySelectorAll('[data-dl]')) {
    b.addEventListener('click', async () => {
      hideMenu();
      if (!selected) return;
      try { await download(b.dataset.dl, selected); } catch (err) { status(`Download failed: ${err.message}`); }
    });
  }
  for (const id of ['exag', 'flatten']) $(id).addEventListener('input', () => {
    $('exag-out').textContent = `${(+$('exag').value).toFixed(2)}×`;
    buildEdgeLines();
    buildRegionLines();
    requestDraw();
  });
  $('edges').addEventListener('input', requestDraw);
  $('gran').addEventListener('input', () => { selected = null; buildRegionLines(); showRegion(); requestDraw(); });
  new ResizeObserver(() => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (depthTex) depthTex.destroy();
    depthTex = device.createTexture({ size: [canvas.width, canvas.height], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT });
    requestDraw();
  }).observe(canvas);
}

// ── Drawing ─────────────────────────────────────────────────────────────────

let drawQueued = false;
function requestDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; draw(); });
}

function draw() {
  if (!surfaceGroup || !depthTex) return;
  updateCamera();
  const { f, right, up } = camBasis;
  const light = norm(add(scale(f, -0.7), add(scale(up, 0.6), scale(right, -0.4))));
  const u = new Float32Array(16 + 12 + 160);
  u.set(viewProj, 0);
  u.set([...light, 0], 16);
  u.set([+$('exag').value, rBlocks, meta.height.sea_y, meta.height.bottom_y], 20);
  u.set([meta.height.units_per_block, n, $('flatten').checked ? 1 : 0, MESH], 24);
  for (let t = 0; t < 10; t++) for (let k = 0; k < 4; k++) u.set([...corners[t][k], 0], 28 + (t * 4 + k) * 4);
  device.queue.writeBuffer(uniformBuf, 0, u);
  device.queue.writeBuffer(lineUniformBuf, 0, new Float32Array(viewProj));

  const enc = device.createCommandEncoder();
  const pass = enc.beginRenderPass({
    colorAttachments: [{ view: context.getCurrentTexture().createView(), clearValue: { r: 0.05, g: 0.063, b: 0.086, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
    depthStencilAttachment: { view: depthTex.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
  });
  pass.setPipeline(surfacePipeline);
  pass.setBindGroup(0, surfaceGroup);
  pass.setIndexBuffer(indexBuf, 'uint32');
  pass.drawIndexed(indexCount, 10);
  pass.setPipeline(linePipeline);
  pass.setBindGroup(0, lineGroup);
  if ($('edges').checked && edgeLines) { pass.setVertexBuffer(0, edgeLines.buf); pass.draw(edgeLines.count); }
  if (regionLines) { pass.setVertexBuffer(0, regionLines.buf); pass.draw(regionLines.count); }
  pass.end();
  device.queue.submit([enc.finish()]);
}

// ── Page ────────────────────────────────────────────────────────────────────

function fillPage(counts) {
  const w = meta.world;
  const when = meta.generated_at ? `, generated ${new Date(meta.generated_at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}` : '';
  $('meta').textContent = `${meta.target}, seed ${meta.seed}${when}: 10 tiles of ${n}² pixels, ${w.texel_m} m texels; planet radius ${Math.round(rBlocks)} blocks.`;
  if (GEN) { $('home-link').hidden = false; document.title = `${meta.preset} seed ${meta.seed} · Planet Viewer`; }
  $('json-link').href = DATA + 'export.json';
  $('json-link').download = 'export.json';
  const rows = [];
  for (let t = 0; t < 10; t++) {
    const link = (f) => `<a href="${DATA}${f}" download>${f.replace(/_t\d+\.png$/, '')}</a>`;
    rows.push(`<tr><td>${t}</td><td>${link(`height_t${t}.png`)}</td><td>${link(`biomes_t${t}.png`)}</td></tr>`);
  }
  $('files').querySelector('tbody').innerHTML = rows.join('');
  const total = counts.reduce((a, b) => a + b, 0);
  // One collapsible group per biome (largest first), its covers inside.
  const swatch = (i) => `<span class="swatch" style="background:${palette ? `rgb(${palette[3 * i]},${palette[3 * i + 1]},${palette[3 * i + 2]})` : '#000'}"></span>`;
  const pretty = (x) => x.replaceAll('_', ' ');
  const groups = new Map();
  for (const [i, c] of counts.entries()) {
    const cls = classByIndex.get(i);
    if (!c || !cls) continue;
    if (!groups.has(cls.biome)) groups.set(cls.biome, { total: 0, items: [] });
    const g = groups.get(cls.biome);
    g.total += c;
    g.items.push([i, c, cls]);
  }
  const biomeKey = (b) => b === 'sea' ? 'shallow_sea' : 'ground';
  $('legend').innerHTML = [...groups.entries()].sort((a, b) => b[1].total - a[1].total).map(([biome, g]) => {
    const head = g.items.find(([, , cls]) => cls.cover === biomeKey(biome)) || g.items[0];
    const items = g.items.sort((a, b) => b[1] - a[1]).map(([i, c, cls]) =>
      `<li>${swatch(i)}<span>${pretty(cls.cover)} <span class="dim">(${i})</span></span><span class="pct">${(100 * c / g.total).toFixed(1)}%</span></li>`).join('');
    return `<li><details><summary>${swatch(head[0])}<span>${pretty(biome)}</span><span class="pct">${(100 * g.total / total).toFixed(1)}% of planet</span></summary><ul class="covers">${items}</ul></details></li>`;
  }).join('');
  const sel = $('gran');
  const opts = [];
  for (let k = 1; n / k >= 32; k *= 2) opts.push(`<option value="${k}">${k === 1 ? 'Whole tile' : `1/${k} of a side`} (${n / k}²)</option>`);
  sel.innerHTML = opts.join('');
  sel.value = '1';
}

async function main() {
  try {
    await initGpu();
    status('Loading export.json…');
    const r = await fetch(DATA + 'export.json');
    if (!r.ok) throw new Error(`export.json: ${r.status} (looked in ${DATA})`);
    meta = await r.json();
    if (meta.world.shape !== 'sphere') throw new Error('This viewer shows sphere exports; this one is a torus (a single image).');
    n = meta.world.pixels;
    corners = meta.tiles.corners.map((c) => [c.c00, c.c10, c.c01, c.c11]);
    for (const c of meta.biomes.classes) classByIndex.set(c.index, c);
    rBlocks = n * meta.world.texel_m / (TILE_ARC * (meta.height.block_m || 1));
    let done = 0;
    const tick = () => status(`Loading tiles… ${++done} / 20`);
    const jobs = [];
    for (let t = 0; t < 10; t++) {
      jobs.push(fetchPng(`height_t${t}.png`).then((p) => { heightTiles[t] = p.data; tick(); }));
      jobs.push(fetchPng(`biomes_t${t}.png`).then((p) => { classTiles[t] = p.data; palette = p.palette; alpha = p.alpha; tick(); }));
    }
    await Promise.all(jobs);
    const counts = new Array(256).fill(0);
    for (const tile of classTiles) for (let i = 0; i < tile.length; i++) counts[tile[i]]++;
    uploadExport();
    fillPage(counts);
    buildEdgeLines();
    setupInput();
    readyText = matchMedia('(pointer: coarse)').matches
      ? 'Drag to orbit, pinch to zoom. Tap selects a region; long-press to save it.'
      : 'Drag to orbit; scroll, pinch or shift-drag to zoom. Click selects a region; right-click to save it.';
    status(readyText);
    window.__viewerReady = true;
    window.__viewerCam = cam; // for tests
    requestDraw();
  } catch (err) {
    status(`Error: ${err.message}`);
    console.error(err);
    window.__viewerError = err.message;
  }
}

main();
