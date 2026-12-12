// PSXForge - mesh primitives, OBJ import and starter project.
// Editor space: right-handed, +Y up. Front faces are counter-clockwise.
// Characters face -Z.

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

class Builder {
  constructor(name, color) { this.name = name; this.color = color; this.verts = []; this.faces = []; this.map = new Map(); }
  v(p) {
    const k = p.map(x => Math.round(x * 100) / 100).join(",");
    if (!this.map.has(k)) { this.map.set(k, this.verts.length); this.verts.push(p.map(x => Math.round(x))); }
    return this.map.get(k);
  }
  // Polygon given CCW (seen from outside). uvs optional.
  poly(pts, uvs, color) {
    const v = pts.map(p => this.v(p));
    uvs = uvs || defaultUV(pts.length);
    this.faces.push({ v, uv: uvs, color: color || null });
  }
  // Polygon whose winding is fixed so it faces away from `center`.
  polyOut(pts, uvs, center, color) {
    const n = cross(sub(pts[1], pts[0]), sub(pts[2], pts[0]));
    const c = pts.reduce((a, p) => [a[0] + p[0] / pts.length, a[1] + p[1] / pts.length, a[2] + p[2] / pts.length], [0, 0, 0]);
    if (dot(n, sub(c, center)) < 0) { pts = pts.slice().reverse(); uvs = uvs ? uvs.slice().reverse() : null; }
    this.poly(pts, uvs, color);
  }
  done(extra) { return { name: this.name, color: this.color, verts: this.verts, faces: this.faces, texture: -1, ...extra }; }
}

function defaultUV(n) {
  if (n === 4) return [[0, 0], [1, 0], [1, 1], [0, 1]];
  if (n === 3) return [[0, 0], [1, 0], [0.5, 1]];
  return Array.from({ length: n }, (_, i) => [0.5 + 0.5 * Math.cos(i / n * 6.283), 0.5 + 0.5 * Math.sin(i / n * 6.283)]);
}

export function makeBox(name, sx, sy, sz, color = [200, 200, 200], opts = {}) {
  const b = new Builder(name, color);
  const x = sx / 2, z = sz / 2, y0 = opts.base ? 0 : -sy / 2, y1 = y0 + sy;
  const c = [0, (y0 + y1) / 2, 0];
  const P = (px, py, pz) => [px, py, pz];
  const uvQ = [[0, 0], [1, 0], [1, 1], [0, 1]];
  b.polyOut([P(-x, y0, z), P(x, y0, z), P(x, y1, z), P(-x, y1, z)], uvQ, c);    // +z
  b.polyOut([P(x, y0, -z), P(-x, y0, -z), P(-x, y1, -z), P(x, y1, -z)], uvQ, c); // -z
  b.polyOut([P(x, y0, z), P(x, y0, -z), P(x, y1, -z), P(x, y1, z)], uvQ, c);     // +x
  b.polyOut([P(-x, y0, -z), P(-x, y0, z), P(-x, y1, z), P(-x, y1, -z)], uvQ, c); // -x
  b.polyOut([P(-x, y1, z), P(x, y1, z), P(x, y1, -z), P(-x, y1, -z)], uvQ, c, opts.topColor); // top
  b.polyOut([P(-x, y0, -z), P(x, y0, -z), P(x, y0, z), P(-x, y0, z)], uvQ, c);  // bottom
  return b.done();
}

// Flat ground, subdivided so the PS1 doesn't drop huge triangles near the camera.
export function makePlane(name, w, d, seg = 8, color = [90, 160, 80], tile = 1) {
  const b = new Builder(name, color);
  for (let i = 0; i < seg; i++) for (let j = 0; j < seg; j++) {
    const x0 = -w / 2 + w * i / seg, x1 = -w / 2 + w * (i + 1) / seg;
    const z0 = -d / 2 + d * j / seg, z1 = -d / 2 + d * (j + 1) / seg;
    const u0 = 0, u1 = tile, checker = (i + j) % 2 ? color.map(c => Math.max(0, c - 18)) : null;
    b.poly([[x0, 0, z1], [x1, 0, z1], [x1, 0, z0], [x0, 0, z0]], [[u0, 0], [u1, 0], [u1, 1], [u0, 1]], checker);
  }
  return b.done({ floor: true });
}

