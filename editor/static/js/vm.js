// PSXForge - PSXScript VM for play mode. A line-by-line port of the script VM
// in runtime/engine.c (script_call, builtin, prop_get/set, update_tree); keep
// them identical. Bytecode comes from exporter/psxscript.py via the server.
import { isin, icos } from "./compile.js";
const SAVE_GLOBALS = 256, SAVE_SLOTS = 3;   // game.js / engine.h

export const CB = { READY: 0, PROCESS: 1, ENTER: 2, EXIT: 3, INTERACT: 4, CHOICE: 5 };
export const CALLBACKS = ["_ready", "_process", "_on_enter", "_on_exit", "_on_interact", "_on_choice"];
const OPS = ["NOP", "PUSH8", "PUSH16", "PUSH32", "POP", "DUP", "LDL", "STL", "LDV", "STV",
  "LDG", "STG", "LDP", "STP", "LDEP", "STEP",
  "ADD", "SUB", "MUL", "DIV", "MOD", "EQ", "NE", "LT", "LE", "GT", "GE",
  "BAND", "BOR", "BXOR", "SHL", "SHR", "NEG", "NOT",
  "JMP", "JZ", "JNZ", "CALL", "RET", "CALLB", "SELF", "PLAYER",
  "PRINTS", "PRINTI", "PRINTNL", "LDVI", "STVI"];
const O = Object.fromEntries(OPS.map((n, i) => [n, i]));
const VM_STACK = 160, VM_FRAMES = 16, VM_BUDGET = 20000, FP = 8, COYOTE = 6;
const BUILTIN_NARGS = [1, 1, 1, 2, 2, 3, 1, 1, 2, 2, 1, 1, 1, 1, 2, 1, 0, 0, 1, 1, 2, 2, 1, 3, 1, 4, 0, 0, 0, 1, 2, 1, 1, 1, 2, 2, 0, 0, 1, 1, 3, 3, 4, 1, 1, 2, 1, 0, 5, 1, 0];
const iabs = Math.abs, imin = Math.min, imax = Math.max;
const idiv = (a, b) => Math.trunc(a / b);

// angles: engine units (4096/turn) <-> degrees, exactly like engine.c
export const angToDeg = a => { const d = ((a & 4095) * 360 + 2048) >> 12; return d >= 360 ? d - 360 : d; };
export const degToAng = d => idiv(Math.imul(d, 4096), 360);

export function isqrt(v) {
  if (v <= 0) return 0;
  let n = v >>> 0, r = 0, bit = 1 << 30;
  while (bit > n) bit >>>= 2;
  while (bit) {
    if (n >= r + bit) { n -= r + bit; r = (r >>> 1) + bit; } else r >>>= 1;
    bit >>>= 2;
  }
  return r;
}

function iatan2(y, x) {
  if (x === 0 && y === 0) return 0;
  const ax = iabs(x), ay = iabs(y);
  let a;
  if (ax >= ay) { const r = Math.trunc((ay << 12) / ax); a = (512 * r + ((178 * r) >> 12) * (4096 - r)) >> 12; }
  else { const r = Math.trunc((ax << 12) / ay); a = 1024 - ((512 * r + ((178 * r) >> 12) * (4096 - r)) >> 12); }
  if (x < 0) a = 2048 - a;
  if (y < 0) a = -a;
  return a & 4095;
}

const s16 = v => (v << 16) >> 16;

