// Model import: .obj (+ .mtl colours) and .gltf / .glb (meshes, node transforms,
// material colours, vertex colours, base-colour textures) -> PSXForge meshes.
// Big models are reduced to a triangle budget with quadric edge collapse.
//
// The intermediate model: { name, pos: [[x,y,z]], tris: [{ v:[a,b,c], uv:[[u,v]x3]|null,
//   c:[r,g,b], img: image index or -1 }], images: [{ name, blob }] }
// UVs use the PSXForge convention (v = 0 at the bottom of the image, like OBJ).

// ------------------------------------------------------------------ OBJ --

export function parseOBJModel(text, name = "Model", mtlText = "") {
  const mats = parseMTL(mtlText);
  const pos = [], uvs = [], vcol = [], tris = [];
  let cur = [200, 200, 200], curImg = -1;
  const images = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === "#") continue;
    const t = line.split(/\s+/);
    if (t[0] === "v") {
      pos.push([+t[1], +t[2], +t[3]]);
      // some exporters append r g b (0..1) to v lines
      vcol.push(t.length >= 7 ? [t[4], t[5], t[6]].map(x => Math.round(+x * 255)) : null);
    } else if (t[0] === "vt") uvs.push([+t[1], +(t[2] || 0)]);
    else if (t[0] === "usemtl") {
      const m = mats[t.slice(1).join(" ")];
      cur = m ? m.kd : [200, 200, 200];
      curImg = m && m.map ? (images.findIndex(i => i.name === m.map) + 1 || images.push({ name: m.map, blob: null })) - 1 : -1;
    } else if (t[0] === "f") {
      const idx = t.slice(1).map(s => {
        const [vi, ti] = s.split("/");
        const v = parseInt(vi), u = ti ? parseInt(ti) : NaN;
        return [v < 0 ? pos.length + v : v - 1, isNaN(u) ? -1 : (u < 0 ? uvs.length + u : u - 1)];
      });
      for (let k = 1; k + 1 < idx.length; k++) {     // fan-triangulate polygons
        const c3 = [idx[0], idx[k], idx[k + 1]];
        if (c3.some(x => !(x[0] >= 0 && x[0] < pos.length))) continue;
        const hasUV = c3.every(x => x[1] >= 0 && uvs[x[1]]);
        const vc = c3.map(x => vcol[x[0]]);
        tris.push({
          v: c3.map(x => x[0]),
          uv: hasUV ? c3.map(x => uvs[x[1]].slice()) : null,
          c: vc.every(Boolean) ? avgColor(vc) : cur.slice(),
          img: hasUV ? curImg : -1,
        });
      }
    }
  }
  if (!pos.length || !tris.length) throw new Error("the file has no faces");
  return { name, pos, tris, images };
}

export function parseMTL(text) {
  const out = {};
  let m = null;
  for (const raw of (text || "").split(/\r?\n/)) {
    const t = raw.trim().split(/\s+/);
    if (t[0] === "newmtl") out[t.slice(1).join(" ")] = m = { kd: [200, 200, 200], map: null };
    else if (m && t[0] === "Kd") m.kd = [t[1], t[2], t[3]].map(x => Math.max(0, Math.min(255, Math.round(+x * 255))));
    else if (m && t[0] === "map_Kd") m.map = t[t.length - 1].split(/[\\/]/).pop();
  }
  return out;
}

// ----------------------------------------------------------------- glTF --

const COMP = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