export function makeRamp(name, w, h, d, color = [180, 140, 100]) {
  const b = new Builder(name, color);
  const x = w / 2, z = d / 2, c = [0, h / 3, 0];
  b.polyOut([[-x, 0, z], [x, 0, z], [x, h, -z], [-x, h, -z]], null, c);  // slope
  b.polyOut([[-x, 0, -z], [x, 0, -z], [x, h, -z], [-x, h, -z]], null, c); // back
  b.polyOut([[-x, 0, z], [x, 0, z], [x, 0, -z], [-x, 0, -z]], null, c);   // bottom
  b.polyOut([[x, 0, z], [x, 0, -z], [x, h, -z]], null, c);
  b.polyOut([[-x, 0, z], [-x, 0, -z], [-x, h, -z]], null, c);
  return b.done();
}

export function makeCylinder(name, r, h, n = 8, color = [160, 160, 200], cone = false) {
  const b = new Builder(name, color);
  const c = [0, h / 2, 0], top = [], bot = [];
  for (let i = 0; i < n; i++) {
    const a = i / n * Math.PI * 2;
    bot.push([Math.cos(a) * r, 0, Math.sin(a) * r]);
    top.push(cone ? [0, h, 0] : [Math.cos(a) * r, h, Math.sin(a) * r]);
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, u0 = i / n, u1 = (i + 1) / n;
    if (cone) b.polyOut([bot[i], bot[j], top[i]], [[u0, 0], [u1, 0], [(u0 + u1) / 2, 1]], c);
    else b.polyOut([bot[i], bot[j], top[j], top[i]], [[u0, 0], [u1, 0], [u1, 1], [u0, 1]], c);
  }
  const uvc = Array.from({ length: n }, (_, i) => [0.5 + 0.5 * Math.cos(i / n * 6.283), 0.5 + 0.5 * Math.sin(i / n * 6.283)]);
  b.polyOut(bot, uvc, c);
  if (!cone) b.polyOut(top, uvc, c);
  return b.done();
}

export function makeSphere(name, r, seg = 8, rings = 5, color = [220, 120, 120]) {
  const b = new Builder(name, color);
  const P = (i, j) => {
    const th = j / rings * Math.PI, ph = i / seg * Math.PI * 2;
    return [Math.sin(th) * Math.cos(ph) * r, Math.cos(th) * r, Math.sin(th) * Math.sin(ph) * r];
  };
  for (let j = 0; j < rings; j++) for (let i = 0; i < seg; i++) {
    const a = P(i, j), bb = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1);
    const uv = [[i / seg, 1 - j / rings], [(i + 1) / seg, 1 - j / rings], [(i + 1) / seg, 1 - (j + 1) / rings], [i / seg, 1 - (j + 1) / rings]];
    if (j === 0) b.polyOut([a, c, d], [uv[0], uv[2], uv[3]], [0, 0, 0]);
    else if (j === rings - 1) b.polyOut([a, bb, c], [uv[0], uv[1], uv[2]], [0, 0, 0]);
    else b.polyOut([a, bb, c, d], uv, [0, 0, 0]);
  }
  return b.done();
}

export function makeGem(name, r = 24, color = [255, 220, 40]) {
  const b = new Builder(name, color);
  const top = [0, r * 1.4, 0], bot = [0, -r * 1.4, 0], ring = [];
  for (let i = 0; i < 6; i++) { const a = i / 6 * Math.PI * 2; ring.push([Math.cos(a) * r, 0, Math.sin(a) * r]); }
  for (let i = 0; i < 6; i++) {
    const j = (i + 1) % 6, shade = i % 2 ? color.map(c => Math.round(c * 0.8)) : null;
    b.polyOut([ring[i], ring[j], top], null, [0, 0, 0], shade);
    b.polyOut([ring[i], ring[j], bot], null, [0, 0, 0], shade);
  }
  return b.done({ unlit: false });
}