// ---- scene tree (engine.c update_tree)
export function updateTree(g) {
  const sc = g.scene, ents = g.ents;
  for (let depth = 1; depth <= sc.max_depth; depth++) {
    for (let i = 0; i < ents.length; i++) {
      const d = sc.ents[i];
      if (d.depth !== depth || d.parent < 0 || i === g.player || g.isOther(i)) continue;
      const pd = sc.ents[d.parent], e = ents[i];
      let qx, qy, qz, qry;
      if (d.parent === g.player) { qx = g.px >> FP; qy = g.py >> FP; qz = g.pz >> FP; qry = g.pface; }
      else { const pe = ents[d.parent]; qx = pe.x; qy = pe.y; qz = pe.z; qry = pe.ry; }
      const rot = (qry - pd.ry) & 4095;
      let s = isin(rot), c = icos(rot);
      const hx = d.x - pd.x, hz = d.z - pd.z;
      const nx = qx + ((hx * c + hz * s) >> 12);
      const ny = qy + (d.y - pd.y);
      const nz = qz + ((-hx * s + hz * c) >> 12);
      let ox = e.x - e.x0, oy = e.y - e.y0, oz = e.z - e.z0;
      const dry = s16(qry - e.pry);
      if (dry) {
        s = isin(dry & 4095); c = icos(dry & 4095);
        const rx = (ox * c + oz * s) >> 12;
        oz = (-ox * s + oz * c) >> 12; ox = rx;
        e.ry = s16(e.ry + dry); e.pry = qry;
      }
      e.x0 = nx; e.y0 = ny; e.z0 = nz;
      e.x = nx + ox; e.y = ny + oy; e.z = nz + oz;
    }
  }
}

// ---- object access
function getPos(g, i) {
  if (i === g.player) return [g.px >> FP, g.py >> FP, g.pz >> FP];
  const e = g.ents[i];
  return [e.x, e.y, e.z];
}
function setPos(g, i, x, y, z) {
  if (i === g.player) { g.px = x << FP; g.py = y << FP; g.pz = z << FP; }
  else if (g.isOther(i)) { g.p2.px = x << FP; g.p2.py = y << FP; g.p2.pz = z << FP; }
  const e = g.ents[i];
  e.x = x; e.y = y; e.z = z;
}

function propGet(g, i, p) {
  if (i < 0 || i >= g.ents.length) return 0;
  const e = g.ents[i];
  const [x, y, z] = getPos(g, i);
  switch (p) {
    case 0: return x;
    case 1: return -y | 0;
    case 2: return -z | 0;
    case 3: return angToDeg(e.rx);
    case 4: return angToDeg(-(i === g.player ? g.pface : g.isOther(i) ? g.p2.pface : e.ry));
    case 5: return angToDeg(-e.rz);
    case 6: return e.active ? 1 : 0;
    case 7: return e.hidden ? 0 : 1;
    case 8: return i === g.player ? -(g.pvy >> FP) | 0 : g.isOther(i) ? -(g.p2.pvy >> FP) | 0 : 0;
    case 9: return i === g.player ? (g.grounded ? 1 : 0) : g.isOther(i) ? (g.p2.grounded ? 1 : 0) : 0;
    case 10: return i === g.player || g.isOther(i) ? g.spawn[0] : e.x0;
    case 11: return -(i === g.player || g.isOther(i) ? g.spawn[1] : e.y0) | 0;
    case 12: return -(i === g.player || g.isOther(i) ? g.spawn[2] : e.z0) | 0;
  }
  return 0;
}

function propSet(g, i, p, v) {
  if (i < 0 || i >= g.ents.length) return;
  const e = g.ents[i];
  const [x, y, z] = getPos(g, i);
  switch (p) {
    case 0: setPos(g, i, v, y, z); break;
    case 1: setPos(g, i, x, -v | 0, z); break;
    case 2: setPos(g, i, x, y, -v | 0); break;
    case 3: e.rx = s16(degToAng(v)); break;
    case 4:
      if (i === g.player) g.pface = s16(-degToAng(v));
      else if (g.isOther(i)) g.p2.pface = s16(-degToAng(v));
      e.ry = s16(-degToAng(v)); break;
    case 5: e.rz = s16(-degToAng(v)); break;
    case 6: g.setActive(i, v !== 0); break;
    case 7: e.hidden = v === 0; break;
    case 8:
      if (i === g.player) {
        g.pvy = -(v << FP) | 0; g.jumpCut = false;
        if (v > 0) { g.grounded = false; g.airTime = COYOTE + 1; }
      } else if (g.isOther(i)) {
        g.p2.pvy = -(v << FP) | 0; g.p2.jumpCut = false;
        if (v > 0) { g.p2.grounded = false; g.p2.airTime = COYOTE + 1; }
      }
      break;
  }
}

