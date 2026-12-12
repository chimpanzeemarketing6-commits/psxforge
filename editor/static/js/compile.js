// PSXForge - converts editor data to engine (GTE) space exactly like
// exporter/export.py does, so the preview and play mode see what the PS1 sees.

export const ONE = 4096;
export const BEHAVIORS = ["static", "player", "spinner", "collect", "patrol", "goal", "mover", "hazard",
  "checkpoint", "spring", "key", "door", "trigger", "chaser", "falling", "coin", "part", "player2"];
export const B = Object.fromEntries(BEHAVIORS.map((b, i) => [b.toUpperCase(), i]));
export const ACTIONS = ["message", "enable", "disable", "toggle", "teleport", "scene", "sound",
  "checkpoint", "score", "life", "hurt", "clear", "music", "animate", "dialogue"];
export const A = Object.fromEntries(ACTIONS.map((b, i) => [b.toUpperCase(), i]));
export const SFX_EVENTS = ["jump", "coin", "gem", "hurt", "stomp", "spring", "key", "door",
  "checkpoint", "clear", "select", "message", "1up"];
export const SFX = Object.fromEntries(SFX_EVENTS.map((b, i) => [b.toUpperCase(), i]));
export const CAM_MODES = ["follow", "fixed", "side", "top"];
export const FLAG_SOLID = 1, FLAG_HIDDEN = 2, FLAG_STOMP = 4, FLAG_DISABLED = 8, FLAG_SHADOW = 16, FLAG_ANIM_STOP = 32, FLAG_PUSH = 64, FLAG_SLOPE = 128;
export const ANIM_MODES = ["loop", "once", "pingpong"];

// export.py anim_keys(): keys sorted by frame, starting at 0, and the length.
export function animKeys(clip) {
  let keys = (clip.keys || []).filter(k => Math.trunc(k.t || 0) >= 0).slice().sort((a, b) => Math.trunc(a.t || 0) - Math.trunc(b.t || 0));
  if (!keys.length || Math.trunc(keys[0].t || 0) > 0) keys = [{ t: 0 }, ...keys];
  const last = Math.trunc(keys[keys.length - 1].t || 0);
  return { keys, length: clamp(Math.trunc(clip.length || last || 1), 1, 65535) };
}

// engine.c anim_apply(): a compiled clip's offset at clock value `at`.
export function animSample(a, at) {
  const L = a.length || 1;
  let t = at;
  if (a.mode === 2) t = t <= L ? t : 2 * L - t;
  else if (t > L) t = L;
  const k = a.keys;
  let k0 = k[0], k1 = k[0], f = 0;
  if (k.length > 1 && t > k[0].t) {
    let j = 0;
    while (j + 1 < k.length && k[j + 1].t <= t) j++;
    k0 = k[j]; k1 = j + 1 < k.length ? k[j + 1] : k0;
    if (k1 !== k0) {
      f = Math.trunc(((t - k0.t) << 12) / (k1.t - k0.t));
      if (a.smooth) f = (((f * f) >> 12) * (3 * ONE - 2 * f)) >> 12;
    }
  }
  const lerp = n => k0[n] + (((k1[n] - k0[n]) * f) >> 12);
  return { x: lerp("x"), y: lerp("y"), z: lerp("z"), rx: lerp("rx"), ry: lerp("ry"), rz: lerp("rz"), scale: lerp("scale") };
}

// export.py export_anims(): clips in engine units.
export function compileAnims(project) {
  return (project.anims || []).map(c => {
    const { keys, length } = animKeys(c);
    const mode = ANIM_MODES.indexOf(c.mode || "loop");
    return {
      name: c.name, length, mode: mode < 0 ? 0 : mode, smooth: c.smooth ? 1 : 0,
      keys: keys.map(k => {
        const [x, y, z] = toEngine(k.pos || [0, 0, 0]).map(Math.round), r = k.rot || [0, 0, 0];
        return { t: clamp(Math.trunc(k.t || 0), 0, 65535), x, y, z,
          rx: Math.round(+r[0] * ONE / 360), ry: -Math.round(+r[1] * ONE / 360) | 0, rz: -Math.round(+r[2] * ONE / 360) | 0,
          scale: Math.round(+(k.scale ?? 1) * ONE) };
      }),
    };
  });
}
export const FACE_DOUBLE = 1, FACE_UNLIT = 2, FACE_SEMI = 4, FACE_FLOOR = 8;