export function makeSpikes(name, w = 128, h = 48, n = 3, color = [200, 200, 210]) {
  const b = new Builder(name, color);
  const s = w / n;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const cx = -w / 2 + s * (i + 0.5), cz = -w / 2 + s * (j + 0.5), hs = s / 2;
    const apex = [cx, h, cz], c = [cx, h / 4, cz];
    const q = [[cx - hs, 0, cz - hs], [cx + hs, 0, cz - hs], [cx + hs, 0, cz + hs], [cx - hs, 0, cz + hs]];
    for (let k = 0; k < 4; k++) b.polyOut([q[k], q[(k + 1) % 4], apex], null, c, k % 2 ? [150, 150, 160] : null);
  }
  return b.done();
}

// A chunky low-poly character: legs, body, head with a face plate. Faces -Z.
export function makeHero(name, color = [60, 110, 230]) {
  const b = new Builder(name, color);
  const box = (x0, y0, z0, x1, y1, z1, col, front) => {
    const c = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
    const f = [
      [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
      [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]],
      [[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]],
      [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]],
      [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]],
      [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
    ];
    f.forEach((p, i) => b.polyOut(p, null, c, i === 1 && front ? front : col));
  };
  box(-14, 0, -8, -3, 22, 8, [40, 40, 60]);            // legs
  box(3, 0, -8, 14, 22, 8, [40, 40, 60]);
  box(-18, 22, -10, 18, 50, 10, color);                 // body
  box(-13, 50, -12, 13, 74, 12, [240, 200, 160], [255, 255, 255]); // head (face = -Z)
  box(-13, 70, -13, 13, 78, 13, [120, 60, 30]);         // hair
  return b.done();
}

export function makeFlag(name, color = [240, 60, 60]) {
  const b = new Builder(name, color);
  const c = [0, 60, 0];
  const pole = makeCylinder("", 4, 140, 6, [230, 230, 230]);
  pole.faces.forEach(f => b.poly(f.v.map(i => pole.verts[i]), f.uv, [230, 230, 230]));
  b.poly([[4, 140, 0], [4, 100, 0], [64, 120, 0]], null, color);
  b.poly([[64, 120, 0], [4, 100, 0], [4, 140, 0]], null, color);
  b.polyOut([[-40, 0, -40], [40, 0, -40], [40, 0, 40], [-40, 0, 40]], null, [0, -10, 0], [250, 220, 60]);
  return b.done();
}

// Merge another mesh's faces into a builder, offset by `off`
function addMesh(b, m, off = [0, 0, 0], color = null) {
  m.faces.forEach(f => b.poly(f.v.map(i => m.verts[i].map((x, k) => x + off[k])), f.uv, color || f.color || m.color));
}

export function makeSpring(name, color = [230, 60, 60]) {
  const b = new Builder(name, color);
  addMesh(b, makeCylinder("", 40, 12, 8, [120, 120, 130]), [0, 0, 0], [120, 120, 130]);
  addMesh(b, makeCylinder("", 16, 20, 6, [200, 200, 210]), [0, 12, 0], [200, 200, 210]);
  addMesh(b, makeCylinder("", 44, 12, 8, color), [0, 32, 0], color);
  return b.done();
}

export function makeKey(name, color = [255, 200, 40]) {
  const b = new Builder(name, color);
  const bx = (x0, y0, x1, y1) => addMesh(b, makeBox("", x1 - x0, y1 - y0, 8, color), [(x0 + x1) / 2, (y0 + y1) / 2, 0], color);
  bx(-6, 0, 6, 40);        // shaft
  bx(-18, 40, 18, 64);     // bow
  bx(6, 4, 16, 10);        // teeth
  bx(6, 14, 14, 20);
  return b.done();
}

export function makeDoor(name, color = [150, 90, 50]) {
  const b = new Builder(name, color);
  addMesh(b, makeBox("", 128, 192, 24, color, { base: true }), [0, 0, 0], color);
  addMesh(b, makeBox("", 24, 24, 32, [255, 200, 40]), [0, 96, 0], [255, 200, 40]);  // lock plate
  return b.done();
}