function globGet(g, n) {
  switch (n) {
    case 0: return g.score;
    case 1: return g.coins;
    case 2: return g.lives;
    case 3: return g.keys;
    case 4: return g.collected;
    case 5: return idiv(g.timeLeft + 59, 60);
    case 6: return g.frame;
    case 7: return g.sceneIdx;
  }
  return 0;
}
function globSet(g, n, v) {
  switch (n) {
    case 0: g.score = v; break;
    case 1: g.coins = 0; g.addCoins(v); break;
    case 2: g.lives = v; break;
    case 3: g.keys = v; break;
    case 4: g.collected = v; break;
    case 5: g.timeLeft = Math.imul(v, 60); break;
  }
}

function objBox(g, i) { return i === g.player ? g.playerBox() : g.entBox(i); }
const overlap = (a, b) => a[0] < b[3] && a[3] > b[0] && a[1] < b[4] && a[4] > b[1] && a[2] < b[5] && a[5] > b[2];

function builtin(g, id, self, s, a) {
  const n = g.ents.length;
  switch (id) {
    case 0: return isin(degToAng(a[0]) & 4095);
    case 1: return icos(degToAng(a[0]) & 4095);
    case 2: return a[0] < 0 ? -a[0] | 0 : a[0];
    case 3: return imin(a[0], a[1]);
    case 4: return imax(a[0], a[1]);
    case 5: return a[0] < a[1] ? a[1] : a[0] > a[2] ? a[2] : a[0];
    case 6:
      g.rng = (Math.imul(g.rng, 1103515245) + 12345) >>> 0;
      return a[0] > 0 ? ((g.rng >>> 16) & 0x7fff) % a[0] : 0;
    case 7: return isqrt(a[0]);
    case 8: return angToDeg(iatan2(a[0], a[1]));
    case 9: case 21: {
      const target = id === 9 ? a[1] : a[0], from = id === 9 ? a[0] : self;
      if (target < 0 || target >= n || from < 0 || from >= n) return 0;
      const [x, y, z] = getPos(g, from), [tx, ty, tz] = getPos(g, target);
      const dx = tx - x, dy = ty - y, dz = tz - z;
      let sdx = dx, sdy = dy, sdz = dz, sh = 0;
      while (iabs(sdx) > 16000 || iabs(sdy) > 16000 || iabs(sdz) > 16000) { sdx >>= 1; sdy >>= 1; sdz >>= 1; sh++; }
      const len = isqrt(sdx * sdx + sdy * sdy + sdz * sdz) << sh;
      if (id === 9) return len;
      if (len <= a[1] || len === 0) { setPos(g, self, tx, ty, tz); return 1; }
      setPos(g, self, x + idiv(Math.imul(dx, a[1]), len), y + idiv(Math.imul(dy, a[1]), len), z + idiv(Math.imul(dz, a[1]), len));
      return 0;
    }
    case 10: return (g.padNow & a[0]) !== 0 ? 1 : 0;
    case 11: return (g.padNow & a[0]) && !(g.padPrev & a[0]) ? 1 : 0;
    case 12: g.playSound(a[0]); return 0;
    case 13: g.playMusic(a[0]); return 0;
    case 14:
      g.msgText = a[0] >= 0 && a[0] < s.strings.length ? s.strings[a[0]] : null;
      g.msgTimer = a[1] > 0 ? a[1] : 180;
      g.sfx(11);
      return 0;
    case 15: g.setActive(a[0], false); return 0;
    case 16: g.hurt(); return 0;
    case 17: g.clearStage(); return 0;
    case 18: g.pendingScene = a[0]; return 0;
    case 19: {
      if (a[0] < 0 || a[0] >= s.strings.length) return -1;
      const i = g.scene.names.indexOf(s.strings[a[0]]);
      return i;
    }
    case 20:
      if (a[0] < 0 || a[0] >= n || a[1] < 0 || a[1] >= n) return 0;
      return overlap(objBox(g, a[0]), objBox(g, a[1])) ? 1 : 0;
    case 22: {
      if (a[0] < 0 || a[0] >= n) return 0;
      const [x, , z] = getPos(g, self), [tx, , tz] = getPos(g, a[0]);
      if (tx === x && tz === z) return 0;
      g.ents[self].ry = iatan2(tx - x, tz - z);
      if (self === g.player) g.pface = g.ents[self].ry;
      return 0;
    }
    case 23: g.spawn = [a[0], -a[1] | 0, -a[2] | 0]; return 0;
    case 24: g.setActive(a[0], true); return 0;
    case 25:
      if (a[0] < 0 || a[0] >= s.strings.length) return -1;
      return g.spawnObj(s.strings[a[0]], a[1], -a[2], -a[3]);
    case 26: return g.writeSave(g.sceneIdx);
    case 27:
      if (!g.slotUsed(g.curSlot)) return 0;
      g.applySave();
      g.pendingScene = g.slotRec(g.curSlot)[1]; g.ret = null;
      return 1;
    case 28: return g.slotUsed(g.curSlot) ? 1 : 0;
    case 29: return a[0] >>> 0 < SAVE_GLOBALS ? g.globals[a[0]] : 0;
    case 30: if (a[0] >>> 0 < SAVE_GLOBALS) g.globals[a[0]] = a[1]; return 0;
    case 31: g.animPlay(a[0], true); return 0;
    case 32: g.animPlay(a[0], false); return 0;
    case 33: return a[0] >= 0 && a[0] < g.ents.length && g.ents[a[0]].aon ? 1 : 0;
    case 34:
    case 35: {
      const s0 = a[0] >= 0 && a[0] < s.strings.length ? s.strings[a[0]] : null;
      const s1 = a[1] >= 0 && a[1] < s.strings.length ? s.strings[a[1]] : null;
      if (id === 34) g.talkSay(s0, s1); else g.talkAsk(self, s0, s1);
      return 0;
    }
    case 36: return g.talkQ.length > 0 ? 1 : 0;
    case 37: return g.p2Ent;
    case 38: return (g.padNow2 & a[0]) !== 0 ? 1 : 0;
    case 39: return (g.padNow2 & a[0]) && !(g.padPrev2 & a[0]) ? 1 : 0;
    case 40: if (a[2] >= 0 && a[2] < s.strings.length) g.text(a[0], a[1], s.strings[a[2]]); return 0;
    case 41: g.text(a[0], a[1], String(a[2])); return 0;
    case 43: if (a[0] >= 0 && a[0] < SAVE_SLOTS) g.curSlot = a[0]; return g.curSlot;
    case 44: return g.slotUsed(a[0]) ? 1 : 0;
    case 45: return g.slotUsed(a[0]) && (a[1] >>> 0) < SAVE_GLOBALS ? g.slotRec(a[0])[6 + a[1]] : 0;
    case 46: g.frozenBy = a[0] ? self : -1; return 0;
    case 47: return g.frozenBy >= 0 ? 1 : 0;
    case 42: if (g.hud.wins.length < 32 && a[2] > 0 && a[3] > 0) g.hud.wins.push([a[0], a[1], a[2], a[3], -1]); return 0;
    case 48: if (g.hud.wins.length < 32 && a[2] > 0 && a[3] > 0) g.hud.wins.push([a[0], a[1], a[2], a[3], a[4] & 0xffffff]); return 0;
    case 49:   // call_scene(n): go, remembering where the player is
      g.ret = { scene: g.sceneIdx, x: g.px >> FP, y: g.py >> FP, z: g.pz >> FP, face: g.pface };
      g.pendingScene = a[0];
      return 1;
    case 50:   // return_scene(): back to that spot
      if (!g.ret) return 0;
      g.pendingScene = g.ret.scene; g.retPlace = g.ret; g.ret = null;
      return 1;
  }
  return 0;
}