// files: Map of lower-case file name -> File/Blob (for .gltf with external .bin / images)
export async function parseGLTFModel(buf, name = "Model", files = new Map()) {
  let json, bin = null;
  const dv = new DataView(buf);
  if (buf.byteLength >= 12 && dv.getUint32(0, true) === 0x46546c67) {        // "glTF" binary
    let off = 12;
    while (off + 8 <= buf.byteLength) {
      const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
      const chunk = buf.slice(off + 8, off + 8 + len);
      if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk));
      else if (type === 0x004e4942) bin = chunk;
      off += 8 + len;
    }
  } else json = JSON.parse(new TextDecoder().decode(buf));
  if (!json) throw new Error("not a glTF file");

  const buffers = await Promise.all((json.buffers || []).map(async (b, i) => {
    if (b.uri === undefined) return bin;
    if (b.uri.startsWith("data:")) return (await fetch(b.uri)).arrayBuffer();
    const f = files.get(decodeURIComponent(b.uri).split("/").pop().toLowerCase());
    if (!f) throw new Error(`missing "${b.uri}": select it together with the .gltf`);
    return f.arrayBuffer();
  }));
  const view = i => {
    const bv = json.bufferViews[i];
    return { buf: buffers[bv.buffer], off: bv.byteOffset || 0, len: bv.byteLength, stride: bv.byteStride || 0 };
  };
  const accessor = i => {
    const a = json.accessors[i], n = NCOMP[a.type], T = COMP[a.componentType];
    const out = [];
    if (a.bufferView === undefined) { for (let k = 0; k < a.count; k++) out.push(new Array(n).fill(0)); return out; }
    const v = view(a.bufferView), size = T.BYTES_PER_ELEMENT, stride = v.stride || n * size;
    const d = new DataView(v.buf, v.off + (a.byteOffset || 0));
    const get = { 5120: "getInt8", 5121: "getUint8", 5122: "getInt16", 5123: "getUint16", 5125: "getUint32", 5126: "getFloat32" }[a.componentType];
    const norm = a.normalized ? { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }[a.componentType] : 0;
    for (let k = 0; k < a.count; k++) {
      const e = [];
      for (let c = 0; c < n; c++) {
        let x = d[get](k * stride + c * size, true);
        if (norm) x = Math.max(-1, x / norm);
        e.push(x);
      }
      out.push(e);
    }
    return out;
  };

  // images (base colour textures)
  const images = [];
  const imageOf = new Map();
  const textureImage = ti => {
    const tex = json.textures?.[ti];
    if (!tex || tex.source === undefined) return -1;
    if (imageOf.has(tex.source)) return imageOf.get(tex.source);
    const im = json.images[tex.source];
    let blob = null;
    if (im.bufferView !== undefined) {
      const v = view(im.bufferView);
      blob = new Blob([new Uint8Array(v.buf, v.off, v.len)], { type: im.mimeType || "image/png" });
    } else if (im.uri) {
      blob = im.uri.startsWith("data:") ? { dataUri: im.uri } : files.get(decodeURIComponent(im.uri).split("/").pop().toLowerCase()) || null;
    }
    images.push({ name: im.name || (im.uri || `image${tex.source}`).split("/").pop(), blob });
    imageOf.set(tex.source, images.length - 1);
    return images.length - 1;
  };

  const pos = [], tris = [];
  const addMesh = (mi, M) => {
    for (const prim of json.meshes[mi].primitives || []) {
      if ((prim.mode ?? 4) !== 4 || prim.attributes.POSITION === undefined) continue;
      const P = accessor(prim.attributes.POSITION);
      const UV = prim.attributes.TEXCOORD_0 !== undefined ? accessor(prim.attributes.TEXCOORD_0) : null;
      const COL = prim.attributes.COLOR_0 !== undefined ? accessor(prim.attributes.COLOR_0) : null;
      const idx = prim.indices !== undefined ? accessor(prim.indices).map(e => e[0]) : P.map((_, i) => i);
      const mat = json.materials?.[prim.material]?.pbrMetallicRoughness || {};
      const f = mat.baseColorFactor || [1, 1, 1, 1];
      const img = mat.baseColorTexture && UV ? textureImage(mat.baseColorTexture.index) : -1;
      const base = pos.length;
      const flip = det3(M) < 0;
      for (const p of P) pos.push(xform(M, p));
      for (let k = 0; k + 2 < idx.length; k += 3) {
        let c3 = [idx[k], idx[k + 1], idx[k + 2]];
        if (flip) c3 = [c3[0], c3[2], c3[1]];
        const col = COL ? avgColor(c3.map(i => COL[i].slice(0, 3).map(x => x * 255))) : [255, 255, 255];
        tris.push({
          v: c3.map(i => base + i),
          uv: UV ? c3.map(i => [UV[i][0], 1 - UV[i][1]]) : null,     // glTF v runs top-down
          c: col.map((x, j) => Math.max(0, Math.min(255, Math.round(x * f[j])))),
          img,
        });
      }
    }
  };
  const walk = (ni, parent) => {
    const n = json.nodes[ni];
    const M = mul4(parent, nodeMatrix(n));
    if (n.mesh !== undefined) addMesh(n.mesh, M);
    for (const c of n.children || []) walk(c, M);
  };
  const scene = json.scenes?.[json.scene ?? 0];
  if (scene) for (const r of scene.nodes || []) walk(r, IDENT);
  else (json.meshes || []).forEach((_, i) => addMesh(i, IDENT));
  if (!tris.length) throw new Error("the file has no triangle meshes");
  return { name, pos, tris, images };
}