export function makeCoin(name, color = [255, 210, 60]) {
  const b = new Builder(name, color);
  const n = 8, r = 20, t = 4, ring = [];
  for (let i = 0; i < n; i++) { const a = i / n * Math.PI * 2; ring.push([Math.cos(a) * r, Math.sin(a) * r]); }
  const front = ring.map(([x, y]) => [x, y, -t]), back = ring.map(([x, y]) => [x, y, t]);
  b.polyOut(front, null, [0, 0, 0]);
  b.polyOut(back, null, [0, 0, 0]);
  for (let i = 0; i < n; i++) { const j = (i + 1) % n; b.polyOut([front[i], front[j], back[j], back[i]], null, [0, 0, 0], color.map(c => Math.round(c * 0.75))); }
  return b.done();
}

export function makeCheckpoint(name, color = [60, 200, 255]) {
  const b = new Builder(name, color);
  addMesh(b, makeCylinder("", 40, 8, 8, [150, 150, 160]), [0, 0, 0], [150, 150, 160]);
  addMesh(b, makeCylinder("", 5, 96, 6, [220, 220, 230]), [0, 8, 0], [220, 220, 230]);
  addMesh(b, makeGem("", 16, color), [0, 120, 0], color);
  return b.done();
}

export function makeSwitch(name, color = [240, 60, 60]) {
  const b = new Builder(name, color);
  addMesh(b, makeBox("", 64, 16, 64, [120, 120, 130], { base: true }), [0, 0, 0], [120, 120, 130]);
  addMesh(b, makeBox("", 32, 12, 32, color, { base: true }), [0, 16, 0], color);
  return b.done();
}

export function makeEnemy(name, color = [200, 60, 160]) {
  const b = new Builder(name, color);
  addMesh(b, makeSphere("", 36, 8, 5, color), [0, 36, 0], color);
  addMesh(b, makeBox("", 10, 14, 6, [255, 255, 255]), [-12, 46, -33], [255, 255, 255]);   // eyes (face -Z)
  addMesh(b, makeBox("", 10, 14, 6, [255, 255, 255]), [12, 46, -33], [255, 255, 255]);
  return b.done();
}

export const PRIMITIVES = {
  "Cube": () => makeBox("Cube", 128, 128, 128, [200, 200, 200], { base: true }),
  "Ground": () => makePlane("Ground", 2048, 2048, 16),
  "Platform": () => makeBox("Platform", 256, 32, 256, [190, 150, 110], { topColor: [120, 200, 90] }),
  "Ramp": () => makeRamp("Ramp", 256, 128, 256),
  "Crate": () => makeBox("Crate", 96, 96, 96, [170, 115, 60], { base: true }),
  "Pillar": () => makeCylinder("Pillar", 48, 256, 8),
  "Cone": () => makeCylinder("Cone", 64, 128, 8, [240, 140, 40], true),
  "Sphere": () => makeSphere("Sphere", 48),
  "Gem": () => makeGem("Gem"),
  "Spikes": () => makeSpikes("Spikes"),
  "Hero": () => makeHero("Hero"),
  "Hero 2": () => makeHero("Hero 2", [220, 70, 60]),
  "Goal Flag": () => makeFlag("Goal Flag"),
  "Spring": () => makeSpring("Spring"),
  "Key": () => makeKey("Key"),
  "Door": () => makeDoor("Door"),
  "Coin": () => makeCoin("Coin"),
  "Checkpoint": () => makeCheckpoint("Checkpoint"),
  "Switch": () => makeSwitch("Switch"),
  "Enemy": () => makeEnemy("Enemy"),
};

// ---------------------------------------------------------------- OBJ --