const lineOf = (s, pc) => (s.lines || []).reduce((l, [off, ln]) => off <= pc ? ln : l, 0);

// ------------------------------------------------------------- debugger --
// With g.dbg set (play mode with breakpoints or a pending step), every
// statement the VM reaches is recorded with the values it sees. Recording
// reads state only, so the game runs exactly as it would without it.
export const GLOBAL_NAMES = ["score", "coins", "lives", "keys", "gems", "time_left", "frame", "scene"];
export const DBG_MAX_EVENTS = 20000;
function dbgEvent(g, dbg, ent, s, line, fn, st, bp, vars, vbase, frames, error) {
  if (dbg.events.length >= DBG_MAX_EVENTS) { dbg.truncated = true; return; }
  const f = s.funcs[fn], names = f.locals || [];
  const locals = [];
  for (let k = 0; k < f.nlocals; k++) if (names[k]) locals.push([names[k], st[bp + k]]);
  dbg.events.push({
    call: dbg.cur.call, ent, obj: g.scene.names[ent], script: s.name, line, fn: f.name, depth: frames.length, error,
    stack: frames.map(([cfn, cpc]) => ({ fn: s.funcs[cfn].name, line: lineOf(s, cpc - 1) })),
    locals, vars: (s.vars || []).map((v, k) => [v.name, vars[vbase + k]]),
    globals: GLOBAL_NAMES.map((n, k) => [n, globGet(g, k)]),
  });
}