// Same approximation as libpsn00b's isin() (coranac isin_S4), so play mode
// matches the console bit for bit.
function psnSin(x) {
  const c = x << 20;
  x -= 1 << 10;
  x = (x << 21) >> 21;
  x = Math.imul(x, x) >> 6;
  let y = 19900 - (Math.imul(x, 3516) >> 14);
  y = 4096 - (Math.imul(x, y) >> 16);
  return c >= 0 ? y : -y;
}
const SIN = new Int16Array(4096);
for (let i = 0; i < 4096; i++) SIN[i] = psnSin(i);
export const isin = a => SIN[a & 4095];
export const icos = a => SIN[(a + 1024) & 4095];

export const toEngine = v => [v[0], -v[1], -v[2]];
export const fromEngine = v => [v[0], -v[1], -v[2]];
export const degToAng = d => ((Math.round(d * ONE / 360) % ONE) + ONE) % ONE;
const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
const norm = v => { const l = Math.hypot(...v); return l > 1e-9 ? v.map(x => x / l) : [0, 0, 0]; };
const rgb = (c, d) => (c || d).slice(0, 3).map(x => clamp(Math.round(x), 0, 255));

// PS1 RotMatrix (Rx * Ry * Rz) with angles in 4096 units. Returns 3x3 floats.
export function rotMatrix(rx, ry, rz) {
  const sx = isin(rx) / ONE, cx = icos(rx) / ONE, sy = isin(ry) / ONE, cy = icos(ry) / ONE, sz = isin(rz) / ONE, cz = icos(rz) / ONE;
  const X = [[1, 0, 0], [0, cx, -sx], [0, sx, cx]], Y = [[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]], Z = [[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]];
  return mul3(mul3(X, Y), Z);
}
export function rotMatrixRad(rx, ry, rz) {
  const sx = Math.sin(rx), cx = Math.cos(rx), sy = Math.sin(ry), cy = Math.cos(ry), sz = Math.sin(rz), cz = Math.cos(rz);
  return mul3(mul3([[1, 0, 0], [0, cx, -sx], [0, sx, cx]], [[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]]), [[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]]);
}
export function mul3(a, b) {
  const r = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
  return r;
}
export const apply3 = (m, v) => [0, 1, 2].map(i => m[i][0] * v[0] + m[i][1] * v[1] + m[i][2] * v[2]);

function triangulate(faces) {
  const out = [];
  for (const f of faces) {
    const uv = f.uv || f.v.map(() => [0, 0]);
    for (let k = 1; k < f.v.length - 1; k++) out.push({ ...f, v: [f.v[0], f.v[k], f.v[k + 1]], uv: [uv[0], uv[k], uv[k + 1]] });
  }
  return out;
}

export function compileMesh(m, textures) {
  let tex = m.texture ?? -1;
  if (tex < 0 || tex >= textures.length) tex = -1;
  const tw = tex >= 0 ? textures[tex].w : 1, th = tex >= 0 ? textures[tex].h : 1;
  const verts = m.verts.map(v => toEngine(v).map(Math.round));
  let radius = 0;
  for (const v of verts) radius = Math.max(radius, Math.hypot(...v));
  const flags = (m.doubleSided ? 1 : 0) | (m.unlit ? 2 : 0) | (m.semiTransparent ? 4 : 0) | (m.floor ? 8 : 0);
  const faces = triangulate(m.faces).map(f => {
    const [a, b, c] = f.v.map(i => m.verts[i]);
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = toEngine(norm([u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]])).map(x => Math.round(x * ONE));
    let col = rgb(f.color || m.color, [200, 200, 200]);
    if (tex >= 0) col = col.map(x => Math.floor(x * 128 / 255));
    const uv = [];
    for (const t of f.uv) uv.push(clamp(Math.round(+t[0] * (tw - 1)), 0, 255), clamp(Math.round((1 - +t[1]) * (th - 1)), 0, 255));
    return { v: f.v, uv, col, flags, n };
  });
  return { verts, faces, texture: tex, radius: Math.floor(radius) + 1, tris: faces.length };
}

export function meshBounds(m, rot, scale) {
  const R = rotMatrixRad(...rot.map(a => a * Math.PI / 180));
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (const v of m.verts) {
    const p = toEngine(apply3(R, v).map(x => x * scale));
    for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], p[i]); hi[i] = Math.max(hi[i], p[i]); }
  }
  return [lo, hi];
}