const IDENT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];   // column-major like glTF
function nodeMatrix(n) {
  if (n.matrix) return n.matrix;
  const [x, y, z, w] = n.rotation || [0, 0, 0, 1], [sx, sy, sz] = n.scale || [1, 1, 1], [tx, ty, tz] = n.translation || [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1];
}
function mul4(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
const xform = (M, p) => [0, 1, 2].map(r => M[r] * p[0] + M[4 + r] * p[1] + M[8 + r] * p[2] + M[12 + r]);
const det3 = M => M[0] * (M[5] * M[10] - M[9] * M[6]) - M[4] * (M[1] * M[10] - M[9] * M[2]) + M[8] * (M[1] * M[6] - M[5] * M[2]);
function avgColor(cs) { return [0, 1, 2].map(i => Math.round(cs.reduce((s, c) => s + +c[i], 0) / cs.length)); }

// ---------------------------------------------------------- reduction --

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = a => Math.sqrt(dot(a, a));

// Joins vertices at the same spot so the surface is connected; drops degenerate triangles.
export function weld(model, eps = 1e-6) {
  const lo = [1e30, 1e30, 1e30], hi = [-1e30, -1e30, -1e30];
  for (const p of model.pos) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], p[i]); hi[i] = Math.max(hi[i], p[i]); }
  const q = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-9) * eps;
  const key = new Map(), remap = [], pos = [];
  model.pos.forEach((p, i) => {
    const k = p.map(x => Math.round(x / q)).join(",");
    if (!key.has(k)) { key.set(k, pos.length); pos.push(p); }
    remap[i] = key.get(k);
  });
  const tris = [];
  for (const t of model.tris) {
    const v = t.v.map(i => remap[i]);
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) continue;
    tris.push({ ...t, v });
  }
  return { ...model, pos, tris };
}