function fail(g, ent, s, why, pc) {
  const line = lineOf(s, pc);
  if (g.dbg && g.dbg.cur) { const c = g.dbg.cur; dbgEvent(g, g.dbg, ent, s, line, c.fn, c.st, c.bp, g.vars, g.scene.ents[ent].vars, c.frames(), why); }
  g.log(`script error: ${why} in '${s.name}' line ${line} (object "${g.scene.names[ent]}")`, "error");
  g.ents[ent].noscript = true;
}

// engine.c script_call()
export function scriptCall(g, ent, cb, arg) {
  if (!g.dbg) return runCall(g, ent, cb, arg);
  const outer = g.dbg.cur;   // a built-in can run another object's callback
  try { return runCall(g, ent, cb, arg); } finally { g.dbg.cur = outer; }
}
function runCall(g, ent, cb, arg) {
  if (g.scriptsOff) return 0;   // the title screen's backdrop runs no scripts
  const d = g.scene.ents[ent];
  if (d.script < 0 || d.script >= g.scripts.length || g.ents[ent].noscript) return 0;
  const s = g.scripts[d.script];
  if (!s || !s.ok) return 0;
  const fn = s.cb[cb];
  if (fn < 0) return 0;
  const st = new Int32Array(VM_STACK), frPc = [], frBp = [];
  const vars = g.vars, vbase = d.vars, code = s.code;
  let sp = 0, nf = 0, budget = VM_BUDGET;
  let f = s.funcs[fn];
  if (f.nargs) st[sp++] = arg;
  let bp = sp - f.nargs;
  for (let k = f.nargs; k < f.nlocals; k++) st[sp++] = 0;
  let pc = f.addr, a, b;
  const dbg = g.dbg, lineAt = s.lineAt;
  let curFn = fn;
  const frFn = [];
  if (dbg) { dbg.cur = { call: ++dbg.call, fn, st, bp, frames: () => frFn.slice(0, nf).map((cf, k) => [cf, frPc[k]]) }; }
  for (;;) {
    if (dbg && lineAt.has(pc)) {
      dbg.cur.fn = curFn; dbg.cur.bp = bp;
      dbgEvent(g, dbg, ent, s, lineAt.get(pc), curFn, st, bp, vars, vbase, dbg.cur.frames(), null);
    }
    if (--budget < 0) { fail(g, ent, s, "too many steps (endless loop?)", pc); { g.vmOps += VM_BUDGET - budget; return 0; } }
    if (sp > VM_STACK - 8) { fail(g, ent, s, "stack overflow", pc); { g.vmOps += VM_BUDGET - budget; return 0; } }
    const op = code[pc++];
    switch (op) {
      case O.NOP: break;
      case O.PUSH8: st[sp++] = (code[pc] << 24) >> 24; pc++; break;
      case O.PUSH16: st[sp++] = ((code[pc] | (code[pc + 1] << 8)) << 16) >> 16; pc += 2; break;
      case O.PUSH32: st[sp++] = code[pc] | (code[pc + 1] << 8) | (code[pc + 2] << 16) | (code[pc + 3] << 24); pc += 4; break;
      case O.POP: sp--; break;
      case O.DUP: a = st[sp - 1]; st[sp++] = a; break;
      case O.LDL: st[sp++] = st[bp + code[pc]]; pc++; break;
      case O.STL: st[bp + code[pc]] = st[--sp]; pc++; break;
      case O.LDV: st[sp++] = vars[vbase + code[pc]]; pc++; break;
      case O.STV: vars[vbase + code[pc]] = st[--sp]; pc++; break;
      case O.LDVI: case O.STVI: {    // items[i]: base, size; index on the stack
        if (op === O.STVI) b = st[--sp];
        a = st[--sp];
        if ((a >>> 0) >= code[pc + 1]) { fail(g, ent, s, "array index out of range", pc - 1); { g.vmOps += VM_BUDGET - budget; return 0; } }
        if (op === O.LDVI) st[sp++] = vars[vbase + code[pc] + a]; else vars[vbase + code[pc] + a] = b;
        pc += 2; break;
      }
      case O.LDG: st[sp++] = globGet(g, code[pc]); pc++; break;
      case O.STG: globSet(g, code[pc], st[--sp]); pc++; break;
      case O.LDP: st[sp++] = propGet(g, ent, code[pc]); pc++; break;
      case O.STP: propSet(g, ent, code[pc], st[--sp]); pc++; break;
      case O.LDEP: a = st[--sp]; st[sp++] = propGet(g, a, code[pc]); pc++; break;
      case O.STEP: b = st[--sp]; a = st[--sp]; propSet(g, a, code[pc], b); pc++; break;
      case O.ADD: b = st[--sp]; a = st[--sp]; st[sp++] = a + b; break;
      case O.SUB: b = st[--sp]; a = st[--sp]; st[sp++] = a - b; break;
      case O.MUL: b = st[--sp]; a = st[--sp]; st[sp++] = Math.imul(a, b); break;
      case O.DIV: b = st[--sp]; a = st[--sp]; st[sp++] = b === 0 ? 0 : (b === -1 ? -a : idiv(a, b)); break;
      case O.MOD: b = st[--sp]; a = st[--sp]; st[sp++] = b === 0 || b === -1 ? 0 : a % b; break;
      case O.EQ: b = st[--sp]; a = st[--sp]; st[sp++] = a === b ? 1 : 0; break;
      case O.NE: b = st[--sp]; a = st[--sp]; st[sp++] = a !== b ? 1 : 0; break;
      case O.LT: b = st[--sp]; a = st[--sp]; st[sp++] = a < b ? 1 : 0; break;
      case O.LE: b = st[--sp]; a = st[--sp]; st[sp++] = a <= b ? 1 : 0; break;
      case O.GT: b = st[--sp]; a = st[--sp]; st[sp++] = a > b ? 1 : 0; break;
      case O.GE: b = st[--sp]; a = st[--sp]; st[sp++] = a >= b ? 1 : 0; break;
      case O.BAND: b = st[--sp]; a = st[--sp]; st[sp++] = a & b; break;
      case O.BOR: b = st[--sp]; a = st[--sp]; st[sp++] = a | b; break;
      case O.BXOR: b = st[--sp]; a = st[--sp]; st[sp++] = a ^ b; break;
      case O.SHL: b = st[--sp]; a = st[--sp]; st[sp++] = a << (b & 31); break;
      case O.SHR: b = st[--sp]; a = st[--sp]; st[sp++] = a >> (b & 31); break;
      case O.NEG: a = st[--sp]; st[sp++] = -a; break;
      case O.NOT: a = st[--sp]; st[sp++] = a ? 0 : 1; break;
      case O.JMP: pc = code[pc] | (code[pc + 1] << 8); break;
      case O.JZ: a = st[--sp]; pc = a ? pc + 2 : (code[pc] | (code[pc + 1] << 8)); break;
      case O.JNZ: a = st[--sp]; pc = a ? (code[pc] | (code[pc + 1] << 8)) : pc + 2; break;
      case O.CALL:
        a = code[pc++]; f = s.funcs[a];
        if (nf >= VM_FRAMES || sp + f.nlocals > VM_STACK - 8) { fail(g, ent, s, "calls nested too deep", pc); { g.vmOps += VM_BUDGET - budget; return 0; } }
        frPc[nf] = pc; frBp[nf] = bp; frFn[nf] = curFn; curFn = a; nf++;
        if (dbg) { dbg.cur.fn = curFn; dbg.cur.bp = sp - f.nargs; }
        bp = sp - f.nargs;
        for (let k = f.nargs; k < f.nlocals; k++) st[sp++] = 0;
        pc = f.addr;
        break;
      case O.RET:
        a = st[--sp];
        sp = bp;
        if (nf === 0) { g.vmOps += VM_BUDGET - budget; return a; }
        nf--; pc = frPc[nf]; bp = frBp[nf]; curFn = frFn[nf];
        if (dbg) { dbg.cur.fn = curFn; dbg.cur.bp = bp; }
        st[sp++] = a;
        break;
      case O.CALLB: {
        const id = code[pc++];
        const cnt = id < BUILTIN_NARGS.length ? BUILTIN_NARGS[id] : 0;
        sp -= cnt;
        a = builtin(g, id, ent, s, Array.from(st.subarray(sp, sp + cnt)));
        if (g.ents[ent].noscript) { g.vmOps += VM_BUDGET - budget; return 0; }
        st[sp++] = a;
        break;
      }
      case O.SELF: st[sp++] = ent; break;
      case O.PLAYER: st[sp++] = g.player; break;
      case O.PRINTS: a = code[pc] | (code[pc + 1] << 8); pc += 2; if (a < s.strings.length) g.printBuf += s.strings[a]; break;
      case O.PRINTI: g.printBuf += String(st[--sp]); break;
      case O.PRINTNL: g.log(g.printBuf, "print"); g.printBuf = ""; break;
      default: fail(g, ent, s, "bad instruction", pc - 1); { g.vmOps += VM_BUDGET - budget; return 0; }
    }
  }
}

// Turn a compiler result into the VM's form (callback table as an array)
export function prepareScript(r, name) {
  if (!r || !r.ok) return { ok: false, name };
  return { ok: true, name, code: Uint8Array.from(r.code), funcs: r.funcs, strings: r.strings, lines: r.lines,
    vars: r.vars, cb: CALLBACKS.map(n => r.callbacks[n] ?? -1),
    lineAt: new Map((r.lines || []).map(([off, ln]) => [off, ln])) };
}