// Which way a ramp's top rises (engine space): 1 +x, 2 -x, 3 +z, 4 -z. The
// highest vertices sit on the high side, away from the box centre (export.py slope_dir).
export function slopeDir(m, rot, scale) {
  if (!m || !m.verts.length) return 3;
  const R = rotMatrixRad(...rot.map(a => a * Math.PI / 180));
  const pts = m.verts.map(v => toEngine(apply3(R, v).map(x => x * scale)));
  const [lo, hi] = meshBounds(m, rot, scale);
  const top = pts.filter(p => p[1] <= lo[1] + 0.5);
  const dx = top.reduce((a, p) => a + p[0], 0) / top.length - (lo[0] + hi[0]) / 2;
  const dz = top.reduce((a, p) => a + p[2], 0) / top.length - (lo[2] + hi[2]) / 2;
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 1 : 2;
  return dz >= 0 ? 3 : 4;
}

export function compileEntity(e, meshes, actionRange = [0, 0], anims = []) {
  const beh = Math.max(0, BEHAVIORS.indexOf(e.behavior || "static"));
  let mesh = e.mesh ?? -1;
  if (mesh >= meshes.length) mesh = -1;
  const rot = e.rot || [0, 0, 0], scale = +(e.scale ?? 1);
  let c, h;
  if (e.box) { c = toEngine(e.box.center); h = e.box.half; }
  else if (mesh >= 0 && meshes[mesh].verts.length) {
    const [lo, hi] = meshBounds(meshes[mesh], rot, scale);
    c = [0, 1, 2].map(i => (lo[i] + hi[i]) / 2); h = [0, 1, 2].map(i => (hi[i] - lo[i]) / 2);
  } else { const sz = (e.params || {}).size || [64, 64, 64]; h = sz.slice(0, 3).map(x => Math.abs(+x) / 2); c = [0, -h[1], 0]; }
  if (h[1] < 16) { c = [c[0], c[1] + (16 - h[1]), c[2]]; h = [h[0], 16, h[2]]; } // thick floors
  const prm = e.params || {};
  let p = [0, 0, 0, 0];
  const be = e.behavior;
  if (be === "player" || be === "player2") p = [prm.speed ?? 6, prm.jump ?? 14, 0, 0];
  else if (be === "spinner") p = [Math.round((prm.speed ?? 3) * ONE / 360), 0, 0, 0];
  else if (be === "patrol" || be === "mover") { const o = toEngine(prm.offset || [0, 0, 0]); p = [...o, prm.speed ?? 16]; }
  else if (be === "goal") p = [prm.alwaysOpen ? 1 : 0, 0, 0, 0];
  else if (be === "spring") p = [prm.power ?? 22, 0, 0, 0];
  else if (be === "key" || be === "door") p = [clamp(Math.trunc(prm.color ?? 0), 0, 7), 0, 0, 0];
  else if (be === "trigger") p = [actionRange[0], actionRange[1], ((prm.once ?? true) ? 1 : 0) | (prm.pressX ? 2 : 0), 0];
  else if (be === "chaser") p = [prm.range ?? 600, prm.speed ?? 3, 0, 0];
  else if (be === "falling") p = [prm.delay ?? 30, 0, 0, 0];
  else if (be === "coin") p = [prm.score ?? 10, 0, 0, 0];
  else if (be === "part") p = [...["idle", "move", "air"].map(k => prm[k] ? anims.findIndex(a => a.name === prm[k]) + 1 : 0), 0];
  const isStatic = (be || "static") === "static";
  const slope = isStatic && e.solid && e.slope, push = isStatic && e.solid && e.pushable && !slope;
  if (slope) p[2] = mesh >= 0 ? slopeDir(meshes[mesh], rot, scale) : 3;
  const pos = toEngine(e.pos || [0, 0, 0]).map(Math.round);
  return {
    mesh, behavior: beh,
    flags: (e.solid ? FLAG_SOLID : 0) | (e.hidden ? FLAG_HIDDEN : 0) | (e.stompable ? FLAG_STOMP : 0) |
      (e.startDisabled ? FLAG_DISABLED : 0) | (e.shadow ? FLAG_SHADOW : 0) | (e.anim && e.animStopped ? FLAG_ANIM_STOP : 0) |
      (push ? FLAG_PUSH : 0) | (slope ? FLAG_SLOPE : 0),
    x: pos[0], y: pos[1], z: pos[2],
    rx: degToAng(rot[0]), ry: (ONE - degToAng(rot[1])) % ONE, rz: (ONE - degToAng(rot[2])) % ONE,
    scale: Math.round(scale * ONE),
    bx: Math.round(c[0]), by: Math.round(c[1]), bz: Math.round(c[2]),
    hx: Math.max(1, Math.round(h[0])), hy: Math.max(1, Math.round(h[1])), hz: Math.max(1, Math.round(h[2])),
    p: p.map(Math.round),
  };
}