// Quadric error metric edge collapse (Garland & Heckbert), collapsing to the
// cheaper end or the midpoint. Keeps open edges (outlines) and avoids flipping faces.
export function simplify(model, target) {
  const m = weld(model);
  if (m.tris.length <= target) return m;
  const P = m.pos.map(p => p.slice()), T = m.tris.map(t => ({ ...t, v: t.v.slice(), dead: false }));
  const nv = P.length;
  const Q = Array.from({ length: nv }, () => new Float64Array(10));
  const addQ = (q, a, b, c, d, w) => {
    q[0] += w * a * a; q[1] += w * a * b; q[2] += w * a * c; q[3] += w * a * d;
    q[4] += w * b * b; q[5] += w * b * c; q[6] += w * b * d;
    q[7] += w * c * c; q[8] += w * c * d; q[9] += w * d * d;
  };
  const err = (q, p) => {
    const [x, y, z] = p;
    return q[0] * x * x + 2 * q[1] * x * y + 2 * q[2] * x * z + 2 * q[3] * x + q[4] * y * y + 2 * q[5] * y * z + 2 * q[6] * y + q[7] * z * z + 2 * q[8] * z + q[9];
  };
  const vt = Array.from({ length: nv }, () => new Set());
  const edgeCount = new Map();
  const ek = (a, b) => a < b ? a * nv + b : b * nv + a;
  T.forEach((t, ti) => {
    const [a, b, c] = t.v.map(i => P[i]);
    const n = cross(sub(b, a), sub(c, a)), l = len(n);
    if (l > 0) { const u = n.map(x => x / l); for (const i of t.v) addQ(Q[i], u[0], u[1], u[2], -dot(u, a), l / 2); }
    for (const i of t.v) vt[i].add(ti);
    for (let k = 0; k < 3; k++) { const e = ek(t.v[k], t.v[(k + 1) % 3]); edgeCount.set(e, (edgeCount.get(e) || 0) + 1); }
  });
  // open edges: a plane through the edge, perpendicular to the face, weighted heavily
  let scale = 0;
  for (const p of P) scale = Math.max(scale, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]));
  T.forEach(t => {
    const [a, b, c] = t.v.map(i => P[i]), n = cross(sub(b, a), sub(c, a));
    for (let k = 0; k < 3; k++) {
      const i = t.v[k], j = t.v[(k + 1) % 3];
      if (edgeCount.get(ek(i, j)) !== 1) continue;
      const e = sub(P[j], P[i]), bn = cross(e, n), l = len(bn);
      if (!l) continue;
      const u = bn.map(x => x / l), w = len(e) * 1000;
      addQ(Q[i], u[0], u[1], u[2], -dot(u, P[i]), w); addQ(Q[j], u[0], u[1], u[2], -dot(u, P[i]), w);
    }
  });

  // min-heap of candidate edges
  const heap = [];
  const push = it => { heap.push(it); let i = heap.length - 1; while (i) { const p = (i - 1) >> 1; if (heap[p].cost <= it.cost) break; heap[i] = heap[p]; i = p; } heap[i] = it; };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let s = i, sc = last.cost;
        if (l < heap.length && heap[l].cost < sc) { s = l; sc = heap[l].cost; }
        if (r < heap.length && heap[r].cost < sc) s = r;
        if (s === i) break;
        heap[i] = heap[s]; i = s;
      }
      heap[i] = last;
    }
    return top;
  };
  const ver = new Int32Array(nv);
  const candidate = (a, b) => {
    const q = Q[a].map((x, i) => x + Q[b][i]);
    const mid = [(P[a][0] + P[b][0]) / 2, (P[a][1] + P[b][1]) / 2, (P[a][2] + P[b][2]) / 2];
    let best = P[a], cost = err(q, P[a]);
    const cb = err(q, P[b]); if (cb < cost) { best = P[b]; cost = cb; }
    const cm = err(q, mid); if (cm < cost) { best = mid; cost = cm; }
    push({ cost, a, b, va: ver[a], vb: ver[b], p: best.slice() });
  };
  const seen = new Set();
  T.forEach(t => { for (let k = 0; k < 3; k++) { const a = t.v[k], b = t.v[(k + 1) % 3], e = ek(a, b); if (!seen.has(e)) { seen.add(e); candidate(a, b); } } });

  let alive = T.length;
  const flips = (v, other, np) => {
    for (const ti of vt[v]) {
      const t = T[ti];
      if (t.dead || t.v.includes(other)) continue;
      const before = t.v.map(i => P[i]), after = t.v.map(i => i === v ? np : P[i]);
      const n0 = cross(sub(before[1], before[0]), sub(before[2], before[0]));
      const n1 = cross(sub(after[1], after[0]), sub(after[2], after[0]));
      const l0 = len(n0), l1 = len(n1);
      if (!l1 || (l0 && dot(n0, n1) / (l0 * l1) < 0.2)) return true;
    }
    return false;
  };
  while (alive > target && heap.length) {
    const e = pop();
    const { a, b } = e;
    if (ver[a] !== e.va || ver[b] !== e.vb) continue;           // stale
    if (!vt[a].size || !vt[b].size) continue;                     // already merged away
    if (flips(a, b, e.p) || flips(b, a, e.p)) continue;
    P[a] = e.p;
    for (let i = 0; i < 10; i++) Q[a][i] += Q[b][i];
    for (const ti of vt[b]) {
      const t = T[ti];
      if (t.dead) continue;
      if (t.v.includes(a)) { t.dead = true; alive--; for (const i of t.v) if (i !== b) vt[i].delete(ti); continue; }
      t.v = t.v.map(i => i === b ? a : i);
      vt[a].add(ti);
    }
    vt[b].clear();
    ver[a]++; ver[b]++;
    const nb = new Set();
    for (const ti of vt[a]) if (!T[ti].dead) for (const i of T[ti].v) if (i !== a) nb.add(i);
    for (const n of nb) candidate(a, n);
  }
  // compact
  const used = new Map(), pos = [];
  const tris = [];
  for (const t of T) {
    if (t.dead) continue;
    const v = t.v.map(i => { if (!used.has(i)) { used.set(i, pos.length); pos.push(P[i]); } return used.get(i); });
    const { dead, ...rest } = t;
    tris.push({ ...rest, v });
  }
  return { ...m, pos, tris };
}

