// PSXForge - play-mode simulation. A direct port of runtime/engine.c game
// logic (same fixed-point maths, same frame timing) so that testing in the
// editor behaves like the real PlayStation build. Keep the two in sync.
import { B, A, SFX, FLAG_SOLID, FLAG_HIDDEN, FLAG_STOMP, FLAG_DISABLED, FLAG_SHADOW, FLAG_ANIM_STOP, FLAG_PUSH, FLAG_SLOPE, compileAnims, animSample, isin, icos, ONE } from "./compile.js";
import { scriptCall, updateTree, CB } from "./vm.js";

// PS1 pad bits (psxpad.h), used by scripts' btn()/pressed()
const SLOPE_STEP = 24, SLOPE_SNAP = 24;
const PAD_BITS = { select: 1 << 0, start: 1 << 3, up: 1 << 4, right: 1 << 5, down: 1 << 6, left: 1 << 7,
  l2: 1 << 8, r2: 1 << 9, l1: 1 << 10, r1: 1 << 11, triangle: 1 << 12, circle: 1 << 13, cross: 1 << 14, square: 1 << 15 };

// Measured with tools/hostsim under qemu-mipsel (see README): MIPS instructions per
// script op, and the share of a 60 Hz frame (33.8688 MHz / 60 cycles) they take.
export const VM_CYCLES_PER_OP = 90;   // ~60 instructions (all-in, incl. builtins) x ~1.5 cycles each
export const scriptLoadPct = ops => Math.round(ops * VM_CYCLES_PER_OP * 100 / (33868800 / 60));