export function parseOBJ(text, name = "Model", targetSize = 160) {
  const pos = [], uvs = [], faces = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === "#") continue;
    const t = line.split(/\s+/);
    if (t[0] === "v") pos.push([+t[1], +t[2], +t[3]]);
    else if (t[0] === "vt") uvs.push([+t[1], +(t[2] || 0)]);
    else if (t[0] === "f") {
      const idx = t.slice(1).map(s => {
        const [vi, ti] = s.split("/");
        const v = parseInt(vi), u = ti ? parseInt(ti) : NaN;
        return [v < 0 ? pos.length + v : v - 1, isNaN(u) ? -1 : (u < 0 ? uvs.length + u : u - 1)];
      });
      faces.push(idx);
    }
  }
  if (!pos.length) throw new Error("OBJ has no vertices");
  // Fit to targetSize and sit on the ground (y=0)
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (const p of pos) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], p[i]); hi[i] = Math.max(hi[i], p[i]); }
  const size = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
  const s = targetSize / size, cx = (lo[0] + hi[0]) / 2, cz = (lo[2] + hi[2]) / 2;
  const verts = pos.map(p => [Math.round((p[0] - cx) * s), Math.round((p[1] - lo[1]) * s), Math.round((p[2] - cz) * s)]);
  const out = faces.filter(f => f.length >= 3).map(f => ({
    v: f.map(x => x[0]),
    uv: f.map(x => x[1] >= 0 && uvs[x[1]] ? [uvs[x[1]][0] - Math.floor(uvs[x[1]][0]), uvs[x[1]][1] - Math.floor(uvs[x[1]][1])] : [0, 0]),
    color: null,
  }));
  return { name, color: [200, 200, 200], verts, faces: out, texture: -1 };
}

// ------------------------------------------------------- starter project --

export function defaultParams(behavior) {
  switch (behavior) {
    case "player": case "player2": return { speed: 6, jump: 14 };
    case "spinner": return { speed: 3 };
    case "patrol": return { offset: [256, 0, 0], speed: 16 };
    case "mover": return { offset: [0, 128, 0], speed: 12 };
    case "goal": return { alwaysOpen: false };
    case "spring": return { power: 22 };
    case "key": case "door": return { color: 0 };
    case "trigger": return { once: true, pressX: false, size: [128, 128, 128] };
    case "chaser": return { range: 600, speed: 3 };
    case "falling": return { delay: 30 };
    case "coin": return { score: 10 };
    case "part": return { idle: "", move: "", air: "" };
    default: return {};
  }
}

export function newEntity(name, mesh, behavior, pos, extra = {}) {
  return { name, mesh, behavior, pos, rot: [0, 0, 0], scale: 1, solid: behavior === "static", hidden: false,
    params: defaultParams(behavior), ...extra };
}

// A box whose top face sits at y = 0 (arms and legs pivot at the shoulder / hip).
function makeLimb(name, sx, sy, sz, color) {
  const m = makeBox(name, sx, sy, sz, color, { base: true });
  m.verts = m.verts.map(([x, y, z]) => [x, y - sy, z]);
  return m;
}

// Walk / idle / jump clips shared by every rigged character (made once per project).
export const RIG_ANIMS = {
  "Walk swing A": { mode: "loop", smooth: true, keys: [{ t: 0, rot: [32, 0, 0] }, { t: 14, rot: [-32, 0, 0] }, { t: 28, rot: [32, 0, 0] }] },
  "Walk swing B": { mode: "loop", smooth: true, keys: [{ t: 0, rot: [-32, 0, 0] }, { t: 14, rot: [32, 0, 0] }, { t: 28, rot: [-32, 0, 0] }] },
  "Walk bob": { mode: "loop", smooth: true, keys: [{ t: 0 }, { t: 7, pos: [0, 3, 0] }, { t: 14 }] },
  "Idle breathe": { mode: "loop", smooth: true, keys: [{ t: 0 }, { t: 50, pos: [0, 2, 0] }, { t: 100 }] },
  "Jump legs": { mode: "once", smooth: true, keys: [{ t: 0 }, { t: 8, rot: [-40, 0, 0], pos: [0, 4, 0] }] },
  "Jump arms": { mode: "once", smooth: true, keys: [{ t: 0 }, { t: 8, rot: [-150, 0, 0] }] },
};