// psxscript.py wrap_pages(): dialogue pages split by a blank line or every 4 lines, joined by \f
export const DIALOGUE_NAME = 20;
export function wrapPages(text, width = 36, lines = 4) {
  const pages = [];
  for (const para of String(text).replace(/\r/g, "").split("\n\n")) {
    if (!para.trim()) continue;
    const ls = wrapText(para, width, 10000).split("\n");
    for (let k = 0; k < ls.length; k += lines) pages.push(ls.slice(k, k + lines).join("\n"));
  }
  return pages.slice(0, 32).join("\f");
}
// Same word wrap as export.py: upper case, 36 columns, 4 lines.
export function wrapText(text, width = 36, lines = 4) {
  const out = [];
  for (const para of String(text).toUpperCase().split("\n")) {
    let cur = "";
    for (let w of para.split(/\s+/).filter(Boolean)) {
      while (w.length > width) { if (cur) { out.push(cur); cur = ""; } out.push(w.slice(0, width)); w = w.slice(width); }
      if (cur && cur.length + 1 + w.length > width) { out.push(cur); cur = w; }
      else cur = cur ? cur + " " + w : w;
    }
    out.push(cur);
  }
  return out.slice(0, lines).join("\n");
}

export function soundIndex(sounds, ref) {
  if (ref === undefined || ref === null || ref === "" || ref === -1) return -1;
  if (typeof ref === "number") return ref >= 0 && ref < sounds.length ? ref : -1;
  return sounds.findIndex(s => s.name === ref);
}

const i16 = v => clamp(Math.round(+v || 0), -32768, 32767);

function compileActions(e, names, sounds, nscenes, strings) {
  const out = [];
  for (const a of e.actions || []) {
    const t = ACTIONS.indexOf(a.type || "message");
    if (t < 0) continue;
    let target = -1, va = 0, vb = 0, vc = 0;
    const ty = ACTIONS[t];
    if (ty === "enable" || ty === "disable" || ty === "toggle" || ty === "animate") target = names.has(a.target) ? names.get(a.target) : -1;
    else if (ty === "message") { va = strings.length; strings.push(wrapText(a.text || "")); vb = clamp(Math.trunc(a.frames ?? 180), 0, 32767); }
    else if (ty === "teleport" || ty === "checkpoint") [va, vb, vc] = toEngine(a.pos || [0, 0, 0]).map(i16);
    else if (ty === "dialogue") {
      va = strings.length; strings.push(String(a.speaker || "").toUpperCase().trim().slice(0, DIALOGUE_NAME));
      vb = strings.length; strings.push(wrapPages(a.text || ""));
    }
    else if (ty === "scene") va = clamp(Math.trunc(a.scene ?? 0), 0, Math.max(0, nscenes - 1));
    else if (ty === "sound" || ty === "music") va = soundIndex(sounds, a.sound);
    else if (ty === "score" || ty === "life") va = i16(a.amount ?? (ty === "score" ? 100 : 1));
    out.push({ type: t, target, a: va, b: vb, c: vc });
  }
  return out;
}

// Same as export.py scene_tree(): parent index (by name) and depth per entity.
export const MAX_DEPTH = 15;
export function sceneTree(list) {
  const names = new Map();
  list.forEach((e, i) => { if (!names.has(e.name)) names.set(e.name, i); });
  const parent = list.map((e, i) => {
    let pi = e.parent && names.has(e.parent) ? names.get(e.parent) : -1;
    if (e.behavior === "player" || e.behavior === "player2" || pi === i) pi = -1;
    return pi;
  });
  const depth = list.map((e, i) => {
    let d = 0, j = i;
    while (parent[j] >= 0) { j = parent[j]; if (++d > MAX_DEPTH) return -1; }   // -1: a cycle
    return d;
  });
  return { parent, depth };
}