const FP = 8, COYOTE = 6, JUMP_BUFFER = 6, SCREEN_W = 320;
// Memory card (engine.c card_*): the save file is SAVE_SLOTS records of SAVE_INTS numbers
// (magic, scene, lives, coins, score, seq, globals...), kept as one flat list.
export const SAVE_GLOBALS = 256, SAVE_SLOTS = 3, SAVE_INTS = 6 + SAVE_GLOBALS;
export const SAVE_MAGIC = 0x32534650;
const SAVE_CALL = /\b(save_game|load_game|has_save|save_slot|slot_used|peek_save)\s*\(/;
export function usesCard(project) {
  if (project.saves === "continue" || project.saves === "auto") return true;
  return (project.scripts || []).some(sc => SAVE_CALL.test(sc.source || ""));
}

export const ST = { TITLE: 0, PLAY: 1, DEAD: 2, CLEAR: 3, WIN: 4, GAMEOVER: 5, PAUSE: 6, TALK: 7 };
const TALK_MAX = 16;
const P2_LEASH = 1200;   // engine.c: player 2 warps to player 1 when further away
// engine.c PlayerSlot: the player globals player_swap() trades with the saved slot
const SLOT = ["px", "py", "pz", "pvx", "pvy", "pvz", "grounded", "groundEnt", "airTime", "jumpBuf", "jumpCut", "pface", "player", "padNow", "padPrev"];
const iabs = Math.abs, imin = Math.min, imax = Math.max;
const idiv = (a, b) => Math.trunc(a / b);
const PAUSE_ITEMS = ["RESUME", "RESTART STAGE", "QUIT TO TITLE"];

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

export class Game {
  // opts: { audio: {play(i), music(i)}, sfx: [sound index per SFX event], titleMusic,
  //         scripts: [prepared scripts (vm.js prepareScript)], log(text, kind),
  //         storage: {load() -> array|null, save(array) -> bool} (the memory card) }
  constructor(project, scenes, startScene = 0, skipTitle = true, opts = {}) {
    this.project = project;
    this.rpg = project.style === "rpg";   // RPG controls: no jumping, no lives or game over
    this.frozenBy = -1;
    this.ret = null; this.retPlace = null;   // call_scene() / return_scene()
    this.scenes = scenes;           // compiled scenes
    this.audio = opts.audio || null;
    this.sfxMap = opts.sfx || [];
    this.titleMusic = opts.titleMusic ?? -1;
    this.scripts = opts.scripts || [];
    this.anims = compileAnims(project);
    this.log = opts.log || (() => {});
    this.dbg = opts.dbg || null;   // script debugger recorder (vm.js), set per frame by the editor
    this.printBuf = "";
    this.vmOps = 0; this.vmOpsLast = 0;
    this.vars = new Int32Array(4096);
    this.rng = 12345;
    this.padNow = 0; this.padPrev = 0;
    this.padNow2 = 0; this.padPrev2 = 0;   // controller 2
    this.p2 = {}; this.p2Ent = -1; this.p2Turn = false;
    this.lives = project.lives || 3;
    this.coins = 0; this.score = 0;
    this.storage = opts.storage || null;
    this.cardOn = usesCard(project);
    this.globals = new Int32Array(SAVE_GLOBALS);
    this.card = new Int32Array(SAVE_SLOTS * SAVE_INTS);   // engine.c card_buf (the slots)
    this.saveOk = false; this.curSlot = 0;
    this.titleSel = 0;
    this.frame = 0; this.timer = 0;
    this.prev = {};
    this.camYaw = 0;
    this.camEye = [0, 0, 0];
    this.camAt = [0, 0, 0];
    this.pendingScene = -1;
    this.pauseSel = 0;
    this.hud = { texts: [], wins: [], box: null, fade: 0 };
    this.readSave();
    if (skipTitle) {
      this.load(startScene);
      this.snapCamera();
      this.state = ST.PLAY;
    } else this.goTitle();
  }

  // ---- audio
  playSound(i) { if (this.audio && i >= 0) this.audio.play(i); }
  sfx(ev) { this.playSound(this.sfxMap[ev] ?? -1); }
  playMusic(i) { if (this.audio) this.audio.music(i); }

  // ---- scene control
  load(idx) {
    if (idx < 0 || idx >= this.scenes.length) idx = 0;
    this.sceneIdx = idx;
    const sc = this.scene = this.scenes[idx];
    this.player = -1; this.p2Ent = -1; this.collected = 0; this.toCollect = 0; this.keys = 0;
    this.msgText = null; this.msgTimer = 0;
    this.talkQ = []; this.frozenBy = -1;
    this.ents = sc.ents.map((d, i) => {
      if (d.behavior === B.PLAYER && this.player < 0) this.player = i;
      if (d.behavior === B.PLAYER2 && this.p2Ent < 0) this.p2Ent = i;
      if (d.behavior === B.COLLECT) this.toCollect++;
      return this.entState(i);
    });
    if (this.player < 0) this.p2Ent = -1;
    if (this.p2Ent >= 0) {
      const d = sc.ents[this.p2Ent];
      this.p2Place(d.x, d.y, d.z);
      Object.assign(this.p2, { pface: d.ry, player: this.p2Ent, padNow: 0, padPrev: 0 });
    }
    if (this.player >= 0) {
      const d = sc.ents[this.player];
      this.spawn = [d.x, d.y, d.z];
      this.px = d.x << FP; this.py = d.y << FP; this.pz = d.z << FP;
      this.pvx = this.pvy = this.pvz = 0;
      this.pface = d.ry;
      this.camYaw = sc.cam_mode >= 2 ? sc.cam_yaw : d.ry;
      const rp = this.retPlace;
      if (rp) {   // back from call_scene(): where the player left
        this.spawn = [rp.x, rp.y, rp.z];
        this.px = rp.x << FP; this.py = rp.y << FP; this.pz = rp.z << FP;
        const e = this.ents[this.player]; e.x = rp.x; e.y = rp.y; e.z = rp.z;
        this.pface = rp.face;
        if (sc.cam_mode < 2) this.camYaw = rp.face;
        if (this.p2Ent >= 0) this.p2Place(rp.x + 48, rp.y, rp.z);
      }
    }
    this.retPlace = null;
    this.grounded = false; this.groundEnt = -1; this.airTime = 0; this.jumpBuf = 0; this.jumpCut = false;
    this.timeLeft = sc.time_limit * 60;
    this.fade = 255;
    this.playMusic(sc.music);
    this.vars.fill(0);
    if (sc.var_init) this.vars.set(sc.var_init.slice(0, 4096));
    this.rng = 12345 + idx;
    for (let i = 0; i < this.ents.length; i++) scriptCall(this, i, CB.READY, 0);
  }

  // engine.c ent_reset()
  entState(i) {
    const sc = this.scene, d = sc.ents[i];
    return { x: d.x, y: d.y, z: d.z, dx: 0, dy: 0, dz: 0, rx: d.rx, ry: d.ry, rz: d.rz, t: 0, vy: 0,
      active: !(d.flags & FLAG_DISABLED), mode: 0, inside: 0,
      hidden: !!(d.flags & FLAG_HIDDEN), sinside: 0, noscript: false,
      x0: d.x, y0: d.y, z0: d.z, ox: d.x, oy: d.y, oz: d.z, pry: d.parent >= 0 ? sc.ents[d.parent].ry : 0,
      ax: 0, ay: 0, az: 0, arx: 0, ary: 0, arz: 0, scale: d.scale, at: 0,
      acur: d.behavior === B.PART ? d.p[0] : d.anim,
      aon: !!((d.behavior === B.PART ? d.p[0] : d.anim) && !(d.flags & FLAG_ANIM_STOP)) };
  }

  // ---- animation clips (engine.c anim_*)
  entAnim(i) { const a = this.ents[i].acur; return a && a <= this.anims.length ? this.anims[a - 1] : null; }

  animApply(i) {
    const a = this.entAnim(i), d = this.scene.ents[i], e = this.ents[i], L = a.length || 1;
    const o = animSample(a, e.at);
    e.ax = o.x; e.ay = o.y; e.az = o.z; e.arx = o.rx; e.ary = o.ry; e.arz = o.rz;
    e.scale = (d.scale * o.scale) >> 12;
    e.x += e.ax; e.y += e.ay; e.z += e.az;
    e.rx = (e.rx + e.arx) & 4095; e.ry = (e.ry + e.ary) & 4095; e.rz = (e.rz + e.arz) & 4095;
    if (!e.aon) return;
    e.at++;
    if (a.mode === 1) { if (e.at > L) { e.at = L; e.aon = false; } }
    else if (e.at >= (a.mode === 2 ? 2 * L : L)) e.at = 0;
  }

  animPlay(i, on) {
    if (i < 0 || i >= this.ents.length || !this.entAnim(i)) return;
    if (on) this.ents[i].at = 0;
    this.ents[i].aon = on;
  }
  // engine.c spawn_obj()
  spawnObj(name, x, y, z) {
    const sc = this.scene;
    for (let i = 0; i < this.ents.length; i++) {
      if (this.ents[i].active || i === this.player || sc.names[i] !== name) continue;
      const d = sc.ents[i], e = this.entState(i);
      e.active = true;
      e.x = e.x0 = e.ox = x; e.y = e.y0 = e.oy = y; e.z = e.z0 = e.oz = z;
      this.ents[i] = e;
      const s = d.script >= 0 ? this.scripts[d.script] : null;
      if (s && s.ok) {
        const nv = s.vars.length;
        if (d.vars + nv <= 4096) for (let k = 0; k < nv; k++) this.vars[d.vars + k] = sc.var_init[d.vars + k];
      }
      if ((this.spawnDepth || 0) < 4) { this.spawnDepth = (this.spawnDepth || 0) + 1; scriptCall(this, i, CB.READY, 0); this.spawnDepth--; }
      return i;
    }
    return -1;
  }

  respawn() {
    this.px = this.spawn[0] << FP; this.py = this.spawn[1] << FP; this.pz = this.spawn[2] << FP;
    this.pvx = this.pvy = this.pvz = 0;
    this.airTime = 0; this.jumpBuf = 0;
    if (this.p2Ent >= 0) { this.p2Place(this.spawn[0] + 48, this.spawn[1], this.spawn[2]); this.ents[this.p2Ent].active = true; }
    this.ents.forEach((e, i) => { if (this.scene.ents[i].flags & FLAG_PUSH) { e.x = e.x0; e.y = e.y0; e.z = e.z0; e.vy = 0; } });
    if (this.scene.time_limit) this.timeLeft = this.scene.time_limit * 60;
    this.fade = 255;
  }

  // ---- player 2 (engine.c player_swap / p2_place / update_player2)
  isOther(i) { return this.p2Ent >= 0 && i === this.p2.player; }
  swapPlayer() {
    const t = {};
    for (const k of SLOT) { t[k] = this[k]; this[k] = this.p2[k]; }
    this.p2 = t;
  }
  p2Place(x, y, z) {
    Object.assign(this.p2, { px: x << FP, py: y << FP, pz: z << FP, pvx: 0, pvy: 0, pvz: 0,
      grounded: false, groundEnt: -1, airTime: 0, jumpBuf: 0, jumpCut: false });
  }
  updatePlayer2() {
    if (this.p2Ent < 0 || this.state !== ST.PLAY || !this.ents[this.p2Ent].active) return;
    this.p2.padNow = this.padNow2; this.p2.padPrev = this.padPrev2;
    const b = this.padNow2, pb = this.padPrev2, inp = {};
    for (const k in PAD_BITS) inp[k] = !!(b & PAD_BITS[k]);
    [inp.stickX, inp.stickY] = this.stick2 || [0, 0];
    this.swapPlayer(); this.p2Turn = true;
    this.updatePlayer(inp, k => !!(b & PAD_BITS[k]) && !(pb & PAD_BITS[k]));
    this.p2Turn = false; this.swapPlayer();
    const dx = (this.p2.px - this.px) >> FP, dy = (this.p2.py - this.py) >> FP, dz = (this.p2.pz - this.pz) >> FP;
    if (iabs(dx) > P2_LEASH || iabs(dy) > P2_LEASH || iabs(dz) > P2_LEASH) {
      this.p2Place(this.px >> FP, this.py >> FP, this.pz >> FP);
      const e = this.ents[this.p2Ent]; e.x = this.px >> FP; e.y = this.py >> FP; e.z = this.pz >> FP;
    }
  }

  hurt() {
    if (this.state !== ST.PLAY) return;
    this.sfx(SFX.HURT);
    if (!this.rpg) this.lives--;
    this.state = this.lives > 0 || this.rpg ? ST.DEAD : ST.GAMEOVER;
    this.timer = 0;
  }

  clearStage() {
    if (this.state !== ST.PLAY) return;
    this.sfx(SFX.CLEAR);
    this.state = ST.CLEAR;
    this.timer = 0;
  }

  addCoins(n) {
    const before = idiv(this.coins, 100);
    this.coins += n;
    if (idiv(this.coins, 100) > before) { this.lives++; this.sfx(SFX["1UP"]); }
  }

  // ---- collision
  entBox(i) {
    const d = this.scene.ents[i], e = this.ents[i];
    return [e.x + d.bx - d.hx, e.y + d.by - d.hy, e.z + d.bz - d.hz, e.x + d.bx + d.hx, e.y + d.by + d.hy, e.z + d.bz + d.hz];
  }
  playerBox() {
    const d = this.scene.ents[this.player];
    const x = this.px >> FP, y = this.py >> FP, z = this.pz >> FP;
    return [x + d.bx - d.hx, y + d.by - d.hy, z + d.bz - d.hz, x + d.bx + d.hx, y + d.by + d.hy, z + d.bz + d.hz];
  }
  static overlap(a, b) { return a[0] < b[3] && a[3] > b[0] && a[1] < b[4] && a[4] > b[1] && a[2] < b[5] && a[5] > b[2]; }
  isSolid(i) {
    const d = this.scene.ents[i];
    if (!this.ents[i].active || i === this.player) return false;
    switch (d.behavior) {
      case B.MOVER: case B.DOOR: case B.SPRING: case B.FALLING: return true;
      default: return !!(d.flags & FLAG_SOLID);
    }
  }

  // engine.c slope_top(): the ramp's surface height under footprint f (its uphill edge)
  slopeTop(i, b, f) {
    let span, t;
    switch (this.scene.ents[i].p[2]) {
      case 1: span = b[3] - b[0]; t = f[3] - b[0]; break;
      case 2: span = b[3] - b[0]; t = b[3] - f[0]; break;
      case 3: span = b[5] - b[2]; t = f[5] - b[2]; break;
      case 4: span = b[5] - b[2]; t = b[5] - f[2]; break;
      default: return b[1];
    }
    if (span <= 0) return b[1];
    t = Math.max(0, Math.min(span, t));
    const frac = Math.floor((t << 12) / span);
    return b[4] - (((b[4] - b[1]) * frac) >> 12);
  }
  solidBox(i, f) {
    const b = this.entBox(i);
    if (this.scene.ents[i].flags & FLAG_SLOPE) b[1] = this.slopeTop(i, b, f);
    return b;
  }
  boxMove(i, axis, m) {
    const e = this.ents[i], k = axis === 0 ? "x" : "z", start = e[k];
    e[k] += m;
    for (let j = 0; j < this.ents.length; j++) {
      if (j === i || !this.isSolid(j)) continue;
      const b = this.entBox(i), o = this.entBox(j);
      if (!Game.overlap(b, o)) continue;
      if (m > 0) e[k] -= b[axis + 3] - o[axis]; else e[k] += o[axis + 3] - b[axis];
    }
    const moved = e[k] - start;
    if (axis === 0) e.dx += moved; else e.dz += moved;
    return moved;
  }
  boxFall(i) {
    const e = this.ents[i];
    let b = this.entBox(i);
    const oldBottom = b[4];
    if (e.vy < 16) e.vy++;
    e.y += e.vy;
    b = this.entBox(i);
    let best = -1, top = 0;
    for (let j = 0; j < this.ents.length; j++) {
      if (j === i || !this.isSolid(j)) continue;
      const o = this.solidBox(j, b);
      if (b[3] <= o[0] || b[0] >= o[3] || b[5] <= o[2] || b[2] >= o[5]) continue;
      if (o[1] < oldBottom - 16) continue;
      if (best < 0 || o[1] < top) { top = o[1]; best = j; }
    }
    if (best >= 0 && b[4] >= top) {
      e.y -= b[4] - top; e.vy = 0;
      e.x += this.ents[best].dx; e.z += this.ents[best].dz;
    }
    if (e.y > this.scene.kill_y + 400) { e.x = e.x0; e.y = e.y0; e.z = e.z0; e.vy = 0; }
  }

  moveAxis(axis, delta) {
    const d = this.scene.ents[this.player];
    const key = ["px", "py", "pz"][axis];
    this[key] += delta;
    for (let i = 0; i < this.ents.length; i++) {
      if (!this.isSolid(i)) continue;
      const fl = this.scene.ents[i].flags;
      const pb = this.playerBox();
      let eb = this.solidBox(i, pb);
      if (!Game.overlap(pb, eb)) continue;
      if (axis !== 1 && (fl & FLAG_SLOPE) && pb[4] - eb[1] <= SLOPE_STEP) {
        this.py = (eb[1] - d.by - d.hy) << FP;
        continue;
      }
      if (axis !== 1 && (fl & FLAG_PUSH) && this.airTime === 0 && delta) {
        const pen = delta > 0 ? pb[axis + 3] - eb[axis] : eb[axis + 3] - pb[axis];
        const m = (pen + 1) >> 1;
        this.boxMove(i, axis, delta > 0 ? m : -m);
        eb = this.entBox(i);
        if (!Game.overlap(pb, eb)) continue;
      }
      const off = [d.bx, d.by, d.bz][axis], h = [d.hx, d.hy, d.hz][axis];
      const lo = eb[axis], hi = eb[axis + 3];
      if (delta > 0) {
        this[key] = (lo - off - h) << FP;
        if (axis === 1) { this.grounded = true; this.groundEnt = i; this.pvy = 0; }
      } else if (delta < 0) {
        this[key] = (hi - off + h) << FP;
        if (axis === 1) this.pvy = 0;
      }
    }
  }

  groundProbe() {
    const pb = this.playerBox();
    pb[1] += 1; pb[4] += 1;
    for (let i = 0; i < this.ents.length; i++) {
      if (this.isSolid(i) && Game.overlap(pb, this.solidBox(i, pb))) { this.grounded = true; this.groundEnt = i; return; }
    }
  }

  slopeSnap() {
    const pb = this.playerBox();
    let best = SLOPE_SNAP + 1, bi = -1;
    for (let i = 0; i < this.ents.length; i++) {
      if (!(this.scene.ents[i].flags & FLAG_SLOPE) || !this.isSolid(i)) continue;
      const eb = this.solidBox(i, pb);
      if (pb[3] <= eb[0] || pb[0] >= eb[3] || pb[5] <= eb[2] || pb[2] >= eb[5]) continue;
      const gap = eb[1] - pb[4];
      if (gap >= 0 && gap < best) { best = gap; bi = i; }
    }
    if (bi < 0) return;
    this.py += best << FP;
    this.grounded = true; this.groundEnt = bi; this.pvy = 0;
  }

  // Highest solid surface below a point (used for blob shadows)
  surfaceBelow(x, y, z, r, skip) {
    let top = null;
    for (let i = 0; i < this.ents.length; i++) {
      if (i === skip || !this.isSolid(i)) continue;
      const eb = this.solidBox(i, [x - r, y, z - r, x + r, y, z + r]);
      if (x + r <= eb[0] || x - r >= eb[3] || z + r <= eb[2] || z - r >= eb[5]) continue;
      if (eb[1] < y - 2) continue;
      if (top === null || eb[1] < top) top = eb[1];
    }
    return top;
  }

  // ---- events
  setActive(t, on) {
    if (t < 0 || t >= this.ents.length) return;
    this.ents[t].active = on;
    if (!on && this.groundEnt === t) { this.grounded = false; this.groundEnt = -1; }
  }

  runActions(first, count) {
    const sc = this.scene;
    for (let k = 0; k < count; k++) {
      const i = first + k;
      if (i < 0 || i >= sc.actions.length) return;
      const a = sc.actions[i];
      switch (a.type) {
        case A.MESSAGE: this.msgText = a.a >= 0 && a.a < sc.strings.length ? sc.strings[a.a] : null; this.msgTimer = a.b || 180; this.sfx(SFX.MESSAGE); break;
        case A.ENABLE: this.setActive(a.target, true); break;
        case A.DISABLE: this.setActive(a.target, false); break;
        case A.TOGGLE: if (a.target >= 0 && a.target < this.ents.length) this.setActive(a.target, !this.ents[a.target].active); break;
        case A.TELEPORT: this.px = a.a << FP; this.py = a.b << FP; this.pz = a.c << FP; this.pvx = this.pvy = this.pvz = 0; break;
        case A.SCENE: this.pendingScene = a.a; break;
        case A.SOUND: this.playSound(a.a); break;
        case A.CHECKPOINT: this.spawn = [a.a, a.b, a.c]; this.sfx(SFX.CHECKPOINT); break;
        case A.SCORE: this.score += a.a; break;
        case A.LIFE: this.lives += a.a; if (a.a > 0) this.sfx(SFX["1UP"]); break;
        case A.HURT: this.hurt(); break;
        case A.CLEAR: this.clearStage(); break;
        case A.MUSIC: this.playMusic(a.a); break;
        case A.ANIMATE: this.animPlay(a.target, true); break;
        case A.DIALOGUE:
          if (a.b >= 0 && a.b < sc.strings.length) this.talkSay(a.a >= 0 && a.a < sc.strings.length ? sc.strings[a.a] : null, sc.strings[a.b]);
          break;
      }
    }
  }

  // ---- dialogue (engine.c talk_say / talk_ask / draw_talk)
  talkSay(who, txt) {
    if (txt == null) return;
    for (const page of txt.split("\f")) if (page.length && this.talkQ.length < TALK_MAX) this.talkQ.push({ who, txt: page, opts: null, owner: -1 });
  }
  talkAsk(owner, q, opts) {
    if (q == null || opts == null || this.talkQ.length >= TALK_MAX) return;
    this.talkQ.push({ who: null, txt: q, opts, owner });
  }
  drawTalk() {
    const p = this.talkQ[0];
    this.hud.box = [152, 228];
    if (p.opts) {
      this.text(16, 158, p.txt);
      p.opts.split("|").forEach((o, k) => this.text(24, 178 + k * 10, `${k === this.talkSel ? ">" : " "} ${o}`));
    } else {
      let y = 158;
      if (p.who) { this.text(16, y, p.who); y += 12; }
      this.text(16, y, p.txt.slice(0, imin(this.talkShown, p.txt.length)));
      if (this.talkShown >= p.txt.length && ((this.frame >> 4) & 1)) this.text(296, 216, ">");
    }
  }

  // ---- behaviours
  updateEntities() {
    const sc = this.scene;
    for (let i = 0; i < this.ents.length; i++) {
      const d = sc.ents[i], e = this.ents[i];
      e.ox = e.x; e.oy = e.y; e.oz = e.z;
      if (this.frozenBy >= 0) continue;
      if (d.behavior === B.FALLING && !e.active) {
        if (++e.t > 180) { e.active = true; e.mode = 0; e.t = 0; e.x = e.x0; e.y = e.y0; e.z = e.z0; e.ax = e.ay = e.az = 0; }
        continue;
      }
      if (!e.active) continue;
      if (e.ax | e.ay | e.az | e.arx | e.ary | e.arz) {
        e.x -= e.ax; e.y -= e.ay; e.z -= e.az;
        e.rx = (e.rx - e.arx) & 4095; e.ry = (e.ry - e.ary) & 4095; e.rz = (e.rz - e.arz) & 4095;
      }
      switch (d.behavior) {
        case B.SPINNER: e.ry = (e.ry + (d.p[0] || 32)) & 4095; break;
        case B.COLLECT: case B.KEY: case B.COIN:
          e.ry = (e.ry + (d.behavior === B.COIN ? 96 : 48)) & 4095; e.t += 64; e.y = e.y0 + ((isin(e.t) * 8) >> 12);
          break;
        case B.CHECKPOINT: if (e.mode) e.ry = (e.ry + 64) & 4095; break;
        case B.PATROL: case B.MOVER: {
          e.t += d.p[3] || 16;
          const k = (ONE - icos(e.t)) >> 1;
          const nx = e.x0 + ((d.p[0] * k) >> 12), ny = e.y0 + ((d.p[1] * k) >> 12), nz = e.z0 + ((d.p[2] * k) >> 12);
          const mx = nx - e.x, mz = nz - e.z;
          e.x = nx; e.y = ny; e.z = nz;
          if (d.behavior === B.PATROL && (mx || mz)) e.ry = iatan2(mx, mz);
          break;
        }
        case B.CHASER: {
          if (this.player < 0) break;
          const range = d.p[0] || 600;
          let spd = d.p[1] || 3;
          let tx = (this.px >> FP) - e.x, tz = (this.pz >> FP) - e.z;
          const dist = iabs(tx) + iabs(tz);
          if (dist > range || dist < 8 || this.state !== ST.PLAY) {
            tx = e.x0 - e.x; tz = e.z0 - e.z;
            if (iabs(tx) + iabs(tz) < 4) break;
            spd = spd > 1 ? idiv(spd, 2) : 1;
          }
          const a = iatan2(tx, tz);
          e.x += (isin(a) * spd) >> 12; e.z += (icos(a) * spd) >> 12;
          e.ry = a;
          break;
        }
        case B.PART: {
          let r = i, g = 0;
          while (sc.ents[r].parent >= 0 && g++ < 16) r = sc.ents[r].parent;
          let st;
          if (r === this.player) st = this.airTime > 3 ? 2 : (this.pvx || this.pvz) ? 1 : 0;
          else if (this.isOther(r)) st = this.p2.airTime > 3 ? 2 : (this.p2.pvx || this.p2.pvz) ? 1 : 0;
          else st = (this.ents[r].dx || this.ents[r].dz) ? 1 : 0;
          const c = d.p[st] || d.p[0];
          if (c !== e.acur) { e.acur = c; e.at = 0; e.aon = true; }
          break;
        }
        case B.FALLING:
          if (e.mode === 1) {
            e.t++;
            e.x = e.x0 + ((e.t & 2) ? 2 : -2);
            if (e.t >= (d.p[0] || 30)) { e.mode = 2; e.vy = 0; e.x = e.x0; }
          } else if (e.mode === 2) {
            e.vy += 1; e.y += e.vy;
            if (e.y > sc.kill_y + 400) { e.active = false; e.t = 0; }
          }
          break;
        default:
          if (d.flags & FLAG_PUSH) this.boxFall(i);
          break;
      }
      if (e.acur && i !== this.player && !this.isOther(i) && this.entAnim(i)) this.animApply(i);
      else { e.ax = e.ay = e.az = 0; e.arx = e.ary = e.arz = 0; e.scale = d.scale; }
    }
      if (this.state === ST.PLAY)
      for (let i = 0; i < this.ents.length; i++) if (this.ents[i].active && (this.frozenBy < 0 || i === this.frozenBy)) scriptCall(this, i, CB.PROCESS, 0);
    updateTree(this);
    for (const e of this.ents) { e.dx = e.x - e.ox; e.dy = e.y - e.oy; e.dz = e.z - e.oz; }
  }

  updatePlayer(inp, pressed) {
    if (this.player < 0) return;
    const sc = this.scene, d = sc.ents[this.player];
    const speed = d.p[0] || 6, jump = d.p[1] || 14;
    const prevFeet = (this.py >> FP) + d.by + d.hy;

    let inX = 0, inZ = 0;
    if (inp.left) inX -= 127;
    if (inp.right) inX += 127;
    if (inp.up) inZ += 127;
    if (inp.down) inZ -= 127;
    if (inp.stickX || inp.stickY) { inX = inp.stickX; inZ = -inp.stickY; }
    if (sc.cam_mode === 2) inZ = 0;
    const s = isin(this.camYaw), c = icos(this.camYaw);
    const wx = (inX * c + inZ * s) >> 12, wz = (-inX * s + inZ * c) >> 12;
    this.pvx = Math.trunc((wx * speed << FP) / 127);
    this.pvz = Math.trunc((wz * speed << FP) / 127);
    if (wx || wz) this.pface = iatan2(wx, wz);

    if (this.rpg) this.jumpBuf = 0; else if (pressed("cross")) this.jumpBuf = JUMP_BUFFER;
    else if (this.jumpBuf) this.jumpBuf--;
    if (this.jumpBuf && this.airTime <= COYOTE) {
      this.pvy = -(jump << FP);
      this.jumpBuf = 0; this.airTime = COYOTE + 1; this.jumpCut = true;
      this.sfx(SFX.JUMP);
    }
    if (this.jumpCut && !inp.cross && this.pvy < 0) { this.pvy = idiv(this.pvy, 2); this.jumpCut = false; }
    if (this.pvy >= 0) this.jumpCut = false;

    this.pvy += 1 << (FP - 1);
    if (this.pvy > (24 << FP)) this.pvy = 24 << FP;

    if (this.grounded && this.groundEnt >= 0) {
      const g = this.ents[this.groundEnt];
      this.px += g.dx << FP; this.pz += g.dz << FP;
      if (g.dy) this.py += g.dy << FP;
    }
    this.grounded = false; this.groundEnt = -1;
    this.moveAxis(0, this.pvx);
    this.moveAxis(2, this.pvz);
    this.moveAxis(1, this.pvy);
    if (!this.grounded && this.pvy >= 0) this.groundProbe();
    if (!this.grounded && this.pvy >= 0 && this.airTime === 0) this.slopeSnap();
    if (sc.cam_mode === 2) {
      const fs = isin(this.camYaw), fc = icos(this.camYaw);
      const ox = (this.px >> FP) - this.spawn[0], oz = (this.pz >> FP) - this.spawn[2];
      const along = (ox * fs + oz * fc) >> 12;
      this.px -= ((along * fs) >> 12) << FP; this.pz -= ((along * fc) >> 12) << FP;
    }
    this.airTime = this.grounded ? 0 : this.airTime + 1;

    if (this.grounded && this.groundEnt >= 0) {
      const g = sc.ents[this.groundEnt], ge = this.ents[this.groundEnt];
      if (g.behavior === B.SPRING) {
        this.pvy = -((g.p[0] || 22) << FP);
        this.grounded = false; this.airTime = COYOTE + 1; this.jumpCut = false;
        this.sfx(SFX.SPRING);
      } else if (g.behavior === B.FALLING && ge.mode === 0) { ge.mode = 1; ge.t = 0; }
    }

    const e = this.ents[this.player];
    e.x = this.px >> FP; e.y = this.py >> FP; e.z = this.pz >> FP; e.ry = this.pface;
    if (e.y > sc.kill_y) { this.hurt(); return; }

    const pb = this.playerBox();
    const touchy = [B.COLLECT, B.PATROL, B.HAZARD, B.GOAL, B.CHECKPOINT, B.KEY, B.TRIGGER, B.CHASER, B.COIN];
    for (let i = 0; i < this.ents.length; i++) {
      const o = sc.ents[i], oe = this.ents[i];
      if (i === this.player || this.isOther(i) || !oe.active) continue;
      const b = o.behavior;
      if (b === B.DOOR) {
        const eb = this.entBox(i);
        eb[0] -= 4; eb[3] += 4; eb[2] -= 4; eb[5] += 4;
        if (Game.overlap(pb, eb) && (this.keys & (1 << (o.p[0] & 7)))) { this.setActive(i, false); this.sfx(SFX.DOOR); }
        continue;
      }
      if (!touchy.includes(b)) continue;
      const eb = this.entBox(i);
      const inside = Game.overlap(pb, eb);
      if (b === B.TRIGGER) {
        const bit = this.p2Turn ? 2 : 1;   // each player enters a zone on its own
        const fire = (o.p[2] & 2) ? (inside && pressed("cross")) : (inside && !(oe.inside & bit));
        oe.inside = inside ? oe.inside | bit : oe.inside & ~bit;
        if (fire) {
          this.runActions(o.p[0], o.p[1]);
          if (o.p[2] & 1) oe.active = false;
        }
        continue;
      }
      if (!inside) continue;
      switch (b) {
        case B.COLLECT: oe.active = false; this.collected++; this.score += 100; this.sfx(SFX.GEM); break;
        case B.COIN: oe.active = false; this.addCoins(1); this.score += o.p[0] || 10; this.sfx(SFX.COIN); break;
        case B.KEY: oe.active = false; this.keys |= 1 << (o.p[0] & 7); this.sfx(SFX.KEY); break;
        case B.CHECKPOINT:
          if (!oe.mode) { oe.mode = 1; this.spawn = [oe.x, oe.y - 4, oe.z]; this.sfx(SFX.CHECKPOINT); }
          break;
        case B.PATROL: case B.CHASER:
          if ((o.flags & FLAG_STOMP) && this.pvy > 0 && prevFeet <= eb[1] + 8) {
            oe.active = false;
            this.pvy = -(10 << FP); this.jumpCut = false;
            this.score += 200;
            this.sfx(SFX.STOMP);
            break;
          }
          if (this.rpg) break;
          this.hurt();
          return;
        case B.HAZARD: this.hurt(); return;
        case B.GOAL: if (o.p[0] || this.collected >= this.toCollect) this.clearStage(); break;
      }
    }

    for (let i = 0; i < this.ents.length && this.state === ST.PLAY; i++) {
      const o = sc.ents[i], oe = this.ents[i];
      if (i === this.player || this.isOther(i) || o.script < 0) continue;
      let inside = false;
      if (oe.active) {
        const eb = this.entBox(i);
        eb[0]--; eb[1]--; eb[2]--; eb[3]++; eb[4]++; eb[5]++;
        inside = Game.overlap(pb, eb);
      }
      const bit = this.p2Turn ? 2 : 1;
      const was = oe.sinside & bit;
      oe.sinside = inside ? oe.sinside | bit : oe.sinside & ~bit;
      if (inside && !was) scriptCall(this, i, CB.ENTER, this.player);
      if (!inside && was) scriptCall(this, i, CB.EXIT, this.player);
      if (inside && pressed("cross") && oe.active) scriptCall(this, i, CB.INTERACT, this.player);
    }

    if (sc.time_limit && this.state === ST.PLAY && !this.p2Turn) {
      if (--this.timeLeft <= 0) this.hurt();
    }
  }

  camOffsets() {
    const sc = this.scene;
    let dist = sc.cam_dist, height = sc.cam_height;
    if (sc.cam_mode === 3) { height = dist; dist = idiv(dist, 4); }
    return [dist, height];
  }

  updateCamera(inp) {
    const sc = this.scene;
    if (sc.cam_mode === 0) {
      if (inp.l1) this.camYaw -= 40;
      if (inp.r1) this.camYaw += 40;
    }
    if (this.player >= 0) {
      let ax = this.px >> FP, ay = this.py >> FP, az = this.pz >> FP;
      if (this.p2Ent >= 0 && this.ents[this.p2Ent].active) {   // two players: look between them
        ax = (ax + (this.p2.px >> FP)) >> 1; ay = (ay + (this.p2.py >> FP)) >> 1; az = (az + (this.p2.pz >> FP)) >> 1;
      }
      this.camAt = [ax, ay - idiv(sc.cam_height, 3), az];
    }
    if (sc.cam_mode === 1 || this.player < 0) {
      this.camEye = sc.cam_pos.slice();
      if (this.player < 0) this.camAt = [0, 0, 0];
    } else {
      const [dist, height] = this.camOffsets();
      const want = [this.camAt[0] - ((isin(this.camYaw) * dist) >> 12), this.camAt[1] - height,
        this.camAt[2] - ((icos(this.camYaw) * dist) >> 12)];
      for (let k = 0; k < 3; k++) this.camEye[k] += (want[k] - this.camEye[k]) >> 2;
    }
  }

  snapCamera() {
    if (this.player < 0) return;
    const [dist, height] = this.camOffsets();
    this.camEye = [(this.px >> FP) - ((isin(this.camYaw) * dist) >> 12), (this.py >> FP) - height,
      (this.pz >> FP) - ((icos(this.camYaw) * dist) >> 12)];
  }

  // ---- memory card (engine.c card_read_save / card_write_save / apply_save)
  slotRec(k) { return this.card.subarray(k * SAVE_INTS, (k + 1) * SAVE_INTS); }
  slotUsed(k) {
    if (!(k >= 0 && k < SAVE_SLOTS)) return false;
    const r = this.slotRec(k);
    return r[0] === SAVE_MAGIC && r[1] >= 0 && r[1] < this.scenes.length;
  }
  readSave() {
    this.saveOk = false;
    this.card.fill(0);
    if (!this.cardOn || !this.storage) return;
    const r = this.storage.load();
    if (!r || r.length !== this.card.length) return;
    this.card.set(r);
    let best = -1;
    for (let k = 0; k < SAVE_SLOTS; k++) if (this.slotUsed(k) && (best < 0 || this.slotRec(k)[5] > this.slotRec(best)[5])) best = k;
    if (best >= 0) { this.saveOk = true; this.curSlot = best; }
  }

  writeSave(sceneNo) {
    if (!this.cardOn) return 0;
    let seq = 0;
    for (let k = 0; k < SAVE_SLOTS; k++) if (this.slotUsed(k) && this.slotRec(k)[5] > seq) seq = this.slotRec(k)[5];
    const r = this.slotRec(this.curSlot);
    r[0] = SAVE_MAGIC; r[1] = sceneNo; r[2] = this.lives; r[3] = this.coins; r[4] = this.score; r[5] = seq + 1;
    r.set(this.globals, 6);
    this.saveOk = true;
    return this.storage && this.storage.save(Array.from(this.card)) ? 1 : 0;
  }

  applySave() {
    const r = this.slotRec(this.curSlot);
    this.lives = r[2]; this.coins = r[3]; this.score = r[4];
    this.globals.set(r.subarray(6));
  }

  startGame() {
    this.lives = this.project.lives || 3;
    this.coins = this.score = 0;
    this.globals.fill(0);
    this.scriptsOff = false; this.ret = null;
    this.load(0); this.snapCamera();
    this.state = ST.PLAY;
  }

  continueGame() {
    this.applySave();
    this.scriptsOff = false; this.ret = null;
    this.load(this.slotRec(this.curSlot)[1]); this.snapCamera();
    this.state = ST.PLAY;
  }

  goTitle() {
    this.readSave();
    this.titleSel = this.saveOk ? 1 : 0;
    this.scriptsOff = true;
    this.load(0); this.snapCamera();
    this.playMusic(this.titleMusic);
    this.state = ST.TITLE;
  }

  // ---- HUD (text positions in PS1 pixels, 8x8 font)
  text(x, y, s) { if (this.hud.texts.length < 40) this.hud.texts.push({ x, y, s: String(s).toUpperCase().slice(0, 159) }); }   // engine.c MAX_TEXT, hud_buf
  textC(y, s) { this.text(idiv(SCREEN_W - s.length * 8, 2), y, s); }

  drawHud() {
    const sc = this.scene;
    if (!this.project.hideHud && !this.rpg) {
      this.text(8, 12, sc.name);
      this.text(8, 20, `LIVES ${this.lives}  SCORE ${this.score}`);
      let line = "";
      if (this.toCollect) line += `GEMS ${this.collected}/${this.toCollect}  `;
      line += `COINS ${this.coins}`;
      if (this.keys) {
        line += "  KEYS ";
        for (let k = 0; k < 8; k++) if (this.keys & (1 << k)) line += String(k + 1);
      }
      this.text(8, 28, line);
    }
    if (sc.time_limit) this.text(SCREEN_W - 80, 12, `TIME ${String(idiv(this.timeLeft + 59, 60)).padStart(3)}`);
    if (this.project.perfMeter) {
      // CPU time isn't known here; show the estimated cost of the scripts
      this.text(SCREEN_W - 112, 20, `SCRIPTS ~${String(scriptLoadPct(this.vmOpsLast)).padStart(3)}%`);
      this.text(SCREEN_W - 112, 28, `SCRIPT ${String(this.vmOpsLast).padStart(5)} OPS`);
    }
    if (this.msgTimer > 0 && this.msgText) {
      this.hud.box = [172, 228];
      this.text(16, 180, this.msgText);
    }
  }

  // One 60Hz frame.
  step(inp) {
    this.vmOpsLast = this.vmOps; this.vmOps = 0;
    if (this.audio && this.audio.tick) this.audio.tick();   // songs step per frame (engine: music_update)
    this.frame++; this.timer++;
    this.hud = { texts: [], wins: [], box: null, fade: 0 };
    const pressed = k => inp[k] && !this.prev[k];
    this.padPrev = this.padNow;
    this.padNow = 0;
    for (const k in PAD_BITS) if (inp[k]) this.padNow |= PAD_BITS[k];
    this.padPrev2 = this.padNow2;
    this.padNow2 = 0;
    if (inp.p2) for (const k in PAD_BITS) if (inp.p2[k]) this.padNow2 |= PAD_BITS[k];
    this.stick2 = inp.p2 ? [inp.p2.stickX || 0, inp.p2.stickY || 0] : [0, 0];
    switch (this.state) {
      case ST.TITLE:
        this.camYaw += 6; this.updateEntities(); this.snapCamera();
        this.textC(72, this.project.title || "PSXFORGE GAME");
        this.textC(96, this.project.subtitle || "MADE WITH PSXFORGE");
        if (this.saveOk && (this.project.saves === "continue" || this.project.saves === "auto")) {
          ["NEW GAME", "CONTINUE"].forEach((it, k) => this.text(116, 152 + k * 12, `${k === this.titleSel ? ">" : " "} ${it}`));
          if (pressed("up") || pressed("down")) { this.titleSel ^= 1; this.sfx(SFX.SELECT); }
          if (pressed("start") || pressed("cross")) {
            this.sfx(SFX.SELECT);
            if (this.titleSel) this.continueGame(); else this.startGame();
          }
          break;
        }
        if ((this.frame >> 5) & 1) this.textC(160, "PRESS START");
        if (pressed("start") || pressed("cross")) { this.sfx(SFX.SELECT); this.startGame(); }
        break;
      case ST.PLAY:
        this.updateEntities();
        if (this.frozenBy < 0) { this.updatePlayer(inp, pressed); this.updatePlayer2(); }
        updateTree(this);
        if (this.msgTimer > 0) this.msgTimer--;
        if (this.pendingScene >= 0) {
          const s = this.pendingScene; this.pendingScene = -1;
          this.load(s); this.snapCamera();
        }
        this.drawHud();
        if (this.talkQ.length && this.state === ST.PLAY) { this.state = ST.TALK; this.talkShown = 0; this.talkSel = 0; this.sfx(SFX.MESSAGE); }
        else if (pressed("start") && this.state === ST.PLAY) { this.state = ST.PAUSE; this.pauseSel = 0; this.sfx(SFX.SELECT); }
        break;
      case ST.TALK: {
        const p = this.talkQ[0];
        let done = false;
        this.drawHud();
        if (p.opts) {
          const n = p.opts.split("|").length;
          if (pressed("up")) { this.talkSel = (this.talkSel + n - 1) % n; this.sfx(SFX.SELECT); }
          if (pressed("down")) { this.talkSel = (this.talkSel + 1) % n; this.sfx(SFX.SELECT); }
          if (pressed("cross")) done = true;
        } else {
          this.talkShown += 2;
          if (pressed("cross")) { if (this.talkShown < p.txt.length) this.talkShown = p.txt.length; else done = true; }
        }
        this.drawTalk();
        if (done) {
          const owner = p.opts ? p.owner : -1, sel = this.talkSel;
          this.talkQ.shift();
          this.talkShown = 0; this.talkSel = 0;
          this.sfx(SFX.SELECT);
          if (owner >= 0) scriptCall(this, owner, CB.CHOICE, sel);
          if (!this.talkQ.length && this.state === ST.TALK) this.state = ST.PLAY;
        }
        break;
      }
      case ST.PAUSE:
        this.drawHud();
        this.hud.box = [80, 160];
        this.textC(88, "PAUSED");
        PAUSE_ITEMS.forEach((it, k) => this.text(104, 108 + k * 12, `${k === this.pauseSel ? ">" : " "} ${it}`));
        if (pressed("up")) { this.pauseSel = (this.pauseSel + 2) % 3; this.sfx(SFX.SELECT); }
        if (pressed("down")) { this.pauseSel = (this.pauseSel + 1) % 3; this.sfx(SFX.SELECT); }
        if (pressed("start")) { this.pauseSel = 0; this.state = ST.PLAY; }
        else if (pressed("cross")) {
          this.sfx(SFX.SELECT);
          if (this.pauseSel === 0) this.state = ST.PLAY;
          else if (this.pauseSel === 1) { this.load(this.sceneIdx); this.snapCamera(); this.state = ST.PLAY; }
          else this.goTitle();
        }
        break;
      case ST.DEAD:
        this.updateEntities();
        this.drawHud();
        this.textC(112, "OUCH!");
        if (this.timer > 20) this.fade = imin(255, (this.timer - 20) * 8);
        if (this.timer > 60) { this.respawn(); this.snapCamera(); this.state = ST.PLAY; }
        break;
      case ST.CLEAR:
        this.updateEntities();
        this.drawHud();
        this.textC(112, "STAGE CLEAR!");
        if (this.timer > 60) this.fade = imin(255, (this.timer - 60) * 8);
        if (this.timer > 92) {
          if (this.sceneIdx + 1 >= this.scenes.length) { this.state = ST.WIN; this.timer = 0; this.fade = 0; }
          else {
            if (this.project.saves === "auto") this.writeSave(this.sceneIdx + 1);
            this.load(this.sceneIdx + 1); this.snapCamera(); this.state = ST.PLAY; }
        }
        break;
      case ST.WIN:
        this.textC(96, "YOU WIN!");
        this.textC(112, "THANKS FOR PLAYING");
        this.textC(132, `FINAL SCORE ${this.score}`);
        if ((this.frame >> 5) & 1) this.textC(160, "PRESS START");
        if (pressed("start")) this.goTitle();
        break;
      case ST.GAMEOVER:
        this.textC(104, "GAME OVER");
        if ((this.frame >> 5) & 1) this.textC(140, "PRESS START");
        if (pressed("start")) this.goTitle();
        break;
    }
    if ((this.state === ST.PLAY || this.state === ST.TITLE || this.state === ST.TALK) && this.fade > 0) this.fade = imax(0, this.fade - 16);
    if (this.state !== ST.PAUSE) this.updateCamera(inp);
    this.hud.fade = this.fade;
    this.prev = { ...inp };
    return this.hud;
  }

  bg() {
    if (this.state === ST.TITLE) return this.project.titleBg || [20, 10, 40];
    return this.scene.fog_on ? this.scene.fog : this.scene.bg;
  }

  render(r, meshes, textures) {
    r.lookAt(this.camEye, this.camAt);
    r.begin();
    const sc = this.scene;
    for (let i = 0; i < this.ents.length; i++) {
      const d = sc.ents[i], e = this.ents[i];
      if (!e.active || d.mesh < 0 || d.mesh >= meshes.length || e.hidden) continue;
      const m = meshes[d.mesh];
      const dist = iabs(e.x - this.camEye[0]) + iabs(e.y - this.camEye[1]) + iabs(e.z - this.camEye[2]);
      if (dist - ((m.radius * e.scale) >> 12) > sc.draw_dist) continue;
      r.drawMesh(m, { ...e, yawLast: d.behavior === B.PART }, sc, m.texture >= 0 ? textures[m.texture] : null, i);
      if (d.flags & FLAG_SHADOW) this.renderShadow(r, i);
    }
    r.end(this.bg(), this.hud);
  }

  renderShadow(r, i) {
    const d = this.scene.ents[i], e = this.ents[i];
    const cx = e.x + d.bx, cz = e.z + d.bz, feet = e.y + d.by + d.hy;
    const top = this.surfaceBelow(cx, feet, cz, 4, i);
    if (top === null) return;
    const h = top - feet;
    if (h > 1200) return;
    const rad = idiv(imax(d.hx, d.hz) * (1200 - h), 1200) + 2;
    r.drawShadow(cx, top - 1, cz, rad, 64, i);
  }
}