// A player (or enemy) made of parts: body, head, two arms and two legs, each a
// "part" child that plays walk / idle / jump clips from what the root is doing.
// Adds the meshes and clips it needs to the project; returns the new entities.
export function addCharacter(project, name, pos, behavior = "player", color = [60, 110, 230]) {
  const skin = [240, 200, 160], dark = color.map(c => Math.round(c * 0.6));
  const meshIdx = (n, make) => {
    let i = project.meshes.findIndex(m => m.name === n);
    if (i < 0) { project.meshes.push(make()); i = project.meshes.length - 1; }
    return i;
  };
  const mBody = meshIdx(`${name} body`, () => makeBox(`${name} body`, 24, 22, 14, color, { base: true }));
  const mHead = meshIdx(`${name} head`, () => makeBox(`${name} head`, 16, 16, 16, skin, { base: true }));
  const mArm = meshIdx(`${name} arm`, () => makeLimb(`${name} arm`, 6, 20, 6, color));
  const mLeg = meshIdx(`${name} leg`, () => makeLimb(`${name} leg`, 8, 22, 8, dark));
  project.anims = project.anims || [];
  for (const [n, c] of Object.entries(RIG_ANIMS)) if (!project.anims.some(a => a.name === n)) project.anims.push({ name: n, ...JSON.parse(JSON.stringify(c)) });
  const [x, y, z] = pos;
  const root = newEntity(name, -1, behavior, [x, y, z], { shadow: true, params: { ...defaultParams(behavior), size: [24, 62, 16] } });
  const part = (n, mesh, off, idle, move, air) => newEntity(`${name} ${n}`, mesh, "part", [x + off[0], y + off[1], z + off[2]],
    { parent: name, solid: false, params: { idle: idle || "", move: move || "", air: air || "" } });
  return [root,
    part("body", mBody, [0, 22, 0], "Idle breathe", "Walk bob", ""),
    part("head", mHead, [0, 44, 0], "Idle breathe", "Walk bob", ""),
    part("arm L", mArm, [-15, 42, 0], "", "Walk swing B", "Jump arms"),
    part("arm R", mArm, [15, 42, 0], "", "Walk swing A", "Jump arms"),
    part("leg L", mLeg, [-6, 22, 0], "", "Walk swing A", "Jump legs"),
    part("leg R", mLeg, [6, 22, 0], "", "Walk swing B", "Jump legs"),
  ];
}

export function newScene(name) {
  return {
    name, bg: [70, 110, 170], ambient: [110, 110, 130], lightDir: [0.4, 1, 0.5],
    camera: { mode: "follow", dist: 520, height: 260, pos: [0, 400, 800] },
    killY: -600, drawDist: 6000, entities: [],
  };
}