// ------------------------------------------------- to a PSXForge mesh --

// opts: { size: longest side in units, budget: max triangles, image: index of the image used as
//         the mesh texture or -1, texture: index in project.textures or -1 }
export function toMesh(model, opts = {}) {
  const size = opts.size ?? 160, budget = opts.budget ?? 400;
  const m = simplify(model, budget);
  const lo = [1e30, 1e30, 1e30], hi = [-1e30, -1e30, -1e30];
  for (const p of m.pos) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], p[i]); hi[i] = Math.max(hi[i], p[i]); }
  const ext = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
  const s = size / ext, cx = (lo[0] + hi[0]) / 2, cz = (lo[2] + hi[2]) / 2;
  const verts = m.pos.map(p => [Math.round((p[0] - cx) * s), Math.round((p[1] - lo[1]) * s), Math.round((p[2] - cz) * s)]);
  const img = opts.image ?? -1, textured = img >= 0 && opts.texture >= 0;
  const faces = [];
  for (const t of m.tris) {
    const v = t.v;
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) continue;
    const useTex = textured && t.img === img && t.uv;
    faces.push({
      v: v.slice(),
      // faces of other materials on a textured mesh sample one texel, tinted by their colour
      uv: useTex ? fitUV(t.uv) : textured ? [[0, 0], [0, 0], [0, 0]] : [[0, 0], [1, 0], [1, 1]],
      color: useTex && t.c.every(x => x >= 250) ? null : t.c.slice(),
    });
  }
  const mesh = { name: model.name, color: textured ? [255, 255, 255] : mostCommon(faces.map(f => f.color)) || [200, 200, 200],
    verts, faces, texture: textured ? opts.texture : -1 };
  return mesh;
}

// The PS1 can't repeat a texture across a triangle: bring each face's UVs into 0..1.
function fitUV(uv) {
  const fu = Math.floor(Math.min(...uv.map(x => x[0]))), fv = Math.floor(Math.min(...uv.map(x => x[1])));
  return uv.map(([u, v]) => [Math.max(0, Math.min(1, u - fu)), Math.max(0, Math.min(1, v - fv))]);
}

function mostCommon(cols) {
  const n = new Map();
  let best = null, bn = 0;
  for (const c of cols) {
    if (!c) continue;
    const k = c.join(","), x = (n.get(k) || 0) + 1;
    n.set(k, x);
    if (x > bn) { bn = x; best = c; }
  }
  return best;
}

// Which image covers most triangles (the mesh's one texture).
export function mainImage(model) {
  const n = new Map();
  for (const t of model.tris) if (t.img >= 0) n.set(t.img, (n.get(t.img) || 0) + 1);
  let best = -1, bn = 0;
  for (const [k, v] of n) if (v > bn && model.images[k]?.blob) { best = k; bn = v; }
  return best;
}

export async function loadImage(blob) {
  const url = blob.dataUri || URL.createObjectURL(blob);
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error("can't read the texture image")); img.src = url; });
  return img;
}

// Reads the picked files: one model (.obj/.gltf/.glb) plus its .mtl/.bin/images.
export async function readModelFiles(fileList) {
  const files = new Map([...fileList].map(f => [f.name.toLowerCase(), f]));
  const main = [...fileList].find(f => /\.(gltf|glb)$/i.test(f.name)) || [...fileList].find(f => /\.obj$/i.test(f.name));
  if (!main) throw new Error("pick a .obj, .gltf or .glb file");
  const name = main.name.replace(/\.[^.]+$/, "");
  let model;
  if (/\.obj$/i.test(main.name)) {
    const text = await main.text();
    const lib = (text.match(/^\s*mtllib\s+(.+)$/m) || [])[1];
    const mtl = lib && files.get(lib.trim().split(/[\\/]/).pop().toLowerCase());
    model = parseOBJModel(text, name, mtl ? await mtl.text() : "");
    for (const im of model.images) im.blob = files.get(im.name.toLowerCase()) || null;
  } else model = await parseGLTFModel(await main.arrayBuffer(), name, files);
  return model;
}