// Same as export.py script_var_values()
export function scriptVarValues(r, e) {
  const over = e.vars || {};
  return r.vars.map(v => {
    if (v.export && v.name in over && isFinite(+over[v.name]) && over[v.name] !== "" && over[v.name] !== null)
      return Math.round(+over[v.name]) | 0;
    return v.default;
  });
}

// Same as export.py expand_pools(): an entity with "pool": N becomes N
// copies with the same name that start disabled, for script spawn().
export const MAX_POOL = 64;
export function expandPools(list) {
  const out = [];
  for (const e of list) {
    const n = e.behavior === "player" || e.behavior === "player2" ? 0 : Math.max(0, Math.min(MAX_POOL, Math.trunc(+e.pool || 0)));
    if (!n) { out.push(e); continue; }
    for (let k = 0; k < n; k++) { const c = { ...e, startDisabled: true }; delete c.pool; out.push(c); }
  }
  return out;
}

// scripts: [{name, ...compiler result}] in project order (missing/broken ones: { name, ok: false, vars: [] })
// pools: expand spawn pools like the exporter (off for editor views, where indices must match the entity list)
export function compileScene(s, meshes, sounds = [], nscenes = 1, scripts = [], pools = true, anims = []) {
  const L = norm(toEngine(s.lightDir || [0.4, 1, -0.3])).map(x => Math.round(x * ONE));
  const cam = s.camera || {};
  const list = pools ? expandPools(s.entities || []) : (s.entities || []);
  const names = new Map();
  list.forEach((e, i) => { if (!names.has(e.name)) names.set(e.name, i); });
  const actions = [], strings = [], varInit = [];
  const tree = sceneTree(list);
  const scriptNames = scripts.map(r => r.name);
  const ents = list.map((e, ei) => {
    let rng = [0, 0];
    if (e.behavior === "trigger") {
      const acts = compileActions(e, names, sounds, nscenes, strings);
      rng = [actions.length, acts.length];
      actions.push(...acts);
    }
    const ce = compileEntity(e, meshes, rng, anims);
    ce.parent = tree.parent[ei];
    ce.depth = Math.max(0, tree.depth[ei]);
    ce.script = -1; ce.vars = 0;
    ce.anim = e.anim ? anims.findIndex(a => a.name === e.anim) + 1 : 0;
    const si = e.script ? scriptNames.indexOf(e.script) : -1;
    if (si >= 0) {
      ce.script = si; ce.vars = varInit.length;
      varInit.push(...scriptVarValues(scripts[si], e));
    }
    return ce;
  });
  const fog = s.fog || {};
  const fogNear = Math.trunc(fog.near ?? 1500);
  const mode = CAM_MODES.indexOf(cam.mode || "follow");
  return {
    name: s.name, ents,
    bg: rgb(s.bg, [40, 40, 80]), ambient: rgb(s.ambient, [90, 90, 110]), light: L,
    cam_mode: Math.max(0, mode), cam_dist: cam.dist ?? 500, cam_height: cam.height ?? 220,
    cam_yaw: (ONE - degToAng(+(cam.yaw ?? 0))) % ONE,
    cam_pos: toEngine(cam.pos || [0, 400, -800]).map(Math.round),
    kill_y: -(s.killY ?? -1500), draw_dist: s.drawDist ?? 8000,
    fog_on: fog.on ? 1 : 0, fog: rgb(fog.color, [110, 110, 130]), fog_near: fogNear,
    fog_far: Math.max(fogNear + 1, Math.trunc(fog.far ?? 4000)),
    time_limit: clamp(Math.trunc(s.timeLimit || 0), 0, 9999), music: soundIndex(sounds, s.music),
    actions, strings,
    var_init: varInit, nvars: varInit.length, max_depth: Math.max(0, ...ents.map(e => e.depth)),
    names: list.map(e => e.name || ""),
  };
}

export function compileTexture(t) {
  // Returns RGBA lookup (Uint32, ABGR little-endian) per palette entry + flags.
  const pal = new Uint32Array(16), trans = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    const c = (t.palette[i] || [0, 0, 0]).map(x => clamp(x, 0, 255) & 0xf8);
    pal[i] = 0xff000000 | (c[2] << 16) | (c[1] << 8) | c[0];
  }
  if (t.transparent) trans[0] = 1;
  return { w: t.w, h: t.h, pal, trans, idx: Uint8Array.from(t.indices) };
}