export function demoProject() {
  const meshes = [
    makePlane("Ground", 1536, 1536, 12), makeHero("Hero"), makeGem("Gem"),
    makeBox("Platform", 256, 32, 256, [190, 150, 110], { topColor: [120, 200, 90] }),
    makeSpikes("Spikes"), makeFlag("Goal Flag"), makeBox("Crate", 96, 96, 96, [170, 120, 60], { base: true }),
    makeSphere("Blob", 40, 8, 5, [220, 60, 90]), makeCylinder("Pillar", 40, 200, 8, [200, 200, 220]),
    makeRamp("Ramp", 192, 96, 256),
  ];
  const [G, H, GEM, PLAT, SPK, FLAG, CRATE, BLOB, PIL, RAMP] = meshes.map((_, i) => i);
  meshes[G].texture = 0;
  meshes[CRATE].texture = 1;

  const s1 = newScene("1-1 GREEN HILLS");
  s1.entities = [
    newEntity("Ground", G, "static", [0, 0, 0], { box: { center: [0, -16, 0], half: [768, 16, 768] } }),
    newEntity("Player", H, "player", [0, 0, 500], { rot: [0, 0, 0] }),
    newEntity("Gem 1", GEM, "collect", [-300, 60, 200]),
    newEntity("Gem 2", GEM, "collect", [300, 60, 0]),
    newEntity("Gem 3", GEM, "collect", [0, 230, -250]),
    newEntity("Crate 1", CRATE, "static", [-300, 0, 0]),
    newEntity("Crate 2", CRATE, "static", [200, 0, 250]),
    newEntity("Platform", PLAT, "mover", [0, 40, -250], { params: { offset: [0, 120, 0], speed: 14 } }),
    newEntity("Blob", BLOB, "patrol", [-200, 40, -500], { params: { offset: [400, 0, 0], speed: 18 } }),
    newEntity("Pillar L", PIL, "static", [-600, 0, -600]),
    newEntity("Pillar R", PIL, "static", [600, 0, -600]),
    newEntity("Goal", FLAG, "goal", [0, 0, -620]),
  ];
  const s2 = newScene("1-2 SKY STEPS");
  s2.bg = [30, 20, 60]; s2.ambient = [90, 80, 120]; s2.killY = -500;
  s2.entities = [
    newEntity("Start", PLAT, "static", [0, 0, 500], { scale: 1.5 }),
    newEntity("Player", H, "player", [0, 30, 520]),
    newEntity("Step 1", PLAT, "static", [0, 60, 200]),
    newEntity("Mover", PLAT, "mover", [-150, 100, -50], { params: { offset: [300, 0, 0], speed: 10 } }),
    newEntity("Step 2", PLAT, "static", [0, 150, -320]),
    newEntity("Spikes", SPK, "hazard", [60, 166, -320], { scale: 0.6 }),
    newEntity("Gem A", GEM, "collect", [0, 130, 200]),
    newEntity("Gem B", GEM, "collect", [-150, 170, -50]),
    newEntity("Gem C", GEM, "collect", [-60, 230, -320]),
    newEntity("Lift", PLAT, "mover", [0, 150, -600], { params: { offset: [0, 160, 0], speed: 12 } }),
    newEntity("Top", PLAT, "static", [0, 330, -880]),
    newEntity("Goal", FLAG, "goal", [0, 346, -900]),
  ];
  return {
    name: "demo", title: "GEM QUEST", subtitle: "A PSXFORGE ADVENTURE", lives: 3, titleBg: [20, 10, 40],
    textures: [proceduralTexture("Grass", "grass"), proceduralTexture("Crate", "crate")],
    meshes, scenes: [s1, s2],
  };
}

// Procedural 16-colour textures (deterministic).
export function proceduralTexture(name, kind, size = 64) {
  let seed = 1234;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const idx = new Array(size * size);
  let palette;
  if (kind === "grass") {
    palette = Array.from({ length: 16 }, (_, i) => [50 + i * 6, 110 + i * 7, 40 + i * 3]);
    for (let i = 0; i < idx.length; i++) idx[i] = Math.min(15, Math.floor(rnd() * 10 + rnd() * 6));
  } else if (kind === "crate") {
    palette = Array.from({ length: 16 }, (_, i) => [90 + i * 9, 55 + i * 6, 25 + i * 3]);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const edge = x < 5 || y < 5 || x >= size - 5 || y >= size - 5 || Math.abs(x - y) < 4 || Math.abs(x + y - size) < 4;
      const grain = Math.floor(6 + 3 * Math.sin(y * 0.7 + rnd()) + rnd() * 3);
      idx[y * size + x] = edge ? Math.floor(rnd() * 3) : Math.min(15, grain + 3);
    }
  } else if (kind === "brick") {
    palette = Array.from({ length: 16 }, (_, i) => i < 3 ? [150 + i * 20, 150 + i * 20, 140 + i * 20] : [100 + i * 8, 40 + i * 3, 30 + i * 2]);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const row = Math.floor(y / 8), off = row % 2 ? 8 : 0;
      const mortar = y % 8 === 0 || (x + off) % 16 === 0;
      idx[y * size + x] = mortar ? Math.floor(rnd() * 3) : 3 + Math.floor(rnd() * 13);
    }
  } else { // checker
    palette = Array.from({ length: 16 }, (_, i) => [i * 16, i * 16, i * 16]);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) idx[y * size + x] = ((x >> 3) + (y >> 3)) % 2 ? 14 : 4;
  }
  return { name, w: size, h: size, palette, indices: idx, transparent: false };
}
