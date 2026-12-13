// PSXForge editor - main UI.
import { PS1Renderer, W, H, GEOM_SCREEN, NEAR_Z } from "./render.js";
import { compileAnims, animSample, animKeys, ANIM_MODES, compileMesh, compileScene, sceneTree, MAX_DEPTH, compileTexture, toEngine, fromEngine, BEHAVIORS, B, A, FLAG_HIDDEN, ACTIONS, CAM_MODES, SFX_EVENTS, soundIndex, wrapPages } from "./compile.js";
import { AudioPlayer, loadDefaultSounds, defaultSounds, resolveSounds, sfxIndices, soundBytes, importAudioFile, encodeCdAudio, songNotes, songLength, soundRoot, midiName, SPU_RAM, WAVES } from "./audio.js";
import { parseMidi, midiToSong } from "./midi.js";
import { PRIMITIVES, addCharacter, parseOBJ, demoProject, newEntity, newScene, defaultParams, proceduralTexture, makePlane, makeHero, makeFlag } from "./geometry.js";
import { Game, scriptLoadPct } from "./game.js";
import { prepareScript } from "./vm.js";
import { loadReference, reference, compileScripts, CodeEditor, SCRIPT_TEMPLATE } from "./scripting.js";
import { imageToTexture, textureToCanvas } from "./texture.js";
import { readModelFiles, toMesh, mainImage, loadImage, weld } from "./importer.js";
import { validateProject, removeUnusedAssets } from "./validate.js";
import { memoryEstimate, memoryAdvice, fmtKB, RAM_TOTAL, RAM_KERNEL, RAM_STACK } from "./memory.js";

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "class") e.className = v;
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k instanceof Node ? k : document.createTextNode(k));
  return e;
};
const hex = c => "#" + (c || [0, 0, 0]).map(x => Math.max(0, Math.min(255, x | 0)).toString(16).padStart(2, "0")).join("");
const unhex = h => [1, 3, 5].map(i => parseInt(h.substr(i, 2), 16));

const BEH_INFO = {
  static: ["Scenery. Tick 'Solid' to stand on it / bump into it.", "#8b90a0"],
  player: ["The player. D-pad/stick moves, X jumps, L1/R1 turn the camera.", "#4f8cff"],
  player2: ["Second player, on controller 2. Shares lives, score and the camera with the player.", "#e0604f"],
  spinner: ["Decoration that spins.", "#d07ad6"],
  collect: ["Pickup. Collect them all to open the goal.", "#ffd23a"],
  patrol: ["Enemy that moves back and forth along Offset. Hurts on touch.", "#e05a5a"],
  goal: ["Level exit. Opens when every pickup is collected (or always, if ticked).", "#5ec27a"],
  mover: ["Moving platform along Offset. The player rides it.", "#e0a63a"],
  hazard: ["Hurts the player on touch (spikes, lava...).", "#ff7a3a"],
  checkpoint: ["Touch it to make it the respawn point.", "#3ac8ff"],
  spring: ["Solid. Launches the player upward when they land on it.", "#ff5a8a"],
  key: ["Pickup. Opens doors with the same key number.", "#ffc828"],
  door: ["Solid until the player touches it while holding the matching key.", "#a0683a"],
  trigger: ["Runs its actions when the player enters (or presses X inside, for switches). Can show messages, open things, teleport, play sounds…", "#9a7aff"],
  chaser: ["Enemy that chases the player when within range. Tick 'Stompable' to let the player jump on it.", "#ff4a9a"],
  falling: ["Platform that shakes and falls shortly after the player stands on it, then comes back.", "#c09a6a"],
  coin: ["Coin: score, and every 100 coins gives an extra life.", "#ffe060"],
  part: ["Body part of a character: plays a clip by what its root object is doing (standing, moving, in the air).", "#7ad0b0"],
};
const KEY_COLORS = ["1 (gold)", "2 (red)", "3 (blue)", "4 (green)", "5 (purple)", "6 (white)", "7 (black)", "8 (pink)"];
const ACTION_HELP = {
  message: "Show a text box", enable: "Make an entity appear / work", disable: "Remove an entity (opens a gate…)",
  toggle: "Flip an entity on/off", teleport: "Move the player", scene: "Go to another scene", sound: "Play a sound",
  checkpoint: "Set the respawn point", score: "Add points", life: "Add lives", hurt: "Hurt the player",
  clear: "Finish the stage", music: "Change the music", animate: "Play the target's animation",
  dialogue: "A dialogue box: the game waits while the player reads, ✕ shows the next page. A blank line starts a new page; long text runs on to more pages.",
};

// ------------------------------------------------------------------ state --
const S = {
  name: null, project: null, scene: 0,
  sel: { kind: "game", idx: -1 }, multi: new Set(), problems: [],
  undo: [], redo: [], dirty: false,
  meshC: [], texC: [], assetsVersion: 0, compiledVersion: -1,
  cam: { target: [0, 0, 0], yaw: 0.6, pitch: 0.55, dist: 1400 },
  game: null, keys: {}, needsRender: true,
  gizmo: localStorage.getItem("psxforge.gizmo") || "move", gizmoHover: null,
  openScripts: [], centerTab: null, scriptRes: new Map(), scriptVars: new Map(), collapsed: new Set(), consoleCount: 0,
};
const renderer = new PS1Renderer($("#view"));
const overlay = $("#overlay"), octx = overlay.getContext("2d");

function toast(msg, ms = 2200) {
  let t = $("#toast");
  if (!t) { t = el("div", { id: "toast" }); document.body.append(t); }
  t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => t.hidden = true, ms);
}

// ------------------------------------------------------------ undo / dirty --
function snapshot() { return JSON.stringify(S.project); }
function mutate(fn, { assets = false, rebuild = true } = {}) {
  S.undo.push(snapshot());
  if (S.undo.length > 120) S.undo.shift();
  S.redo.length = 0;
  fn();
  changed({ assets, rebuild });
}
function changed({ assets = false, rebuild = true } = {}) {
  S.dirty = true;
  if (assets) S.assetsVersion++;
  S.needsRender = true;
  if (rebuild) refreshUI();
  updateTitle();
  scheduleAutosave();
}
let autosaveTimer = null;
function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    if (!S.dirty || !S.name) return;
    try { localStorage.setItem("psxforge.autosave." + S.name, JSON.stringify({ t: Date.now(), project: S.project })); }
    catch { /* storage full: ignore */ }
  }, 800);
}
function undo() {
  if (!S.undo.length) return;
  S.redo.push(snapshot());
  S.project = JSON.parse(S.undo.pop());
  fixSelection(); changed({ assets: true });
}
function redo() {
  if (!S.redo.length) return;
  S.undo.push(snapshot());
  S.project = JSON.parse(S.redo.pop());
  fixSelection(); changed({ assets: true });
}
function updateTitle() { document.title = `${S.dirty ? "• " : ""}${S.name || "PSXForge"} — PSXForge`; }

const scene = () => S.project.scenes[S.scene];
function fixSelection() {
  if (S.scene >= S.project.scenes.length) S.scene = S.project.scenes.length - 1;
  const lim = { entity: scene().entities.length, mesh: S.project.meshes.length, texture: S.project.textures.length, sound: resolveSounds(S.project).sounds.length };
  if (S.sel.kind in lim && S.sel.idx >= lim[S.sel.kind]) S.sel = { kind: "scene", idx: -1 };
  if (S.sel.kind !== "entity") S.multi.clear();
  for (const i of [...S.multi]) if (i >= lim.entity || i === S.sel.idx) S.multi.delete(i);
}
// All selected entity indices, primary first.
const selEnts = () => S.sel.kind === "entity" ? [S.sel.idx, ...[...S.multi].filter(i => i !== S.sel.idx)] : [];
const isSel = i => S.sel.kind === "entity" && (S.sel.idx === i || S.multi.has(i));
const snapSize = () => +($("#snapSize")?.value || 0) || 1;
const snapV = v => Math.round(v / snapSize()) * snapSize();

// ------------------------------------------------------------------ server --
async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

async function refreshProjectList() {
  const names = await api("/api/projects");
  const sel = $("#projectSelect");
  sel.innerHTML = "";
  for (const n of names) sel.append(el("option", { value: n, selected: n === S.name }, n));
  return names;
}

async function openProject(name) {
  if (S.dirty && !confirm("Discard unsaved changes?")) { $("#projectSelect").value = S.name; return; }
  S.project = await api("/api/project/" + encodeURIComponent(name));
  const auto = JSON.parse(localStorage.getItem("psxforge.autosave." + name) || "null");
  let recovered = false;
  if (auto && confirm(`"${name}" has unsaved changes from ${new Date(auto.t).toLocaleString()} (autosave). Recover them?`)) {
    S.project = auto.project; recovered = true;
  } else localStorage.removeItem("psxforge.autosave." + name);
  S.name = name; S.scene = 0; S.sel = { kind: "game", idx: -1 };
  S.undo = []; S.redo = []; S.dirty = recovered; S.assetsVersion++; S.multi.clear();
  resetScriptUI();
  localStorage.setItem("psxforge.last", name);
  frameScene();
  refreshUI(); updateTitle();
}

async function saveProject() {
  await api("/api/project/" + encodeURIComponent(S.name), S.project);
  S.dirty = false; updateTitle();
  localStorage.removeItem("psxforge.autosave." + S.name);
  toast("Saved " + S.name);
}

function starterProject(name) {
  const s = newScene("STAGE 1");
  const p = { name, title: name.toUpperCase().slice(0, 24), subtitle: "MADE WITH PSXFORGE", lives: 3, titleBg: [20, 10, 40],
    textures: [], meshes: [makePlane("Ground", 2048, 2048, 16), makeHero("Hero"), makeFlag("Goal Flag")], scenes: [s] };
  s.entities = [
    newEntity("Ground", 0, "static", [0, 0, 0]),
    newEntity("Player", 1, "player", [0, 0, 600]),
    newEntity("Goal", 2, "goal", [0, 0, -600]),
  ];
  return p;
}

function blankProject(name) {
  const s = newScene("STAGE 1");
  s.entities = [newEntity("Player", 0, "player", [0, 0, 0])];
  return { name, title: name.toUpperCase().slice(0, 24), subtitle: "", lives: 3, titleBg: [10, 10, 20],
    textures: [], meshes: [makeHero("Hero")], scenes: [s] };
}
// New project: blank, the starter level, a shipped example or one of the user's templates.
async function newProject() {
  let list = [];
  try { list = await api("/api/templates"); } catch { /* server without templates */ }
  const names = new Set(await api("/api/projects"));
  let pick = { kind: "starter", name: "" };
  let base = "mygame";
  for (let n = 2; names.has(base); n++) base = "mygame" + n;
  const nameIn = el("input", { value: base, maxlength: 48 });
  const box = el("div", { class: "tpls" });
  const opt = (kind, name, title, desc, del) => {
    const li = el("div", { class: "tpl" + (pick.kind === kind && pick.name === name ? " sel" : ""), onclick: () => { pick = { kind, name }; draw(); }, ondblclick: create },
      el("b", {}, title), el("span", { class: "dim" }, desc), del || "");
    return li;
  };
  const draw = () => {
    box.innerHTML = "";
    box.append(el("div", { class: "sub" }, "Start from"),
      opt("starter", "", "Starter level", "Ground, a player and a goal flag"),
      opt("blank", "", "Blank", "One empty stage with a player"));
    const ex = list.filter(t => t.kind === "example" && !t.name.startsWith("zz_")), us = list.filter(t => t.kind === "user");
    if (ex.length) box.append(el("div", { class: "sub" }, "Examples"), ...ex.map(t => opt("example", t.name, t.name, `${t.title} · ${t.scenes} scene${t.scenes === 1 ? "" : "s"}${t.scripts ? ` · ${t.scripts} scripts` : ""}`)));
    box.append(el("div", { class: "sub" }, "Your templates"));
    if (!us.length) box.append(el("div", { class: "dim" }, "None yet: Game settings → Save as template… adds one."));
    for (const t of us) box.append(opt("user", t.name, t.name, `${t.title} · ${t.scenes} scene${t.scenes === 1 ? "" : "s"}`,
      el("button", { class: "x", title: "Delete this template", onclick: async ev => {
        ev.stopPropagation();
        if (!confirm(`Delete the template "${t.name}"? Projects made from it stay.`)) return;
        await api("/api/template/" + encodeURIComponent(t.name) + "/delete", {});
        list = list.filter(x => x !== t); if (pick.name === t.name) pick = { kind: "starter", name: "" }; draw();
      } }, "×")));
  };
  async function create() {
    const name = nameIn.value.trim();
    if (!/^[A-Za-z0-9_\- ]{1,48}$/.test(name)) return alert("Use 1–48 letters, numbers, spaces, - and _.");
    if (names.has(name)) return alert(`There is already a project called "${name}".`);
    if (S.dirty && !confirm("Discard unsaved changes?")) return;
    closeModal();
    if (pick.kind === "starter" || pick.kind === "blank") {
      S.project = pick.kind === "blank" ? blankProject(name) : starterProject(name);
      S.name = name; S.scene = 0; S.sel = { kind: "game", idx: -1 }; S.undo = []; S.redo = [];
      S.assetsVersion++; resetScriptUI();
      await saveProject();
      await refreshProjectList();
      frameScene(); refreshUI();
    } else {
      try { await api("/api/project/" + encodeURIComponent(name) + "/fromtemplate", pick); } catch (e) { return alert("Couldn't create the project: " + e.message); }
      S.dirty = false;
      await refreshProjectList();
      await openProject(name);
      toast(`Created "${name}" from ${pick.name}`);
    }
  }
  draw();
  showModal(el("h3", {}, "New project"), field("Name", nameIn), box,
    el("div", { class: "row" }, el("button", { class: "primary", onclick: create }, "Create")));
  nameIn.focus(); nameIn.select();
  nameIn.onkeydown = ev => { if (ev.key === "Enter") create(); };
}
async function saveAsTemplate() {
  let list = [];
  try { list = await api("/api/templates"); } catch { /* none */ }
  const name = (prompt("Template name (letters, numbers, - and _):", S.name) || "").trim();
  if (!name) return;
  if (!/^[A-Za-z0-9_\- ]{1,48}$/.test(name)) return alert("Invalid name");
  if (list.some(t => t.kind === "user" && t.name === name) && !confirm(`Replace the template "${name}"?`)) return;
  await saveProject();
  await api("/api/template/" + encodeURIComponent(name), { from: S.name });
  toast(`Saved template "${name}": New → Your templates`);
}

// --------------------------------------------------------------- compiling --
function ensureCompiled() {
  if (S.compiledVersion === S.assetsVersion) return;
  const p = S.project;
  S.texC = p.textures.map(compileTexture);
  S.meshC = p.meshes.map(m => compileMesh(m, p.textures));
  S.compiledVersion = S.assetsVersion;
}

// ----------------------------------------------------------------- camera --
function camEye() {
  const c = S.cam, cp = Math.cos(c.pitch);
  return [c.target[0] - Math.sin(c.yaw) * cp * c.dist, c.target[1] - Math.sin(c.pitch) * c.dist, c.target[2] - Math.cos(c.yaw) * cp * c.dist];
}
function frameScene() {
  const ents = scene().entities;
  if (!ents.length) { S.cam.target = [0, 0, 0]; return; }
  const ps = ents.map(e => toEngine(e.pos));
  const c = [0, 1, 2].map(i => ps.reduce((a, p) => a + p[i], 0) / ps.length);
  const r = Math.max(400, ...ps.map(p => Math.hypot(p[0] - c[0], p[2] - c[2])));
  S.cam.target = c; S.cam.dist = Math.min(6000, r * 2.2); S.needsRender = true;
}
function focusSelected() {
  if (S.sel.kind !== "entity") return frameScene();
  const ps = selEnts().map(i => toEngine(scene().entities[i].pos));
  const c = [0, 1, 2].map(k => ps.reduce((a, p) => a + p[k], 0) / ps.length);
  const r = Math.max(0, ...ps.map(p => Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2])));
  S.cam.target = c; S.cam.dist = Math.max(600, r * 2.5); S.needsRender = true;
}

// ---------------------------------------------------------------- viewport --
function layoutViewport() {
  const wrap = $("#viewportWrap"), r = wrap.getBoundingClientRect();
  const scale = Math.min(r.width / W, r.height / H);
  const w = Math.floor(W * scale), h = Math.floor(H * scale);
  for (const c of [renderer.canvas, overlay]) {
    c.style.width = w + "px"; c.style.height = h + "px";
    c.style.left = Math.floor((r.width - w) / 2) + "px"; c.style.top = Math.floor((r.height - h) / 2) + "px";
  }
  const dpr = window.devicePixelRatio || 1;
  overlay.width = Math.round(w * dpr); overlay.height = Math.round(h * dpr);
  S.needsRender = true;
}
function mouseToInternal(ev) {
  const r = renderer.canvas.getBoundingClientRect();
  return [(ev.clientX - r.left) * W / r.width, (ev.clientY - r.top) * H / r.height];
}

function renderEditor() {
  ensureCompiled();
  const sc = scene(), csc = compileScene(sc, S.project.meshes, resolveSounds(S.project).sounds, S.project.scenes.length, [], false);
  renderer.accurate = $("#accurate").checked;
  renderer.lookAt(camEye(), S.cam.target);
  renderer.begin();
  csc.ents.forEach((d, i) => {
    if (d.mesh < 0 || d.mesh >= S.meshC.length || sc.entities[i].editorHidden) return;
    const m = S.meshC[d.mesh];
    const tint = isSel(i) ? (i === S.sel.idx ? [255, 230, 120] : [255, 190, 90]) : null;
    const dd = { ...d, yawLast: d.behavior === B.PART }, ap = S.animPrev, src = sc.entities[i];
    if (ap && ap.ent === i && src.anim) {
      const clip = compileAnims({ anims: (S.project.anims || []).filter(a => a.name === src.anim).slice(0, 1) })[0];
      if (clip) {
        const o = animSample(clip, ap.at);
        dd.x += o.x; dd.y += o.y; dd.z += o.z;
        dd.rx = (dd.rx + o.rx) & 4095; dd.ry = (dd.ry + o.ry) & 4095; dd.rz = (dd.rz + o.rz) & 4095;
        dd.scale = (d.scale * o.scale) >> 12;
      }
    }
    renderer.drawMesh(m, dd, csc, m.texture >= 0 ? S.texC[m.texture] : null, i, tint);
  });
  renderer.end(csc.fog_on ? csc.fog : csc.bg);
  drawOverlay(csc);
  const tris = renderer.stats.drawn;
  $("#stats").textContent = `${tris} tris drawn · ${csc.ents.length} entities · ${S.project.meshes.length} meshes · ${S.project.textures.length}/10 textures`;
  $("#stats").style.color = tris > 1500 ? "var(--red)" : "";
  const n = selEnts().length;
  if (n > 1) $("#stats").textContent += ` · ${n} selected`;
}

function projectPt(p) {
  const c = renderer.toCam(p);
  if (c[2] < NEAR_Z) return null;
  const s = renderer.project(c), k = overlay.width / W;
  return [s[0] * k, s[1] * k];
}
function line3(a, b, steps = 1) {
  let prev = null;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, p = projectPt([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
    if (p && prev) { octx.moveTo(prev[0], prev[1]); octx.lineTo(p[0], p[1]); }
    prev = p;
  }
}
function wireBox(lo, hi) {
  const [x0, y0, z0] = lo, [x1, y1, z1] = hi;
  const c = [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]];
  for (const [a, b] of [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]]) line3(c[a], c[b], 4);
}

function drawOverlay(csc) {
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const dpr = overlay.width / W;
  // grid on y = 0
  octx.lineWidth = 1;
  octx.strokeStyle = "rgba(255,255,255,0.10)";
  octx.beginPath();
  for (let i = -2048; i <= 2048; i += 128) { line3([i, 0, -2048], [i, 0, 2048], 24); line3([-2048, 0, i], [2048, 0, i], 24); }
  octx.stroke();
  octx.strokeStyle = "rgba(255,80,80,0.5)"; octx.beginPath(); line3([-2048, 0, 0], [2048, 0, 0], 24); octx.stroke();
  octx.strokeStyle = "rgba(80,140,255,0.5)"; octx.beginPath(); line3([0, 0, -2048], [0, 0, 2048], 24); octx.stroke();

  csc.ents.forEach((d, i) => {
    if (scene().entities[i].editorHidden) return;
    const sel = isSel(i);
    const box = (dx = 0, dy = 0, dz = 0) => wireBox([d.x + d.bx - d.hx + dx, d.y + d.by - d.hy + dy, d.z + d.bz - d.hz + dz], [d.x + d.bx + d.hx + dx, d.y + d.by + d.hy + dy, d.z + d.bz + d.hz + dz]);
    if (sel || d.mesh < 0) {
      octx.strokeStyle = sel ? "#ffd23a" : "#5ad1e0"; octx.lineWidth = sel ? 1.5 * dpr / 2 : 1;
      octx.beginPath(); box(); octx.stroke();
    }
    if ((d.behavior === B.PATROL || d.behavior === B.MOVER) && (d.p[0] || d.p[1] || d.p[2])) {
      octx.strokeStyle = sel ? "rgba(255,210,58,.8)" : "rgba(224,166,58,.45)"; octx.setLineDash([4, 4]);
      octx.beginPath(); line3([d.x, d.y, d.z], [d.x + d.p[0], d.y + d.p[1], d.z + d.p[2]], 8);
      if (sel) box(d.p[0], d.p[1], d.p[2]);
      octx.stroke(); octx.setLineDash([]);
    }
    if (d.behavior === B.TRIGGER) {
      const acts = csc.actions.slice(d.p[0], d.p[0] + d.p[1]);
      octx.strokeStyle = sel ? "rgba(190,160,255,.9)" : "rgba(154,122,255,.4)"; octx.setLineDash([3, 5]);
      octx.beginPath();
      for (const a of acts) {
        if (a.target >= 0 && a.target < csc.ents.length) { const t = csc.ents[a.target]; line3([d.x, d.y + d.by, d.z], [t.x, t.y + t.by, t.z], 8); }
        if (a.type === A.TELEPORT || a.type === A.CHECKPOINT) line3([d.x, d.y + d.by, d.z], [a.a, a.b, a.c], 8);
      }
      octx.stroke(); octx.setLineDash([]);
    }
    if (d.behavior === B.PLAYER) {
      const p = projectPt([d.x, d.y - 100, d.z]);
      if (p) { octx.fillStyle = "#4f8cff"; octx.font = `${6 * dpr}px monospace`; octx.textAlign = "center"; octx.fillText("PLAYER", p[0], p[1]); }
    }
  });
  // parent links
  octx.strokeStyle = "rgba(126,224,160,.55)"; octx.setLineDash([2, 3]); octx.beginPath();
  const ents = scene().entities;
  ents.forEach((e, i) => {
    const pi = parentIdx(ents, i);
    if (pi < 0 || e.editorHidden || (!isSel(i) && !isSel(pi))) return;
    line3(toEngine(ents[pi].pos), toEngine(e.pos), 6);
  });
  octx.stroke(); octx.setLineDash([]);
  drawGizmo();
}

// hud: { texts: [{x, y, s}], fade } in PS1 pixels (8x8 debug font)
function drawHUD(hud) {
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const k = overlay.width / W;
  octx.font = `bold ${8 * k}px ui-monospace, monospace`;
  octx.textAlign = "left"; octx.textBaseline = "top";
  octx.globalAlpha = 1 - Math.min(255, hud.fade || 0) / 255;
  for (const t of hud.texts) t.s.split("\n").forEach((l, i) => {
    octx.fillStyle = "#000"; octx.fillText(l, (t.x + 1) * k, (t.y + 1 + i * 8) * k);
    octx.fillStyle = "#e8e8e8"; octx.fillText(l, t.x * k, (t.y + i * 8) * k);
  });
  octx.globalAlpha = 1;
}

// ----------------------------------------------------------------- gizmos --
// Move / rotate / scale handles on the primary selected entity. Drawn on the
// overlay in engine space; hit-tested in internal (320x240) pixels.
const AX_COL = ["#ff5a5a", "#6fdc6f", "#5a8dff"];
const AX_DIR = [[1, 0, 0], [0, -1, 0], [0, 0, -1]];          // editor X / Y / Z in engine space
const RING0 = [[0, 1, 0], [1, 0, 0], [1, 0, 0]];             // a start vector perpendicular to each axis
const vadd = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
// The engine-space effect of adding `deg` to rot[axis] (editor degrees)
function rotE(axis, v, deg) {
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  if (axis === 0) return [v[0], v[1] * c - v[2] * s, v[1] * s + v[2] * c];
  if (axis === 1) return [v[0] * c - v[2] * s, v[1], v[0] * s + v[2] * c];
  return [v[0] * c + v[1] * s, -v[0] * s + v[1] * c, v[2]];
}
function ipt(p) { const q = projectPt(p); if (!q) return null; const k = overlay.width / W; return [q[0] / k, q[1] / k]; }
function segDist(x, y, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2)) : 0;
  return Math.hypot(x - a[0] - dx * t, y - a[1] - dy * t);
}
function gizmoFrame() {
  if (S.game || S.sel.kind !== "entity" || S.centerTab !== null) return null;
  const e = scene().entities[S.sel.idx];
  if (!e || e.locked) return null;
  const o = toEngine(e.pos), c = renderer.toCam(o);
  if (c[2] < NEAR_Z * 3) return null;
  return { e, o, L: c[2] * 36 / GEOM_SCREEN };   // about 36 PS1 pixels long on screen
}
function ringPts(g, a, step = 10) {
  const out = [];
  for (let d = 0; d <= 360; d += step) out.push([d, vadd(g.o, rotE(a, RING0[a], d), g.L)]);
  return out;
}
function gizmoHit(sx, sy) {
  const g = gizmoFrame();
  if (!g) return null;
  const o2 = ipt(g.o);
  if (!o2) return null;
  let best = null, bd = 5;
  for (let a = 0; a < 3; a++) {
    if (S.gizmo === "rotate") {
      const pts = ringPts(g, a);
      for (let k = 1; k < pts.length; k++) {
        const p1 = ipt(pts[k - 1][1]), p2 = ipt(pts[k][1]);
        if (!p1 || !p2) continue;
        const d = segDist(sx, sy, p1, p2);
        if (d < bd) { bd = d; best = { axis: a, deg0: pts[k - 1][0] + 5 }; }
      }
    } else {
      const t2 = ipt(vadd(g.o, AX_DIR[a], g.L * 1.15));
      if (!t2) continue;
      const d = segDist(sx, sy, o2, t2);
      if (d < bd) { bd = d; best = { axis: a }; }
    }
  }
  return best;
}
function startGizmoDrag(hit, sx, sy) {
  const g = gizmoFrame(), o2 = ipt(g.o);
  const sel = selEnts(), group = S.gizmo === "rotate" && hit.axis === 1 || S.gizmo === "move" ? withChildren(sel) : sel;
  const d = { mode: "gizmo", kind: S.gizmo, axis: hit.axis, sx, sy, moved: false, snap0: snapshot(), L: g.L,
    starts: group.map(i => { const e = scene().entities[i]; return [i, e.pos.slice(), (e.rot || [0, 0, 0]).slice(), e.scale ?? 1]; }),
    pivot: g.e.pos.slice() };
  if (S.gizmo === "rotate") {
    const p0 = vadd(g.o, rotE(hit.axis, RING0[hit.axis], hit.deg0), g.L), p1 = vadd(g.o, rotE(hit.axis, RING0[hit.axis], hit.deg0 + 1), g.L);
    const a = ipt(p0), b = ipt(p1);
    d.tan = a && b ? [b[0] - a[0], b[1] - a[1]] : [1, 0];      // screen pixels per degree
  } else {
    const t2 = ipt(vadd(g.o, AX_DIR[hit.axis], g.L));
    d.dir = [t2[0] - o2[0], t2[1] - o2[1]];                   // screen pixels per L world units
  }
  drag = d;
}
function gizmoDragMove(ev) {
  const [sx, sy] = mouseToInternal(ev), d = drag;
  const mx = sx - d.sx, my = sy - d.sy;
  if (!d.moved && Math.hypot(mx, my) < 1) return;
  d.moved = true;
  const ents = scene().entities;
  if (d.kind === "move" || d.kind === "scale") {
    const l2 = d.dir[0] * d.dir[0] + d.dir[1] * d.dir[1] || 1;
    const amount = (mx * d.dir[0] + my * d.dir[1]) / l2 * d.L;        // world units along the axis
    if (d.kind === "move") {
      const a = d.axis, start = d.pivot[a];
      const delta = snapV(start + amount) - start;
      for (const [i, pos] of d.starts) { const p = pos.slice(); p[a] += delta; ents[i].pos = p; }
    } else {
      const f = Math.max(0.05, 1 + amount / d.L);
      for (const [i, , , sc] of d.starts) {
        let v = Math.max(0.05, Math.min(7.9, sc * f));
        if (!ev.shiftKey) v = Math.round(v * 20) / 20;
        ents[i].scale = Math.round(v * 1000) / 1000;
      }
    }
  } else {
    const t2 = d.tan[0] * d.tan[0] + d.tan[1] * d.tan[1] || 1;
    let deg = (mx * d.tan[0] + my * d.tan[1]) / t2;
    deg = ev.shiftKey ? Math.round(deg) : Math.round(deg / 15) * 15;
    const a = d.axis, rr = deg * Math.PI / 180, cs = Math.cos(rr), sn = Math.sin(rr);
    for (const [i, pos, rot] of d.starts) {
      const r = rot.slice();
      r[a] = (((r[a] + deg) % 360) + 360) % 360;
      ents[i].rot = r;
      if (a === 1) {      // yaw turns the whole group around the pivot (as R does)
        const dx = pos[0] - d.pivot[0], dz = pos[2] - d.pivot[2];
        ents[i].pos = [Math.round(d.pivot[0] + dx * cs + dz * sn), pos[1], Math.round(d.pivot[2] - dx * sn + dz * cs)];
      }
    }
    d.deg = deg;
  }
  S.needsRender = true;
  renderInspector();
}
function drawGizmo() {
  const g = gizmoFrame();
  if (!g) return;
  const k = overlay.width / W, o2 = projectPt(g.o);
  if (!o2) return;
  const act = drag && drag.mode === "gizmo" ? drag.axis : -1, hov = S.gizmoHover ? S.gizmoHover.axis : -1;
  octx.save();
  octx.lineWidth = 1.6 * k;
  for (let a = 0; a < 3; a++) {
    const col = a === act || (act < 0 && a === hov) ? "#ffe066" : AX_COL[a];
    octx.strokeStyle = col; octx.fillStyle = col;
    if (S.gizmo === "rotate") {
      octx.beginPath();
      let first = true;
      for (const [, p] of ringPts(g, a, 6)) { const q = projectPt(p); if (!q) { first = true; continue; } first ? octx.moveTo(q[0], q[1]) : octx.lineTo(q[0], q[1]); first = false; }
      octx.stroke();
    } else {
      const t = projectPt(vadd(g.o, AX_DIR[a], g.L));
      if (!t) continue;
      octx.beginPath(); octx.moveTo(o2[0], o2[1]); octx.lineTo(t[0], t[1]); octx.stroke();
      const dx = t[0] - o2[0], dy = t[1] - o2[1], l = Math.hypot(dx, dy) || 1, ux = dx / l, uy = dy / l, s = 4 * k;
      octx.beginPath();
      if (S.gizmo === "move") {
        octx.moveTo(t[0] + ux * s * 1.6, t[1] + uy * s * 1.6);
        octx.lineTo(t[0] - uy * s * 0.8, t[1] + ux * s * 0.8);
        octx.lineTo(t[0] + uy * s * 0.8, t[1] - ux * s * 0.8);
      } else octx.rect(t[0] - s * 0.7, t[1] - s * 0.7, s * 1.4, s * 1.4);
      octx.fill();
    }
  }
  octx.fillStyle = "#fff"; octx.beginPath(); octx.arc(o2[0], o2[1], 1.6 * k, 0, Math.PI * 2); octx.fill();
  if (drag && drag.mode === "gizmo" && drag.moved) {
    const e = g.e, txt = drag.kind === "rotate" ? `${"XYZ"[drag.axis]} ${Math.round((e.rot || [0, 0, 0])[drag.axis])}° (${drag.deg >= 0 ? "+" : ""}${drag.deg}°)`
      : drag.kind === "scale" ? `scale ${e.scale}` : `${"XYZ"[drag.axis]} ${Math.round(e.pos[drag.axis])}`;
    octx.font = `${6 * k}px monospace`; octx.textAlign = "left"; octx.fillStyle = "#ffe066";
    octx.fillText(txt, o2[0] + 8 * k, o2[1] - 8 * k);
  }
  octx.restore();
}
// for automated UI tests
window.__psxforgeDebug = { S, select, gizmoFrame, ipt, AX_DIR, RING0, vadd, rotE };
function setGizmo(mode) {
  S.gizmo = mode; localStorage.setItem("psxforge.gizmo", mode);
  $$("#gizmoBar button").forEach(b => b.classList.toggle("on", b.dataset.g === mode));
  S.needsRender = true;
}

// ------------------------------------------------------------------- input --
let drag = null;
$("#viewportWrap").addEventListener("contextmenu", e => e.preventDefault());
$("#viewportWrap").addEventListener("mousedown", ev => {
  if (S.game) return;
  const [sx, sy] = mouseToInternal(ev);
  if (ev.button === 2 || (ev.button === 0 && ev.altKey)) drag = { mode: "orbit", x: ev.clientX, y: ev.clientY };
  else if (ev.button === 1) { drag = { mode: "pan", x: ev.clientX, y: ev.clientY }; ev.preventDefault(); }
  else if (ev.button === 0) {
    const gh = !ev.ctrlKey && !ev.metaKey && !ev.shiftKey ? gizmoHit(sx, sy) : null;
    if (gh) { startGizmoDrag(gh, sx, sy); S.needsRender = true; return; }
    let hit = renderer.pick(sx, sy);
    if (hit < 0) hit = pickBoxes(sx, sy);
    if (hit >= 0 && scene().entities[hit]?.locked) hit = -1;
    if (hit >= 0 && (ev.ctrlKey || ev.metaKey)) { select("entity", hit, true); return; }
    if (hit >= 0) {
      if (!isSel(hit)) select("entity", hit);
      else if (S.sel.idx !== hit) { S.multi.add(S.sel.idx); S.multi.delete(hit); S.sel.idx = hit; refreshUI(); }
      const e = scene().entities[hit], ep = toEngine(e.pos);
      const ray = renderer.ray(sx, sy), hp = rayPlaneY(ray, ep[1]);
      const starts = withChildren(selEnts()).map(i => [i, scene().entities[i].pos.slice()]);
      drag = { mode: "move", idx: hit, start: e.pos.slice(), starts, hp, planeY: ep[1], x: ev.clientX, y: ev.clientY, moved: false, snap0: snapshot() };
    } else { if (!(ev.ctrlKey || ev.metaKey)) select("scene", -1); drag = { mode: "orbit", x: ev.clientX, y: ev.clientY }; }
  }
});
window.addEventListener("mousemove", ev => {
  if (drag && drag.mode === "gizmo") return gizmoDragMove(ev);
  if (!drag) {
    if (S.game || !S.project || !$("#viewportWrap").contains(ev.target)) return;
    const [sx, sy] = mouseToInternal(ev), h = gizmoHit(sx, sy);
    if ((h && h.axis) !== (S.gizmoHover && S.gizmoHover.axis)) { S.gizmoHover = h; S.needsRender = true; }
    $("#viewportWrap").style.cursor = h ? "pointer" : "";
    return;
  }
  const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
  if (drag.mode === "orbit") {
    S.cam.yaw += dx * 0.008; S.cam.pitch = Math.max(-1.2, Math.min(1.45, S.cam.pitch + dy * 0.008));
    drag.x = ev.clientX; drag.y = ev.clientY;
  } else if (drag.mode === "pan") {
    const k = S.cam.dist / GEOM_SCREEN * W / renderer.canvas.getBoundingClientRect().width, v = renderer.view;
    for (let i = 0; i < 3; i++) S.cam.target[i] -= v[0][i] * dx * k + v[1][i] * dy * k;
    drag.x = ev.clientX; drag.y = ev.clientY;
  } else if (drag.mode === "move") {
    if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
    if (!drag.moved) return;
    // Snap the dragged (primary) entity, then move the rest by the same amount.
    let np = drag.start;
    if (ev.shiftKey) {
      const k = Math.hypot(...renderer.toCam(toEngine(drag.start))) / GEOM_SCREEN * W / renderer.canvas.getBoundingClientRect().width;
      np = [drag.start[0], snapV(drag.start[1] - dy * k), drag.start[2]];
    } else {
      const [sx, sy] = mouseToInternal(ev), hp = rayPlaneY(renderer.ray(sx, sy), drag.planeY);
      if (hp && drag.hp) {
        const d = fromEngine([hp[0] - drag.hp[0], 0, hp[2] - drag.hp[2]]);
        np = [snapV(drag.start[0] + d[0]), drag.start[1], snapV(drag.start[2] + d[2])];
      }
    }
    const delta = [0, 1, 2].map(k => np[k] - drag.start[k]);
    for (const [i, st] of drag.starts) scene().entities[i].pos = st.map((v, k) => v + delta[k]);
    S.needsRender = true;
    renderInspector();
    return;
  }
  S.needsRender = true;
});
window.addEventListener("mouseup", () => {
  if (drag && (drag.mode === "move" || drag.mode === "gizmo") && drag.moved) {
    S.undo.push(drag.snap0); S.redo.length = 0; S.dirty = true; updateTitle(); scheduleAutosave();
  }
  if (drag && drag.mode === "gizmo") S.needsRender = true;
  drag = null;
});
$("#viewportWrap").addEventListener("wheel", ev => {
  if (S.game) return;
  ev.preventDefault();
  S.cam.dist = Math.max(80, Math.min(12000, S.cam.dist * Math.exp(ev.deltaY * 0.0012)));
  S.needsRender = true;
}, { passive: false });

function rayPlaneY(ray, y) {
  if (Math.abs(ray.d[1]) < 1e-6) return null;
  const t = (y - ray.o[1]) / ray.d[1];
  if (t <= 0) return null;
  return [ray.o[0] + ray.d[0] * t, y, ray.o[2] + ray.d[2] * t];
}
// Select mesh-less entities by clicking inside their projected box.
function pickBoxes(sx, sy) {
  const csc = compileScene(scene(), S.project.meshes, [], 1, [], false);
  let best = -1, bz = 1e9;
  csc.ents.forEach((d, i) => {
    if (d.mesh >= 0) return;
    const c = renderer.toCam([d.x + d.bx, d.y + d.by, d.z + d.bz]);
    if (c[2] < NEAR_Z) return;
    const p = renderer.project(c), r = Math.max(d.hx, d.hy, d.hz) * GEOM_SCREEN / c[2];
    if (Math.abs(p[0] - sx) < r && Math.abs(p[1] - sy) < r && c[2] < bz) { bz = c[2]; best = i; }
  });
  return best;
}

window.addEventListener("keydown", ev => {
  const typing = ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName);
  if (S.game) {
    if (dbgKey(ev)) return;
    S.keys[ev.code] = true;
    if (ev.code === "Escape") stopPlay();
    if (!typing) ev.preventDefault();
    return;
  }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") { ev.preventDefault(); saveProject(); return; }
  if (typing && ev.key === "Escape") {
    if (document.activeElement.id === "entityFilter") { document.activeElement.value = ""; refreshUI(); }
    document.activeElement.blur(); return;
  }
  if (typing) return;
  if (!$("#modal").hidden) { if (ev.key === "Escape") closeModal(); return; }
  const ctrl = ev.ctrlKey || ev.metaKey, key = ev.key.toLowerCase();
  if (ctrl && key === "z") { ev.preventDefault(); ev.shiftKey ? redo() : undo(); }
  else if (ctrl && key === "y") { ev.preventDefault(); redo(); }
  else if (ctrl && key === "d") { ev.preventDefault(); duplicateEntity(); }
  else if (ctrl && key === "c") { ev.preventDefault(); copySelection(); }
  else if (ctrl && key === "x") { ev.preventDefault(); if (copySelection()) deleteSelected(); }
  else if (ctrl && key === "v") { ev.preventDefault(); pasteClipboard(); }
  else if (ctrl && key === "a") { ev.preventDefault(); selectAll(); }
  else if (ctrl) return;
  else if (ev.key === "Delete" || ev.key === "Backspace") deleteSelected();
  else if (ev.key === "Escape") select("scene", -1);
  else if (key === "f") focusSelected();
  else if (key === "w") setGizmo("move");
  else if (key === "e") setGizmo("rotate");
  else if (key === "t") setGizmo("scale");
  else if (key === "p") ev.shiftKey ? playFromHere() : startPlay();
  else if (key === "r") rotateSelection(ev.shiftKey ? -90 : 90);
  else if (key === "h") ev.altKey ? unhideAll() : toggleFlag("editorHidden");
  else if (key === "l") toggleFlag("locked");
  else if (ev.key === "End") dropToFloor();
  else if (ev.key === "Home") frameScene();
  else if (ev.key === "?" || (ev.key === "/" && ev.shiftKey)) showHelp();
  else if (["1", "3", "7"].includes(ev.key)) viewPreset(ev.key, ev.ctrlKey);
  else if (ev.key.startsWith("Arrow") || ev.key === "PageUp" || ev.key === "PageDown") { ev.preventDefault(); nudge(ev.key, ev.shiftKey ? 4 : 1); }
});
window.addEventListener("keyup", ev => { S.keys[ev.code] = false; });

// ---------------------------------------------------------------- play mode --
function padFrom(gp, inp) {
  if (!gp) return;
  const b = i => gp.buttons[i] && gp.buttons[i].pressed;
  inp.cross ||= b(0); inp.circle ||= b(1); inp.square ||= b(2); inp.triangle ||= b(3);
  inp.start ||= b(9); inp.select ||= b(8); inp.l1 ||= b(4); inp.r1 ||= b(5); inp.l2 ||= b(6); inp.r2 ||= b(7);
  inp.up ||= b(12); inp.down ||= b(13); inp.left ||= b(14); inp.right ||= b(15);
  const ax = Math.round((gp.axes[0] || 0) * 127), ay = Math.round((gp.axes[1] || 0) * 127);
  if (Math.abs(ax) > 40) inp.stickX = ax;
  if (Math.abs(ay) > 40) inp.stickY = ay;
}
function hasPlayer2() { return (S.project?.scenes || []).some(s => s.entities.some(e => e.behavior === "player2")); }
// With a Player 2 in the project the keyboard is split: P1 on WASD + Space/J/K/U/I,
// P2 on the arrow keys + Right Shift / Numpad 0 (X), Enter on the numpad (O), Slash (square), Period (triangle).
// Gamepads: the first connected pad is P1, the second is P2.
function readInput() {
  const k = S.keys, two = hasPlayer2();
  const inp = {
    left: k.KeyA || (!two && k.ArrowLeft), right: k.KeyD || (!two && k.ArrowRight),
    up: k.KeyW || (!two && k.ArrowUp), down: k.KeyS || (!two && k.ArrowDown),
    cross: k.Space || k.KeyJ, circle: k.KeyK, square: k.KeyU, triangle: k.KeyI, select: k.Backspace || k.Tab,
    start: k.Enter, l1: k.KeyQ, r1: k.KeyE, l2: k.KeyZ, r2: k.KeyC, stickX: 0, stickY: 0,
  };
  const pads = navigator.getGamepads ? [...navigator.getGamepads()].filter(Boolean) : [];
  padFrom(pads[0], inp);
  if (two) {
    const p2 = {
      left: k.ArrowLeft, right: k.ArrowRight, up: k.ArrowUp, down: k.ArrowDown,
      cross: k.ShiftRight || k.Numpad0, circle: k.NumpadEnter, square: k.Slash, triangle: k.Period,
      start: false, select: false, l1: false, r1: false, l2: false, r2: false, stickX: 0, stickY: 0,
    };
    padFrom(pads[1], p2);
    for (const key in p2) if (typeof p2[key] !== "number") p2[key] = !!p2[key];
    inp.p2 = p2;
  }
  for (const key in inp) if (typeof inp[key] !== "number" && key !== "p2") inp[key] = !!inp[key];
  return inp;
}

function compiledScenes(scripts = []) {
  const { sounds } = resolveSounds(S.project);
  return S.project.scenes.map(s => compileScene(s, S.project.meshes, sounds, S.project.scenes.length, scripts, true, S.project.anims || []));
}
async function startPlay(fromTitle = false, spawn = null) {
  if (S.starting) return;
  let compiled = [];
  if ((S.project.scripts || []).length) {
    S.starting = true;
    try { compiled = await compileProject(); }
    catch (e) { toast("Couldn't compile the scripts: " + e.message, 4000); return; }
    finally { S.starting = false; }
    refreshScriptViews();
    const bad = compiled.find(r => !r.ok);
    if (bad) {
      openScript(bad.name, bad.errors[0]?.line);
      toast(`Script "${bad.name}" has errors. Fix them to play.`, 3500);
      return;
    }
  }
  if (S.centerTab !== null) showCenter(null);
  ensureCompiled();
  const scenes = compiledScenes(compiled);
  const { sounds } = resolveSounds(S.project);
  if (S.audio) S.audio.stop();
  S.audio = new AudioPlayer(sounds, { cdUrl: cdAudioUrl });
  S.audio.muted = localStorage.getItem("psxforge.mute") === "1";
  consoleClear(); S.printedThisRun = false;
  if (compiled.length) consoleLog(`▶ Play (${compiled.length} script${compiled.length > 1 ? "s" : ""})`, "info");
  S.game = new Game(S.project, scenes, fromTitle ? 0 : S.scene, !fromTitle,
    { audio: S.audio, sfx: sfxIndices(S.project), titleMusic: soundIndex(sounds, S.project.titleMusic),
      scripts: compiled.map(r => prepareScript(r, r.name)), log: consoleLog, storage: cardStorage(), dbg: dbgRecorder() });
  S.dbgPaused = null; S.lastHud = null;
  if (spawn && S.game.player >= 0) {
    S.game.px = spawn[0] << 8; S.game.py = spawn[1] << 8; S.game.pz = spawn[2] << 8;
    S.game.camYaw = Math.round(-S.cam.yaw * 4096 / (2 * Math.PI)) & 4095;
    S.game.snapCamera();
  }
  S.keys = {};
  renderer.accurate = true;
  $("#playBanner").textContent = hasPlayer2()
    ? "PLAY MODE — P1: WASD move · Space ✕ · K ○ · U □ · I △ · Q/E L1/R1  |  P2: Arrows move · R-Shift/Num0 ✕ · NumEnter ○ · / □ · . △  |  Enter start · Esc stop"
    : "PLAY MODE — Arrows/WASD move · Space ✕ · K ○ · U □ · I △ · Q/E L1/R1 · Z/C L2/R2 · Enter start · Esc stop";
  $("#playBanner").hidden = false; $("#gizmoBar").hidden = true;
  $("#btnPlay").textContent = "■ Stop";
  document.activeElement.blur();
  S.lastT = performance.now(); S.acc = 0;
  refreshDebug();
  dbgFrameEnd();   // a breakpoint in _ready
}
// Play mode's memory card: one save per project in localStorage.
function cardStorage() {
  const key = "psxforge.save." + (S.name || "untitled");
  return {
    load() { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
    save(rec) { try { localStorage.setItem(key, JSON.stringify(rec)); return true; } catch { return false; } },
    clear() { localStorage.removeItem(key); },
    exists() { return localStorage.getItem(key) !== null; },
  };
}

function stopPlay() {
  S.game = null;
  S.dbgPaused = null; S.dbgStep = null;
  if (codeEd) codeEd.ta.readOnly = false;
  markDebugLines(); refreshDebug();
  if (S.audio) { S.audio.stop(); S.audio = null; }
  $("#playBanner").hidden = true; $("#gizmoBar").hidden = false;
  $("#btnPlay").textContent = "▶ Play";
  S.needsRender = true;
}

function loop(t) {
  if (S.game && S.dbgPaused) {
    // paused in the debugger: keep showing the frame it stopped in
    if (S.needsRender && S.lastHud && !$("#viewportWrap").hidden) { S.needsRender = false; S.game.render(renderer, S.meshC, S.texC); drawHUD(S.lastHud); }
  } else if (S.game) {
    S.acc += Math.min(100, t - S.lastT); S.lastT = t;
    let hud = null;
    while (S.acc >= 1000 / 60) {
      dbgFrameStart();
      hud = S.game.step(readInput()); S.acc -= 1000 / 60;
      S.lastHud = hud;
      if (dbgFrameEnd()) { S.acc = 0; break; }
    }
    if (hud) {
      S.game.render(renderer, S.meshC, S.texC); drawHUD(hud);
      // script cost readout (averaged over half a second)
      S.perfOps = (S.perfOps || 0) + S.game.vmOpsLast; S.perfN = (S.perfN || 0) + 1;
      if (S.perfN >= 30) {
        const avg = Math.round(S.perfOps / S.perfN), pct = scriptLoadPct(avg);
        $("#stats").textContent = (S.project.scripts || []).length ? `Scripts: ${avg} ops/frame ≈ ${pct}% of the PS1's CPU time` : "";
        $("#stats").style.color = pct > 50 ? "var(--red)" : pct > 25 ? "var(--accent2)" : "";
        S.perfOps = 0; S.perfN = 0;
      }
    }
  } else if (S.animPrev?.playing && S.project) {
    const ap = S.animPrev, n = Math.floor((t - ap.last) / (1000 / 60));
    if (n > 0) {
      ap.last += n * 1000 / 60; ap.at = (ap.at + n) % (ap.span + 1);
      const sl = $("#animScrub"), lb = $("#animFrame");
      if (sl) sl.value = ap.at;
      if (lb) lb.textContent = ap.at;
    }
    renderEditor(); S.needsRender = false;
  } else if (S.needsRender && S.project) {
    S.needsRender = false;
    renderEditor();
  }
  requestAnimationFrame(loop);
}

// --------------------------------------------------------------- entities --
function meshIndexByName(name, factory) {
  let i = S.project.meshes.findIndex(m => m.name === name);
  if (i < 0) { S.project.meshes.push(factory()); i = S.project.meshes.length - 1; S.assetsVersion++; }
  return i;
}
const ADD = {
  "Player": ["player", "Hero"], "Player 2": ["player2", "Hero 2"], "Ground": ["static", "Ground"], "Block": ["static", "Cube"], "Platform": ["static", "Platform"],
  "Moving platform": ["mover", "Platform"], "Gem": ["collect", "Gem"], "Enemy": ["patrol", "Sphere"],
  "Spikes": ["hazard", "Spikes"], "Goal": ["goal", "Goal Flag"], "Decoration": ["spinner", "Cone"],
  "Ramp": ["static", "Ramp"], "Pillar": ["static", "Pillar"], "Pushable box": ["static", "Crate"],
  "Coin": ["coin", "Coin"], "Checkpoint": ["checkpoint", "Checkpoint"], "Spring": ["spring", "Spring"],
  "Key": ["key", "Key"], "Door": ["door", "Door"], "Chaser": ["chaser", "Enemy"],
  "Falling block": ["falling", "Platform"], "Switch": ["trigger", "Switch"], "Trigger zone": ["trigger", null],
  "Character (player)": ["player", null], "Character (enemy)": ["chaser", null],
};
function addRig(beh) {
  mutate(() => {
    const t = S.cam.target, pos = fromEngine([snapV(t[0]), 0, snapV(t[2])]);
    const used = new Set(allEntities().map(x => x.name));
    let name = beh === "player" ? "Hero" : "Grunt";
    for (let n = 2; used.has(name) || used.has(`${name} body`); n++) name = `${beh === "player" ? "Hero" : "Grunt"} ${n}`;
    const ents = addCharacter(S.project, name, pos, beh, beh === "player" ? [60, 110, 230] : [200, 60, 70]);
    if (beh === "chaser") ents[0].stompable = true;
    scene().entities.push(...ents);
    S.sel = { kind: "entity", idx: scene().entities.length - ents.length }; S.multi.clear();
  }, { assets: true });
  toast("Character added: the root object moves, the body parts animate with it");
}
function addEntity(label) {
  const [beh, meshName] = ADD[label];
  if (beh === "player") {
    const i = scene().entities.findIndex(e => e.behavior === "player");
    if (i >= 0) { select("entity", i); focusSelected(); return toast("This scene already has a player"); }
  }
  if (beh === "player2") {
    const i = scene().entities.findIndex(e => e.behavior === "player2");
    if (i >= 0) { select("entity", i); focusSelected(); return toast("This scene already has a Player 2"); }
    if (!scene().entities.some(e => e.behavior === "player")) return toast("Add a Player first: Player 2 joins the main player");
  }
  if (label.startsWith("Character")) return addRig(beh);
  mutate(() => {
    const mi = meshName ? meshIndexByName(meshName, PRIMITIVES[meshName]) : -1;
    const t = S.cam.target;
    const pos = fromEngine([snapV(t[0]), 0, snapV(t[2])]);
    pos[1] = { collect: 60, patrol: 40, coin: 40, key: 40 }[beh] ?? (label === "Falling block" ? 128 : 0);
    const taken = scene().entities.some(e => e.name === label);
    const ent = newEntity(taken ? uniqueName(label) : label, mi, beh, pos);
    if (beh === "player2") { const pl = scene().entities.find(e => e.behavior === "player"); ent.pos = [pl.pos[0] + 96, pl.pos[1], pl.pos[2]]; }
    if (["player", "player2", "chaser", "patrol"].includes(beh)) ent.shadow = true;
    if (beh === "chaser" || beh === "patrol") ent.stompable = beh === "chaser";
    if (label === "Switch") Object.assign(ent.params, { pressX: true, once: false });
    if (label === "Ramp") ent.slope = true;
    if (label === "Pushable box") { ent.pushable = true; ent.shadow = true; }
    if (beh === "trigger") ent.actions = [{ type: "message", text: label === "Switch" ? "CLICK!" : "HELLO!" }];
    scene().entities.push(ent);
    S.sel = { kind: "entity", idx: scene().entities.length - 1 }; S.multi.clear();
  }, { assets: true });
}
function duplicateEntity() {
  const sel = selEnts();
  if (!sel.length) return;
  mutate(() => {
    const ents = scene().entities, first = ents.length;
    for (const i of sel) {
      const e = JSON.parse(JSON.stringify(ents[i]));
      e.pos[0] += Math.max(16, snapSize() * 4); e.name = uniqueName(e.name);
      ents.push(e);
    }
    relinkCopies(sel.map(i => ents[i].name), ents.slice(first));
    retagCopies(ents.slice(first));
    S.sel = { kind: "entity", idx: first }; S.multi = new Set(sel.map((_, k) => first + k).slice(1));
  });
}
function uniqueName(name) {
  const base = name.replace(/ \d+$/, ""), names = new Set(scene().entities.map(e => e.name));
  for (let n = 2; ; n++) if (!names.has(`${base} ${n}`)) return `${base} ${n}`;
}
function deleteSelected() {
  const { kind, idx } = S.sel;
  if (kind === "entity") mutate(() => {
    const ents = scene().entities, gone = new Set(selEnts());
    // children of deleted objects move up to the nearest surviving ancestor
    ents.forEach((x, i) => {
      if (gone.has(i)) return;
      let pi = parentIdx(ents, i), guard = 0;
      while (pi >= 0 && gone.has(pi) && guard++ <= MAX_DEPTH) pi = parentIdx(ents, pi);
      if (pi !== parentIdx(ents, i)) { if (pi >= 0) x.parent = ents[pi].name; else delete x.parent; }
    });
    for (const i of selEnts().sort((a, b) => b - a)) scene().entities.splice(i, 1);
    S.sel = { kind: "scene", idx: -1 }; S.multi.clear();
  });
  else if (kind === "mesh") deleteMesh(idx);
  else if (kind === "texture") deleteTexture(idx);
  else if (kind === "anim") deleteAnim(idx);
}
function allEntities() { return [...S.project.scenes.flatMap(s => s.entities), ...(S.project.prefabs || []).flatMap(p => p.entities)]; }
function deleteAnim(i) {
  const name = S.project.anims[i].name, users = allEntities().filter(e => e.anim === name || (e.behavior === "part" && ["idle", "move", "air"].some(k => e.params?.[k] === name)));
  if (users.length && !confirm(`${users.length} object(s) use "${name}". Delete it?`)) return;
  mutate(() => {
    S.project.anims.splice(i, 1);
    for (const e of users) {
      if (e.anim === name) { delete e.anim; delete e.animStopped; }
      for (const k of ["idle", "move", "air"]) if (e.params?.[k] === name) e.params[k] = "";
    }
    S.sel = { kind: "scene", idx: -1 };
  });
}
function newAnim(forEnt = null) {
  const p = S.project, names = new Set((p.anims || []).map(a => a.name));
  let name = "Anim"; for (let n = 1; names.has(name); n++) name = `Anim ${n}`;
  mutate(() => {
    (p.anims || (p.anims = [])).push({ name, mode: "loop", smooth: true,
      keys: [{ t: 0, pos: [0, 0, 0], rot: [0, 0, 0], scale: 1 }, { t: 60, pos: [0, 32, 0], rot: [0, 0, 0], scale: 1 }, { t: 120, pos: [0, 0, 0], rot: [0, 0, 0], scale: 1 }] });
    if (forEnt) forEnt.anim = name;
    else S.sel = { kind: "anim", idx: p.anims.length - 1 };
  });
}
// Entity inspector: pick a clip, preview it on the object, scrub the timeline.
function animSection(e, idx) {
  const anims = S.project.anims || [];
  const opts = [["", "(none)"], ...anims.map(a => [a.name, a.name]), ["__new", "+ New animation…"]];
  const out = [field("Animation", el("select", { onchange: ev => {
    const v = ev.target.value;
    if (v === "__new") newAnim(e);
    else mutate(() => { if (v) e.anim = v; else { delete e.anim; delete e.animStopped; } });
  } }, opts.map(([v, l]) => el("option", { value: v, selected: v === (e.anim || "") }, l))))];
  const ai = anims.findIndex(a => a.name === e.anim);
  if (ai < 0) return out;
  const clip = compileAnims({ anims: [anims[ai]] })[0], span = clip.mode === 2 ? 2 * clip.length : clip.length;
  const prev = S.animPrev && S.animPrev.ent === idx ? S.animPrev : null;
  const lbl = el("span", { class: "tag", id: "animFrame" }, `${prev ? prev.at : 0}`);
  const scrub = el("input", { type: "range", id: "animScrub", min: 0, max: span, value: prev ? prev.at : 0, oninput: ev => {
    S.animPrev = { ent: idx, at: +ev.target.value, playing: false, span };
    lbl.textContent = ev.target.value; S.needsRender = true;
  } });
  const playing = prev && prev.playing;
  out.push(
    field("Starts stopped", checkIn(e.animStopped, v => e.animStopped = v)),
    field("Timeline", el("div", { class: "scrub" }, scrub, lbl)),
    el("div", { class: "row" },
      el("button", { onclick: () => { if (playing) animPreviewStop(); else S.animPrev = { ent: idx, at: 0, playing: true, span, last: performance.now() }; renderInspector(); } }, playing ? "■ Stop preview" : "▶ Preview"),
      el("button", { onclick: () => { animPreviewStop(); select("anim", ai); } }, "Edit keys")),
    el("div", { class: "help" }, (e.animStopped ? "Waits for play_anim() in a script or a trigger's Animate action. " : "Plays from the start of the stage. ") +
      "The clip's moves are added on top of the behaviour and scripts; collision boxes don't scale."));
  return out;
}

// Animation clip inspector: settings and a keyframe table.
function animInspector(ins, idx) {
  const p = S.project, a = p.anims[idx], keys = a.keys || (a.keys = []);
  const users = allEntities().filter(e => e.anim === a.name || (e.behavior === "part" && ["idle", "move", "air"].some(k => e.params?.[k] === a.name))).length;
  const rename = v => {
    v = v.trim();
    if (!v || v === a.name) return;
    if (p.anims.some((x, j) => j !== idx && x.name === v)) return toast("Another animation has that name");
    for (const e of allEntities()) {
      if (e.anim === a.name) e.anim = v;
      if (e.behavior === "part") for (const k of ["idle", "move", "air"]) if (e.params?.[k] === a.name) e.params[k] = v;
    }
    a.name = v;
  };
  const sorted = keys.slice().sort((x, y) => (x.t || 0) - (y.t || 0));
  const { length } = animKeys(a);
  ins.append(
    el("h3", {}, a.name, el("small", {}, "animation")),
    field("Name", textIn(a.name, rename)),
    field("Playback", selectIn([["loop", "Loop"], ["once", "Once"], ["pingpong", "Ping-pong"]], a.mode || "loop", v => a.mode = v)),
    field("Smooth", checkIn(a.smooth, v => a.smooth = v)),
    field("Length (frames)", numIn(a.length || 0, v => { v = Math.max(0, Math.trunc(v)); if (v) a.length = v; else delete a.length; })),
    el("div", { class: "help" }, `${length} frames = ${(length / 60).toFixed(2)} s at 60 fps. Length 0 means "until the last key". ` +
      "Each key moves, turns and scales the object relative to where it is placed (editor axes, Y up)."),
    ...sorted.map(k => el("div", { class: "keycard" },
      el("div", { class: "keyhead" }, "◆ Key at frame ",
        el("input", { type: "number", value: k.t || 0, min: 0, step: 5, onchange: ev => mutate(() => k.t = Math.max(0, Math.min(65535, Math.trunc(+ev.target.value) || 0))) }),
        el("span", { class: "tag" }, `${((k.t || 0) / 60).toFixed(2)}s`),
        el("button", { class: "small", title: "Delete key", onclick: () => mutate(() => keys.splice(keys.indexOf(k), 1)) }, "✕")),
      field("Move", vecIn(k.pos || [0, 0, 0], v => k.pos = v, 8)),
      field("Turn °", vecIn(k.rot || [0, 0, 0], v => k.rot = v, 15)),
      field("Scale", numIn(k.scale ?? 1, v => k.scale = Math.max(0, Math.min(7.9, v)), 0.1)))),
    el("div", { class: "row" },
      el("button", { onclick: () => mutate(() => { const last = sorted[sorted.length - 1] || { t: 0 }; keys.push({ ...JSON.parse(JSON.stringify(last)), t: (last.t || 0) + 30 }); }) }, "+ Add key"),
      el("button", { onclick: () => mutate(() => { const c = JSON.parse(JSON.stringify(a)); c.name = a.name + " copy"; p.anims.push(c); S.sel = { kind: "anim", idx: p.anims.length - 1 }; }) }, "Duplicate"),
      el("button", { class: "danger", onclick: () => deleteAnim(idx) }, "Delete")),
    el("div", { class: "help" }, `Used by ${users} object${users === 1 ? "" : "s"}. Pick it in an object's Animation field, then use ▶ Preview there to watch it in the viewport. ` +
      "Scripts: play_anim(obj), stop_anim(obj), anim_playing(obj). Triggers: the Animate action."),
  );
}

// Editor preview of an object's animation (doesn't change the project).
function animPreviewStop() { if (S.animPrev) { S.animPrev = null; S.needsRender = true; } }
function deleteMesh(i) {
  const users = S.project.scenes.reduce((a, s) => a + s.entities.filter(e => e.mesh === i).length, 0);
  if (users && !confirm(`${users} entities use this mesh; they'll become invisible. Delete?`)) return;
  mutate(() => {
    S.project.meshes.splice(i, 1);
    for (const e of [...S.project.scenes.flatMap(s => s.entities), ...(S.project.prefabs || []).flatMap(p => p.entities)]) e.mesh = e.mesh === i ? -1 : e.mesh > i ? e.mesh - 1 : e.mesh;
    S.sel = { kind: "scene", idx: -1 };
  }, { assets: true });
}
function deleteTexture(i) {
  mutate(() => {
    S.project.textures.splice(i, 1);
    for (const m of S.project.meshes) m.texture = m.texture === i ? -1 : m.texture > i ? m.texture - 1 : m.texture;
    S.sel = { kind: "scene", idx: -1 };
  }, { assets: true });
}

function select(kind, idx, additive = false, range = false) {
  if (kind === "entity" && S.sel.kind === "entity" && range) {
    const [a, b] = [Math.min(S.sel.idx, idx), Math.max(S.sel.idx, idx)];
    for (let i = a; i <= b; i++) if (i !== idx) S.multi.add(i);
    S.multi.delete(idx); S.sel.idx = idx;
  } else if (kind === "entity" && S.sel.kind === "entity" && additive) {
    if (idx === S.sel.idx) {                       // toggle primary off
      const rest = [...S.multi];
      if (rest.length) { S.sel.idx = rest[0]; S.multi.delete(rest[0]); }
      else { S.sel = { kind: "scene", idx: -1 }; }
    } else if (S.multi.has(idx)) S.multi.delete(idx);
    else { S.multi.add(S.sel.idx); S.sel.idx = idx; }
  } else { S.sel = { kind, idx }; S.multi = new Set(); }
  S.needsRender = true;
  refreshUI();
}
function selectAll() {
  const ids = scene().entities.map((e, i) => i).filter(i => !scene().entities[i].locked && !scene().entities[i].editorHidden);
  if (!ids.length) return;
  S.sel = { kind: "entity", idx: ids[0] }; S.multi = new Set(ids.slice(1));
  S.needsRender = true; refreshUI();
}

// -------------------------------------------------------------- side panels --
function refreshUI() {
  if (!S.project) return;
  fixSelection();
  const ss = $("#sceneSelect");
  ss.innerHTML = "";
  S.project.scenes.forEach((s, i) => ss.append(el("option", { value: i, selected: i === S.scene }, `${i + 1}. ${s.name}`)));

  renderEntityTree();
  updateProblems();

  const ml = $("#meshList");
  ml.innerHTML = "";
  ensureCompiled();
  S.project.meshes.forEach((m, i) => {
    ml.append(el("li", { class: S.sel.kind === "mesh" && S.sel.idx === i ? "sel" : "", onclick: () => select("mesh", i) },
      el("span", { class: "dot", style: `background:${hex(m.color)}` }), m.name, el("span", { class: "tag" }, `${S.meshC[i]?.tris ?? 0} tris`)));
  });
  const tl = $("#textureList");
  tl.innerHTML = "";
  S.project.textures.forEach((t, i) => {
    tl.append(el("li", { class: S.sel.kind === "texture" && S.sel.idx === i ? "sel" : "", onclick: () => select("texture", i) },
      textureToCanvas(t), t.name, el("span", { class: "tag" }, `${t.w}×${t.h}`)));
  });
  const al = $("#animList");
  al.innerHTML = "";
  (S.project.anims || []).forEach((a, i) => {
    al.append(el("li", { class: S.sel.kind === "anim" && S.sel.idx === i ? "sel" : "", onclick: () => select("anim", i) },
      "🎞 ", a.name, el("span", { class: "tag" }, `${(a.keys || []).length} keys · ${(animKeys(a).length / 60).toFixed(1)}s`)));
  });
  renderSoundList();
  renderPrefabList();
  renderInspector();
  renderScriptList(); renderCenterTabs();
  if (S.centerTab !== null) updateScriptPane();
  if ((S.project.scripts || []).some(sc => S.scriptRes.get(sc.name)?.src !== sc.source)) scheduleScriptCompile(150);
}

// Inspector field helpers
function field(label, input) { return el("div", { class: "field" }, el("span", {}, label), input); }
function textIn(val, set) { return el("input", { type: "text", value: val ?? "", onchange: ev => mutate(() => set(ev.target.value)) }); }
function numIn(val, set, step = 1) { return el("input", { type: "number", value: val, step, onchange: ev => mutate(() => set(+ev.target.value)) }); }
function checkIn(val, set) { return el("input", { type: "checkbox", checked: !!val, onchange: ev => mutate(() => set(ev.target.checked)) }); }
function colorIn(val, set) { return el("input", { type: "color", value: hex(val), onchange: ev => mutate(() => set(unhex(ev.target.value)), { assets: true }) }); }
function vecIn(vals, set, step = 1) {
  return el("div", { class: "vec" + (vals.length === 4 ? " vec4" : "") }, vals.map((v, i) =>
    el("input", { type: "number", value: Math.round(v * 1000) / 1000, step, title: "XYZW"[i], onchange: ev => mutate(() => { const a = vals.slice(); a[i] = +ev.target.value; set(a); }) })));
}
function selectIn(options, val, set, opts = {}) {
  return el("select", { onchange: ev => mutate(() => set(isNaN(+ev.target.value) || ev.target.value === "" ? ev.target.value : +ev.target.value), opts) },
    options.map(([v, l]) => el("option", { value: v, selected: v === val }, l)));
}

function renderInspector() {
  if (S.animPrev && !(S.sel.kind === "entity" && S.sel.idx === S.animPrev.ent)) animPreviewStop();
  const ins = $("#inspector");
  ins.innerHTML = "";
  const { kind, idx } = S.sel, p = S.project;
  if (kind === "entity" && S.multi.size) {
    const sel = selEnts(), ents = sel.map(i => scene().entities[i]);
    const all = (f) => ents.every(e => !!e[f]);
    ins.append(
      el("h3", {}, `${sel.length} entities`, el("small", {}, "multi-select")),
      el("div", { class: "help" }, ents.map(e => e.name).join(", ")),
      field("Mesh", selectIn([["", "(mixed)"], [-1, "(none — invisible)"], ...p.meshes.map((m, i) => [i, m.name])], "", v => { if (v !== "") ents.forEach(e => e.mesh = v); })),
      field("Behaviour", selectIn([["", "(mixed)"], ...BEHAVIORS.map(b => [b, b])], "", v => { if (v) ents.forEach(e => { e.behavior = v; e.params = defaultParams(v); }); })),
      field("Scale", numIn("", v => ents.forEach(e => e.scale = Math.max(0.05, Math.min(7.9, v))), 0.1)),
      field("Solid", checkIn(all("solid"), v => ents.forEach(e => e.solid = v))),
      field("Hidden in game", checkIn(all("hidden"), v => ents.forEach(e => e.hidden = v))),
      scriptSection(null, sel),
      el("div", { class: "row" },
        el("button", { onclick: duplicateEntity }, "Duplicate"),
        el("button", { onclick: () => rotateSelection(90) }, "Rotate 90°"),
        el("button", { onclick: dropToFloor }, "Drop to floor"),
        el("button", { onclick: () => alignSelection(0) }, "Align X"),
        el("button", { onclick: () => alignSelection(2) }, "Align Z"),
        el("button", { onclick: () => alignSelection(1) }, "Align Y"),
        el("button", { onclick: focusSelected }, "Focus"),
        el("button", { class: "danger", onclick: deleteSelected }, "Delete")),
      el("div", { class: "help" }, "Ctrl-click toggles, Shift-click selects a range. Align snaps everyone to the primary (last clicked) entity."));
    return;
  }
  if (kind === "entity") {
    const e = scene().entities[idx];
    const [help] = BEH_INFO[e.behavior] || [""];
    ins.append(
      el("h3", {}, e.name, el("small", {}, "entity")),
      field("Name", textIn(e.name, v => renameEntity(e, v))),
      field("Behaviour", selectIn(BEHAVIORS.map(b => [b, b]), e.behavior, v => { e.behavior = v; e.params = defaultParams(v); if (v === "static") e.solid = true; })),
      el("div", { class: "help" }, help),
      field("Mesh", selectIn([[-1, "(none — invisible)"], ...p.meshes.map((m, i) => [i, m.name])], e.mesh, v => e.mesh = v)),
      field("Position", vecIn(e.pos, v => e.pos = v, 16)),
      field("Rotation °", vecIn(e.rot, v => e.rot = v, 15)),
      field("Scale", numIn(e.scale, v => e.scale = Math.max(0.05, Math.min(7.9, v)), 0.1)),
      field("Solid", checkIn(e.solid, v => e.solid = v)),
      field("Hidden", checkIn(e.hidden, v => e.hidden = v)),
      field("Blob shadow", checkIn(e.shadow, v => e.shadow = v)),
      field("Starts disabled", checkIn(e.startDisabled, v => e.startDisabled = v)),
    );
    if (e.behavior === "static") {
      const flag = (k, other) => v => { if (v) { e[k] = true; e.solid = true; delete e[other]; } else delete e[k]; };
      ins.append(field("Pushable", checkIn(e.pushable, flag("pushable", "slope"))), field("Slope", checkIn(e.slope, flag("slope", "pushable"))));
      if (e.pushable) ins.append(el("div", { class: "help" }, "Players push it by walking into it (at half speed). It stops at walls, falls off edges, rides moving platforms and goes back to its start when a player respawns."));
      if (e.slope) ins.append(el("div", { class: "help" }, "Walkable ramp: the top of its collision box rises toward the side where the mesh is highest. Players walk up and down it instead of bumping into it."));
    }
    if (e.startDisabled) ins.append(el("div", { class: "help" }, "Not there when the stage starts. A trigger's Enable/Toggle action brings it in."));
    if (e.behavior !== "player" && e.behavior !== "player2") {
      ins.append(field("Spawn pool", numIn(e.pool || 0, v => { v = Math.max(0, Math.min(64, Math.trunc(v) || 0)); if (v) e.pool = v; else delete e.pool; })));
      if (e.pool) ins.append(el("div", { class: "help" }, `A template: the game gets ${e.pool} hidden cop${e.pool > 1 ? "ies" : "y"} of this object. A script brings one in with spawn("${e.name}", x, y, z), and destroy() puts it back.`));
      if (e.behavior !== "part") ins.append(...animSection(e, idx));
    }
    const pr = e.params || (e.params = {});
    const sounds = resolveSounds(p).sounds;
    if (e.behavior === "patrol" || e.behavior === "chaser") ins.append(field("Stompable", checkIn(e.stompable, v => e.stompable = v)));
    if (e.behavior === "spring") ins.append(field("Launch power", numIn(pr.power ?? 22, v => pr.power = Math.max(1, v))));
    if (e.behavior === "key" || e.behavior === "door") ins.append(field(e.behavior === "key" ? "Key number" : "Needs key", selectIn(KEY_COLORS.map((c, i) => [i, c]), pr.color ?? 0, v => pr.color = v)));
    if (e.behavior === "chaser") ins.append(field("Sight range", numIn(pr.range ?? 600, v => pr.range = v, 32)), field("Speed", numIn(pr.speed ?? 3, v => pr.speed = Math.max(1, v))));
    if (e.behavior === "falling") ins.append(field("Delay (frames)", numIn(pr.delay ?? 30, v => pr.delay = Math.max(1, v))));
    if (e.behavior === "coin") ins.append(field("Score", numIn(pr.score ?? 10, v => pr.score = v)));
    if (e.behavior === "part") {
      const clips = [["", "(none)"], ...(p.anims || []).map(a => [a.name, a.name])];
      ins.append(
        field("Standing clip", selectIn(clips, pr.idle || "", v => pr.idle = v)),
        field("Moving clip", selectIn(clips, pr.move || "", v => pr.move = v)),
        field("In-air clip", selectIn(clips, pr.air || "", v => pr.air = v)),
        el("div", { class: "help" }, "Parent this to the character's root object (usually the player or an enemy with no mesh). An empty clip falls back to the standing clip. Turns in a clip happen before the root's facing, so 'Turn X' swings a limb forward and back whichever way the character faces. Put the limb's pivot at its top: the shoulder or hip."));
    }
    if (e.behavior === "trigger") {
      ins.append(
        field("Only once", checkIn(pr.once ?? true, v => pr.once = v)),
        field("Press X to use", checkIn(pr.pressX, v => pr.pressX = v)));
      if (e.mesh < 0 && !e.box) ins.append(field("Zone size", vecIn(pr.size || [128, 128, 128], v => pr.size = v.map(x => Math.max(8, x)), 16)));
      ins.append(actionsEditor(e, sounds));
    }
    if (e.behavior === "player2") ins.append(el("div", { class: "help" }, "Controlled by the second controller (in play mode: arrow keys + Right Shift, or a second gamepad). Shares lives, score and the camera with Player 1; if it falls too far behind it is brought back next to Player 1."));
    if (e.behavior === "player" || e.behavior === "player2") ins.append(field("Run speed", numIn(pr.speed ?? 6, v => pr.speed = v)), field("Jump power", numIn(pr.jump ?? 14, v => pr.jump = v)));
    if (e.behavior === "spinner") ins.append(field("Spin °/frame", numIn(pr.speed ?? 3, v => pr.speed = v)));
    if (e.behavior === "patrol" || e.behavior === "mover") ins.append(field("Offset", vecIn(pr.offset || [0, 0, 0], v => pr.offset = v, 16)), field("Speed", numIn(pr.speed ?? 16, v => pr.speed = v)));
    if (e.behavior === "goal") ins.append(field("Always open", checkIn(pr.alwaysOpen, v => pr.alwaysOpen = v)));
    ins.append(el("hr"), scriptSection(e, [idx]), parentField(e, idx), prefabSection(e, idx));
    ins.append(el("hr"), field("Custom box", checkIn(!!e.box, v => e.box = v ? { center: [0, 32, 0], half: [32, 32, 32] } : undefined)));
    if (e.box) ins.append(field("Box centre", vecIn(e.box.center, v => e.box.center = v, 8)), field("Box half", vecIn(e.box.half, v => e.box.half = v, 8)));
    else ins.append(el("div", { class: "help" }, "Collision uses the mesh's bounding box (yellow wireframe)."));
    ins.append(el("div", { class: "row" },
      el("button", { onclick: duplicateEntity }, "Duplicate"),
      el("button", { onclick: focusSelected }, "Focus"),
      el("button", { onclick: dropToFloor, title: "End" }, "Drop to floor"),
      el("button", { onclick: () => rotateSelection(90), title: "R" }, "Rotate 90°"),
      e.mesh >= 0 ? el("button", { onclick: () => select("mesh", e.mesh) }, "Edit mesh") : null,
      el("button", { class: "danger", onclick: deleteSelected }, "Delete")));
  } else if (kind === "mesh") {
    const m = p.meshes[idx], mc = S.meshC[idx];
    ins.append(
      el("h3", {}, m.name, el("small", {}, "mesh")),
      field("Name", textIn(m.name, v => m.name = v)),
      field("Colour", colorIn(m.color, v => { m.color = v; })),
      field("Texture", selectIn([[-1, "(none)"], ...p.textures.map((t, i) => [i, t.name])], m.texture ?? -1, v => m.texture = v, { assets: true })),
      field("Double sided", checkIn(m.doubleSided, v => { m.doubleSided = v; S.assetsVersion++; })),
      field("Unlit", checkIn(m.unlit, v => { m.unlit = v; S.assetsVersion++; })),
      field("Translucent", checkIn(m.semiTransparent, v => { m.semiTransparent = v; S.assetsVersion++; })),
      field("Floor layer", checkIn(m.floor, v => { m.floor = v; S.assetsVersion++; })),
      el("div", { class: "help" }, "Floor layer: always drawn behind everything else. Use it for flat ground so objects standing on it are never cut off (the PS1 has no depth buffer)."),
      el("div", { class: "help" }, `${m.verts.length} vertices · ${mc?.tris ?? 0} triangles. Face colours override the mesh colour.`),
      el("div", { class: "row" },
        el("button", { onclick: () => mutate(() => m.faces.forEach(f => f.color = null), { assets: true }) }, "Clear face colours"),
        el("button", { onclick: () => mutate(() => m.verts = m.verts.map(v => v.map(x => Math.round(x * 2))), { assets: true }) }, "Scale ×2"),
        el("button", { onclick: () => mutate(() => m.verts = m.verts.map(v => v.map(x => Math.round(x / 2))), { assets: true }) }, "Scale ½"),
        el("button", { onclick: () => mutate(() => { const c = JSON.parse(JSON.stringify(m)); c.name += " copy"; p.meshes.push(c); S.sel.idx = p.meshes.length - 1; }, { assets: true }) }, "Duplicate"),
        el("button", { class: "danger", onclick: () => deleteMesh(idx) }, "Delete")),
    );
  } else if (kind === "texture") {
    const t = p.textures[idx], cv = textureToCanvas(t);
    cv.className = "texprev";
    ins.append(
      el("h3", {}, t.name, el("small", {}, "texture")),
      field("Name", textIn(t.name, v => t.name = v)),
      cv,
      el("div", { class: "help" }, `${t.w}×${t.h}, 4-bit (16 colour CLUT). Colours are stored as 15-bit like the PS1.`),
      field("Index 0 clear", checkIn(t.transparent, v => { t.transparent = v; S.assetsVersion++; })),
      el("div", { class: "pal" }, t.palette.map((c, i) => el("input", { type: "color", value: hex(c), title: `index ${i}`, onchange: ev => mutate(() => t.palette[i] = unhex(ev.target.value), { assets: true }) }))),
      el("div", { class: "row" }, el("button", { class: "danger", onclick: () => deleteTexture(idx) }, "Delete")),
    );
  } else if (kind === "sound") {
    soundInspector(ins, idx);
  } else if (kind === "anim") {
    animInspector(ins, idx);
  } else if (kind === "game") {
    const rs = resolveSounds(p), sOpts = [["", "(none)"], ...rs.sounds.map(x => [x.name, x.name])];
    const sfxTable = el("div", { class: "sfxmap" }, el("div", { class: "sub" }, "Sound effects"),
      ...SFX_EVENTS.map(ev => field(ev, selectIn(sOpts, (rs.sfx || {})[ev] ?? "", v => { ownSounds(); p.sfx[ev] = v; }))));
    ins.append(
      el("h3", {}, "Game settings"),
      field("Title", textIn(p.title, v => p.title = v.toUpperCase().slice(0, 24))),
      field("Subtitle", textIn(p.subtitle, v => p.subtitle = v.toUpperCase().slice(0, 36))),
      field("Game style", selectIn([["", "Platformer"], ["rpg", "RPG"]], p.style || "", v => { if (v) p.style = v; else delete p.style; })),
      el("div", { class: "help" }, "RPG: ✕ no longer jumps (use it to talk and confirm), touching enemies does no harm, there are no lives or game over, and the lives/score display is hidden. Scripts can call freeze(1) to pause the world while they run a menu or a battle."),
      field("Lives", numIn(p.lives ?? 3, v => p.lives = Math.max(1, Math.min(99, v)))),
      field("Title bg", colorIn(p.titleBg, v => p.titleBg = v)),
      field("Title music", selectIn(sOpts, p.titleMusic ?? "", v => p.titleMusic = v)),
      field("Perf meter", checkIn(p.perfMeter, v => { if (v) p.perfMeter = true; else delete p.perfMeter; })),
      el("div", { class: "help" }, "Shows CPU and GPU load and script cost in the corner of the built game, measured on the console. Turn it off before release."),
      field("Hide lives/score", checkIn(p.hideHud, v => { if (v) p.hideHud = true; else delete p.hideHud; })),
      field("Load data from CD", checkIn(p.discData, v => { if (v) p.discData = true; else delete p.discData; })),
      el("div", { class: "help" }, "Puts textures, sounds and level meshes in GAME.DAT on the disc instead of inside the program. Textures and sounds stream into video and sound memory at boot, and each level's meshes load when the level starts, so a big game leaves much more of the PS1's 2 MB free. Turn it on when the game outgrows memory."),
      field("Memory card", selectIn([["", "Off"], ["continue", "CONTINUE on title"], ["auto", "CONTINUE + auto-save"]],
        p.saves || "", v => { if (v) p.saves = v; else delete p.saves; })),
      el("div", { class: "help" }, "Saves the stage, lives, coins, score and the 256 script globals (set_global / get_global) to the memory card in slot 1, in one of 3 save slots. Auto-save saves after each stage clear. ",
        "Scripts can also call save_game(), load_game(), has_save() and pick a slot with save_slot(n). Play mode keeps its save in the editor instead of a card. ",
        ...(cardStorage().exists() ? [el("button", { onclick: () => { cardStorage().clear(); toast("Play-mode save deleted"); renderInspector(); } }, "Delete Play-mode save")] : [])),
      sfxTable,
      el("div", { class: "help" }, "Scenes play in order. Reaching the goal of the last scene wins the game. ",
        "The built disc boots to a title screen; press START."),
      el("div", { class: "row" }, el("button", { onclick: () => startPlay(true) }, "Play from title screen"),
        el("button", { onclick: saveAsTemplate, title: "Start new projects from a copy of this one (New → your templates)" }, "Save as template…")),
    );
  } else {
    const s = scene(), cam = s.camera || (s.camera = {});
    ins.append(
      el("h3", {}, s.name, el("small", {}, "scene")),
      field("Name", textIn(s.name, v => s.name = v.toUpperCase().slice(0, 38))),
      field("Background", colorIn(s.bg, v => s.bg = v)),
      field("Ambient", colorIn(s.ambient, v => s.ambient = v)),
      field("Light dir", vecIn(s.lightDir || [0.4, 1, 0.5], v => s.lightDir = v, 0.1)),
      field("Camera", selectIn([["follow", "Follow player (L1/R1 turn)"], ["fixed", "Fixed"], ["side", "Side-scroller (2.5D)"], ["top", "Top-down"]], cam.mode || "follow", v => cam.mode = v)),
      field("Cam distance", numIn(cam.dist ?? 520, v => cam.dist = v, 16)),
      field("Cam height", numIn(cam.height ?? 260, v => cam.height = v, 16)),
      ...(cam.mode === "side" || cam.mode === "top" ? [field("Cam angle °", numIn(cam.yaw ?? 0, v => cam.yaw = v, 15))] : []),
      ...(cam.mode === "fixed" ? [field("Fixed cam pos", vecIn(cam.pos || [0, 400, 800], v => cam.pos = v, 16))] : []),
      el("div", { class: "help" }, { follow: "Chases the player; L1/R1 (Q/E) rotate.", fixed: "Stays at one spot and looks at the player.",
        side: "Looks at the level from the side at a fixed angle; the player only moves left/right.", top: "Looks down from above at a fixed angle." }[cam.mode || "follow"]),
      field("Death height", numIn(s.killY ?? -600, v => s.killY = v, 16)),
      field("Draw distance", numIn(s.drawDist ?? 6000, v => s.drawDist = v, 100)),
      field("Fog", checkIn(s.fog?.on, v => { s.fog = { color: [110, 110, 130], near: 1500, far: 4000, ...(s.fog || {}), on: v }; })),
      ...(s.fog?.on ? [
        field("Fog colour", colorIn(s.fog.color || [110, 110, 130], v => s.fog.color = v)),
        field("Fog start", numIn(s.fog.near ?? 1500, v => s.fog.near = Math.max(0, v), 100)),
        field("Fog end", numIn(s.fog.far ?? 4000, v => s.fog.far = Math.max((s.fog.near ?? 0) + 1, v), 100)),
        el("div", { class: "help" }, "Faces fade to the fog colour and vanish past Fog end, which also saves GPU time.")] : []),
      field("Time limit (s)", numIn(s.timeLimit ?? 0, v => s.timeLimit = Math.max(0, Math.min(9999, v)), 10)),
      field("Music", selectIn([["", "(none)"], ...resolveSounds(p).sounds.map(x => [x.name, x.name])], s.music ?? "", v => s.music = v)),
      el("div", { class: "row" },
        el("button", { onclick: () => startPlay() }, "▶ Play this scene"),
        el("button", { disabled: S.scene === 0, onclick: () => moveScene(-1) }, "Move up"),
        el("button", { disabled: S.scene === p.scenes.length - 1, onclick: () => moveScene(1) }, "Move down"),
        el("button", { onclick: () => mutate(() => { const c = JSON.parse(JSON.stringify(s)); c.name += " COPY"; p.scenes.splice(S.scene + 1, 0, c); S.scene++; }) }, "Duplicate"),
        el("button", { class: "danger", disabled: p.scenes.length < 2, onclick: () => confirm("Delete scene?") && mutate(() => { p.scenes.splice(S.scene, 1); S.scene = Math.max(0, S.scene - 1); }) }, "Delete")),
    );
  }
}
// ---------------------------------------------------------- trigger actions --
function actionsEditor(e, sounds) {
  const acts = e.actions || (e.actions = []);
  const names = scene().entities.map(x => x.name).filter(n => n !== e.name);
  const soundOpts = [["", "(none)"], ...sounds.map(s => [s.name, s.name])];
  const box = el("div", { class: "actions" }, el("div", { class: "sub" }, `Actions (${acts.length})`));
  acts.forEach((a, i) => {
    const t = a.type || "message";
    const row = el("div", { class: "action" },
      el("div", { class: "row action-head" },
        el("b", {}, `${i + 1}.`),
        selectIn(ACTIONS.map(x => [x, x]), t, v => { acts[i] = { type: v }; }),
        el("button", { title: "Move up", disabled: i === 0, onclick: () => mutate(() => { [acts[i - 1], acts[i]] = [acts[i], acts[i - 1]]; }) }, "↑"),
        el("button", { title: "Move down", disabled: i === acts.length - 1, onclick: () => mutate(() => { [acts[i + 1], acts[i]] = [acts[i], acts[i + 1]]; }) }, "↓"),
        el("button", { class: "danger", title: "Remove", onclick: () => mutate(() => acts.splice(i, 1)) }, "✕")),
      el("div", { class: "help" }, ACTION_HELP[t] || ""));
    if (t === "message") row.append(
      el("textarea", { rows: 3, maxlength: 144, value: a.text || "", onchange: ev => mutate(() => a.text = ev.target.value) }, a.text || ""),
      field("Show frames", numIn(a.frames ?? 180, v => a.frames = Math.max(1, v), 30)));
    if (t === "dialogue") {
      const pages = wrapPages(a.text || "").split("\f").filter(Boolean).length;
      row.append(field("Speaker", textIn(a.speaker || "", v => a.speaker = v.slice(0, 20))),
        el("textarea", { rows: 5, maxlength: 2000, value: a.text || "", placeholder: "What they say. Leave a blank line for a new page.",
          onchange: ev => mutate(() => a.text = ev.target.value) }, a.text || ""),
        el("div", { class: "help" }, `${pages} page${pages === 1 ? "" : "s"}`));
    }
    if (["enable", "disable", "toggle", "animate"].includes(t)) row.append(field("Target", selectIn([["", "(choose)"], ...names.map(n => [n, n])], a.target ?? "", v => a.target = v)));
    if (t === "teleport" || t === "checkpoint") row.append(field("Position", vecIn(a.pos || [0, 0, 0], v => a.pos = v, 16)),
      el("button", { onclick: () => mutate(() => { const pl = scene().entities.find(x => x.behavior === "player"); a.pos = (pl ? pl.pos : e.pos).slice(); }) }, "Use player start"));
    if (t === "scene") row.append(field("Scene", selectIn(S.project.scenes.map((sc, k) => [k, `${k + 1}. ${sc.name}`]), a.scene ?? 0, v => a.scene = v)));
    if (t === "sound" || t === "music") row.append(field("Sound", selectIn(soundOpts, a.sound ?? "", v => a.sound = v)));
    if (t === "score" || t === "life") row.append(field("Amount", numIn(a.amount ?? (t === "score" ? 100 : 1), v => a.amount = v)));
    box.append(row);
  });
  box.append(el("button", { class: "wide", onclick: () => mutate(() => acts.push({ type: "message", text: "" })) }, "+ Add action"));
  return box;
}

// ------------------------------------------------------------------ sounds --
// Projects without a "sounds" list use the built-in set; the first edit copies it in.
function ownSounds() {
  const p = S.project;
  if (!("sounds" in p)) {
    const d = defaultSounds() || { sounds: [], sfx: {} };
    p.sounds = JSON.parse(JSON.stringify(d.sounds));
    p.sfx = { ...d.sfx };
  }
  if (!p.sfx) p.sfx = {};
  return p.sounds;
}
function renameSoundRefs(from, to) {
  const p = S.project;
  for (const k in p.sfx || {}) if (p.sfx[k] === from) p.sfx[k] = to;
  if (p.titleMusic === from) p.titleMusic = to;
  for (const sc of p.scenes) {
    if (sc.music === from) sc.music = to;
    for (const e of sc.entities) for (const a of e.actions || []) if (a.sound === from) a.sound = to;
  }
}
function uniqueSoundName(base) {
  const names = new Set(resolveSounds(S.project).sounds.map(s => s.name));
  let n = base, k = 2;
  while (names.has(n)) n = `${base}${k++}`;
  return n;
}
let previewPlayer = null, previewTimer = 0;
const cdAudioUrl = file => `/api/project/${encodeURIComponent(S.name)}/cdaudio/${encodeURIComponent(file)}`;
function previewSound(snd) {
  stopPreview();
  // songs need their instruments: preview with the whole sound list
  const { sounds } = resolveSounds(S.project);
  const list = snd.kind === "song" ? sounds : [snd], i = snd.kind === "song" ? sounds.indexOf(snd) : 0;
  previewPlayer = new AudioPlayer(list, { cdUrl: cdAudioUrl });
  if (snd.kind === "song") {
    previewPlayer.music(i);
    previewTimer = setInterval(() => previewPlayer && previewPlayer.tick(), 1000 / 60);
    const pl = previewPlayer; setTimeout(() => previewPlayer === pl && stopPreview(), 30000);
  } else if (snd.loop || snd.kind === "cdda") { previewPlayer.music(i); setTimeout(() => previewPlayer?.musicIdx === i && previewPlayer.music(-1), 30000); }
  else previewPlayer.play(i);
}
function stopPreview() {
  clearInterval(previewTimer); previewTimer = 0;
  if (previewPlayer) { previewPlayer.stop(); previewPlayer = null; }
}
function addSound(snd) {
  mutate(() => { const list = ownSounds(); snd.name = uniqueSoundName(snd.name); list.push(snd); S.sel = { kind: "sound", idx: list.length - 1 }; });
  switchTab("audio");
}
function renderSoundList() {
  const ul = $("#soundList");
  if (!ul) return;
  ul.innerHTML = "";
  const { sounds } = resolveSounds(S.project);
  let total = 0;
  sounds.forEach((snd, i) => {
    const bytes = soundBytes(snd);
    total += bytes;
    ul.append(el("li", { class: S.sel.kind === "sound" && S.sel.idx === i ? "sel" : "", onclick: () => select("sound", i) },
      el("span", { class: "icon on", title: "Preview", onclick: ev => { ev.stopPropagation(); previewSound(snd); } }, "▶"),
      el("span", { class: "nm" }, snd.name),
      el("span", { class: "tag" }, soundTag(snd, bytes))));
  });
  const pct = Math.min(100, Math.round(total / SPU_RAM * 100));
  $("#spuMeter").innerHTML = "";
  $("#spuMeter").append(el("div", { class: "bar" + (total > SPU_RAM ? " over" : "") }, el("span", { style: `width:${pct}%` })),
    el("small", {}, `SPU RAM ${(total / 1024).toFixed(0)} / ${(SPU_RAM / 1024).toFixed(0)} KB${"sounds" in S.project ? "" : " · built-in set"}`));
}
function soundTag(snd, bytes) {
  if (snd.kind === "cdda") return `CD track${snd.loop !== false ? " ⟳" : ""} · ${fmtTime(snd.seconds || 0)}`;
  if (snd.kind === "song") {
    const n = songLength(snd), sec = n * 60 / Math.max(30, snd.tempo || 480);
    return `song${snd.loop !== false ? " ⟳" : ""} · ${fmtTime(sec)}`;
  }
  return `${snd.kind === "pcm" ? "audio" : snd.kind || "sfx"}${snd.loop ? " ⟳" : ""} · ${(bytes / 1024).toFixed(1)}K`;
}
const fmtTime = sec => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}`;
const INSTRUMENT_KINDS = ["sfx", "pcm", "instrument"];

async function addCdAudio(file) {
  if (!S.name) return toast("Save the project first");
  toast(`Converting ${file.name}…`, 4000);
  const { wav, seconds } = await encodeCdAudio(file);
  const base = file.name.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "track";
  const { sounds } = resolveSounds(S.project), used = new Set(sounds.map(x => x.file));
  let fn = `${base}.wav`;
  for (let k = 2; used.has(fn); k++) fn = `${base}_${k}.wav`;
  const r = await fetch(cdAudioUrl(fn), { method: "POST", headers: { "Content-Type": "audio/wav" }, body: wav });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
  addSound({ name: file.name.replace(/\.[^.]+$/, "").slice(0, 24) || "CD track", kind: "cdda", file: fn, seconds: Math.round(seconds * 10) / 10, loop: true, volume: 127 });
  toast(`Added CD track ${fmtTime(seconds)} (${(wav.length / 1048576).toFixed(1)} MB on the disc)`);
}

async function importMidi(file, into) {
  const midi = parseMidi(await file.arrayBuffer());
  const r = midiToSong(midi);
  if (!r.tracks.length) return alert("No notes found in that MIDI file (drums on channel 10 are skipped).");
  const { sounds } = resolveSounds(S.project);
  mutate(() => {
    const list = ownSounds();
    // instruments: reuse the project's, or make a lead and a bass
    const need = name => { if (!list.some(x => x.name === name)) list.push(name === "Bass"
      ? { name, kind: "instrument", wave: "triangle", dur: 0.8, attack: 0.005, volume: 110 }
      : { name, kind: "instrument", wave: "square", dur: 0.5, attack: 0.005, volume: 80 }); return name; };
    const tracks = r.tracks.map((t, k) => ({ instrument: into?.tracks?.[k]?.instrument || need(t.avg < 55 ? "Bass" : "Lead"),
      notes: t.notes, volume: 100, label: t.name }));
    if (into) Object.assign(into, { tempo: r.tempo, tracks });
    else {
      list.push({ name: uniqueSoundName(file.name.replace(/\.[^.]+$/, "").slice(0, 24) || "song"), kind: "song", tempo: r.tempo, loop: true, volume: 100, tracks });
      S.sel = { kind: "sound", idx: list.length - 1 };
    }
  });
  switchTab("audio");
  toast(`MIDI: ${r.tracks.length} track${r.tracks.length > 1 ? "s" : ""} at ${Math.round(r.bpm)} BPM${r.skipped ? `, ${r.skipped} more left out (4 max)` : ""}`, 4000);
}

function songEditor(ins, snd, idx) {
  const { sounds } = resolveSounds(S.project);
  const insts = sounds.filter(x => INSTRUMENT_KINDS.includes(x.kind || "sfx")).map(x => [x.name, x.name]);
  const tracks = snd.tracks || [];
  const n = songLength(snd), sec = n * 60 / Math.max(30, snd.tempo || 480);
  ins.append(
    field("Tempo", numIn(snd.tempo ?? 480, v => mutate(() => ownSounds()[idx].tempo = Math.max(30, Math.min(3600, Math.round(v)))), 10)),
    el("div", { class: "help" }, `Steps a minute: 480 = sixteenth notes at 120 BPM. ${n} steps, ${fmtTime(sec)}.`));
  for (let t = 0; t < 4; t++) {
    const tr = tracks[t];
    const box = el("div", { class: "keycard" });
    box.append(el("div", { class: "keyhead" }, el("b", {}, `Track ${t + 1}`), tr?.label ? el("small", {}, ` ${tr.label}`) : "",
      tr ? el("button", { class: "x", title: "Clear this track", onclick: () => mutate(() => { const l = ownSounds()[idx].tracks; l[t] = { instrument: l[t].instrument, notes: "", volume: 100 }; }) }, "✕") : ""));
    if (!tr) {
      box.append(el("button", { onclick: () => mutate(() => { const x = ownSounds()[idx]; x.tracks = x.tracks || []; while (x.tracks.length <= t) x.tracks.push({ instrument: insts[0]?.[0] || "", notes: "", volume: 100 }); }) }, "+ Use this track"));
      ins.append(box);
      break;
    }
    const edit = fn => v => mutate(() => fn(ownSounds()[idx].tracks[t], v));
    const notes = songNotes(tr.notes);
    box.append(
      field("Instrument", selectIn([["", "(none)"], ...insts], tr.instrument || "", edit((x, v) => x.instrument = v))),
      field("Volume", numIn(tr.volume ?? 100, edit((x, v) => x.volume = Math.max(0, Math.min(127, v))))),
      el("textarea", { rows: 3, class: "notes", spellcheck: false, onchange: ev => mutate(() => ownSounds()[idx].tracks[t].notes = ev.target.value.trim()) }, tr.notes || ""),
      el("small", { class: "muted" }, `${notes.length} notes · ${notes.reduce((a, x) => a + x[1], 0)} steps`));
    ins.append(box);
  }
  ins.append(el("div", { class: "help" }, "Notes like C4 D#5 Bb3, “-” for a rest, “:4” to hold for 4 steps (E5:4). Each track plays one note at a time on its own SPU voice. The instrument is any effect, imported sound or instrument; set its Root note if it isn't C4 (synth instruments are)."),
    el("div", { class: "row" }, el("label", { class: "filebtn" }, "Replace from MIDI…", el("input", { type: "file", accept: ".mid,.midi,audio/midi", hidden: true, onchange: async ev => {
      const f = ev.target.files[0]; ev.target.value = "";
      if (f) try { await importMidi(f, ownSounds()[idx]); } catch (e) { alert("MIDI import failed: " + e.message); }
    } }))));
}

function soundInspector(ins, idx) {
  const p = S.project, { sounds } = resolveSounds(p), snd = sounds[idx];
  // edits go to the project's own copy
  const own = fn => v => { const list = ownSounds(); fn(list[idx], v); };
  const sf = (label, key, def, step = 1) => field(label, numIn(snd[key] ?? def, own((x, v) => x[key] = v), step));
  const usedBy = [...SFX_EVENTS.filter(ev => (resolveSounds(p).sfx || {})[ev] === snd.name).map(ev => `“${ev}” event`),
    ...(p.titleMusic === snd.name ? ["title music"] : []), ...p.scenes.filter(sc => sc.music === snd.name).map(sc => `${sc.name} music`)];
  ins.append(
    el("h3", {}, snd.name, el("small", {}, "sound")),
    field("Name", el("input", { type: "text", value: snd.name, onchange: ev => {
      const nn = ev.target.value.trim().slice(0, 24);
      if (!nn || nn === snd.name) return;
      if (sounds.some((x, k) => k !== idx && x.name === nn)) { toast("Another sound already has that name"); refreshUI(); return; }
      mutate(() => { const old = snd.name; ownSounds()[idx].name = nn; renameSoundRefs(old, nn); });
    } })),
    ["pcm", "song", "cdda"].includes(snd.kind)
      ? field("Type", el("span", {}, { pcm: "Imported audio", song: "Song (sequenced)", cdda: "CD audio track" }[snd.kind]))
      : field("Type", selectIn([["sfx", "Effect (synth)"], ["melody", "Melody (synth)"], ["instrument", "Instrument (synth)"]], snd.kind || "sfx", own((x, v) => {
      x.kind = v;
      if (v === "melody" && !x.notes) Object.assign(x, { tempo: 240, notes: "C5 E5 G5 C6" });
      if (v === "sfx" && !x.freq) Object.assign(x, { freq: 440, freqEnd: 440, dur: 0.2 });
      if (v === "instrument" && !x.dur) x.dur = 0.6;
    }))));
  if (snd.kind === "song") songEditor(ins, snd, idx);
  if (snd.kind === "cdda") ins.append(
    el("div", { class: "help" }, `${snd.file} · ${fmtTime(snd.seconds || 0)} · 44.1 kHz stereo. Written to the disc as audio track ${2 + sounds.filter(x => x.kind === "cdda").indexOf(snd)} and played by the CD drive: no RAM, full quality. In "Load data from CD" games it stops while a stage loads, then starts again. "Download" project files don't include it: copy the project folder's cdaudio/ along.`),
    el("div", { class: "row" }, el("label", { class: "filebtn" }, "Replace file…", el("input", { type: "file", accept: "audio/*,.wav,.ogg,.mp3,.flac", hidden: true, onchange: async ev => {
      const f = ev.target.files[0]; ev.target.value = "";
      if (!f) return;
      try {
        const { wav, seconds } = await encodeCdAudio(f);
        const r = await fetch(cdAudioUrl(snd.file), { method: "POST", headers: { "Content-Type": "audio/wav" }, body: wav });
        if (!r.ok) throw new Error(r.statusText);
        mutate(() => ownSounds()[idx].seconds = Math.round(seconds * 10) / 10);
        toast("CD track replaced");
      } catch (e) { alert("Couldn't replace the track: " + e.message); }
    } }))));
  if (!["pcm", "song", "cdda"].includes(snd.kind)) ins.append(field("Wave", selectIn(WAVES.map(w => [w, w]), snd.wave || "square", own((x, v) => x.wave = v))));
  if (snd.kind === "instrument") ins.append(sf("Length (s)", "dur", 0.6, 0.05), sf("Attack (s)", "attack", 0.005, 0.005),
    el("div", { class: "help" }, "A note for songs, sampled at C4 and pitched by the SPU. Long notes fade out at the end of the sample."));
  if (["sfx", "pcm", undefined].includes(snd.kind)) ins.append(field("Root note", el("input", { type: "text", value: snd.root || "", placeholder: midiName(soundRoot(snd)),
    title: "The note this sound plays at its own pitch, when a song uses it as an instrument",
    onchange: ev => mutate(() => { const v = ev.target.value.trim(); const x = ownSounds()[idx]; if (v) x.root = v; else delete x.root; }) })));
  if ((snd.kind || "sfx") === "sfx") ins.append(
    sf("Start pitch Hz", "freq", 440, 10), sf("End pitch Hz", "freqEnd", snd.freq ?? 440, 10),
    sf("Length (s)", "dur", 0.2, 0.02), sf("Attack (s)", "attack", 0.005, 0.005),
    field("Arpeggio", el("input", { type: "text", value: (snd.arp || []).join(" "), placeholder: "semitones, e.g. 0 4 7",
      onchange: ev => mutate(() => { const v = ev.target.value.trim().split(/[\s,]+/).filter(Boolean).map(Number).filter(n => isFinite(n)); ownSounds()[idx].arp = v.length ? v : undefined; }) })));
  if (snd.kind === "melody") ins.append(
    sf("Tempo (steps/min)", "tempo", 240, 10),
    field("Notes", el("textarea", { rows: 4, value: snd.notes || "", onchange: ev => mutate(() => ownSounds()[idx].notes = ev.target.value) }, snd.notes || "")),
    el("div", { class: "help" }, "Notes like C4 D#5 Bb3, “-” for a rest, “:2” to hold a note for 2 steps (E5:2)."));
  if (snd.kind === "pcm") ins.append(el("div", { class: "help" }, `Imported audio, ${snd.rate} Hz, ${((snd.data || "").length * 0.75 / 2 / snd.rate).toFixed(2)} s.`),
    field("Sample rate", selectIn([[snd.rate, `${snd.rate} Hz`], [11025, "11025 Hz (smaller)"]].filter((v, k, arr) => arr.findIndex(x => x[0] === v[0]) === k), snd.rate, own((x, v) => {
      if (v >= x.rate) return;
      // downsample by integer step
      const bin = atob(x.data), step = Math.max(1, Math.round(x.rate / v)), n = Math.floor(bin.length / 2 / step);
      let out = "";
      for (let k = 0; k < n; k++) out += bin[2 * k * step] + bin[2 * k * step + 1];
      x.data = btoa(out); x.rate = Math.round(x.rate / step);
    }))));
  ins.append(
    field("Volume", numIn(snd.volume ?? 100, own((x, v) => x.volume = Math.max(0, Math.min(127, v))))),
    field("Loop", checkIn(["song", "cdda"].includes(snd.kind) ? snd.loop !== false : snd.loop, own((x, v) => x.loop = v))),
    el("div", { class: "help" }, `${["song", "cdda"].includes(snd.kind) ? "No SPU RAM of its own." : (soundBytes(snd) / 1024).toFixed(1) + " KB of SPU RAM."} ${usedBy.length ? "Used as: " + usedBy.join(", ") + "." : "Not used by the game events or music."} Loop for music.`),
    el("div", { class: "row" },
      el("button", { onclick: () => previewSound(snd) }, "▶ Preview"),
      el("button", { onclick: stopPreview }, "■ Stop"),
      el("button", { onclick: () => addSound(JSON.parse(JSON.stringify(snd))) }, "Duplicate"),
      el("button", { class: "danger", onclick: () => mutate(() => { const list = ownSounds(); renameSoundRefs(list[idx].name, ""); list.splice(idx, 1); S.sel = { kind: "game", idx: -1 }; }) }, "Delete")));
}

function moveScene(d) {
  mutate(() => { const sc = S.project.scenes, i = S.scene; [sc[i], sc[i + d]] = [sc[i + d], sc[i]]; S.scene = i + d; });
}

// ------------------------------------------------------------- QoL tools --
// A bundle is a group of entities plus everything they use: meshes, textures,
// scripts, animation clips and sounds. Copy/paste (also between projects) and
// the object library both carry bundles, so a pasted object keeps working.
function makeBundle(idxs) {
  const p = S.project, ents = idxs.map(i => JSON.parse(JSON.stringify(scene().entities[i])));
  const meshes = {}, textures = {}, scripts = [], anims = [], sounds = [];
  const all = resolveSounds(p).sounds;
  const addSound = name => {
    const snd = all.find(x => x.name === name);
    if (!snd || snd.kind === "cdda" || sounds.some(x => x.name === name)) return;
    sounds.push(JSON.parse(JSON.stringify(snd)));
    if (snd.kind === "song") for (const t of snd.tracks || []) addSound(t.instrument);
  };
  const addAnim = name => {
    const a = (p.anims || []).find(x => x.name === name);
    if (a && !anims.some(x => x.name === name)) anims.push(JSON.parse(JSON.stringify(a)));
  };
  for (const e of ents) {
    if (e.mesh >= 0 && p.meshes[e.mesh]) {
      const m = p.meshes[e.mesh];
      meshes[e.mesh] = m;
      if (m.texture >= 0 && p.textures[m.texture]) textures[m.texture] = p.textures[m.texture];
    }
    const sc = e.script && scriptByName(e.script);
    if (sc && !scripts.some(x => x.name === sc.name)) scripts.push({ name: sc.name, source: sc.source || "" });
    if (e.anim) addAnim(e.anim);
    if (e.behavior === "part") for (const k of ["idle", "move", "air"]) if (e.params?.[k]) addAnim(e.params[k]);
    for (const a of e.actions || []) if (a.sound) addSound(a.sound);
  }
  // sounds a script names in a string: play_sound("coin"), music("theme")
  for (const sc of scripts) for (const m of sc.source.matchAll(/"([^"\n]*)"/g)) addSound(m[1]);
  return { ents, meshes, textures, scripts, anims, sounds };
}
// Insert a bundle into the current scene, centred on the view. Returns notes
// about anything that had to be renamed or left out.
function insertBundle(b, what = "Pasted") {
  if (!b?.ents?.length) return toast("Nothing to insert");
  const ents = scene().entities;
  if (ents.length + b.ents.length > 256) return toast("Too many objects in this scene (max 256).");
  const notes = [];
  let addedScripts = false;
  mutate(() => {
    const p = S.project, texMap = {}, meshMap = {};
    const sameMesh = (a, m) => a.name === m.name && a.verts.length === m.verts.length && a.faces.length === m.faces.length;
    for (const [ti, t] of Object.entries(b.textures || {})) {
      let j = p.textures.findIndex(x => x.name === t.name && x.w === t.w && x.h === t.h);
      if (j < 0 && p.textures.length < 10) { p.textures.push(t); j = p.textures.length - 1; }
      if (j < 0) notes.push(`texture "${t.name}" left out (10 textures max)`);
      texMap[ti] = j;
    }
    for (const [mi, m] of Object.entries(b.meshes || {})) {
      let j = p.meshes.findIndex(x => sameMesh(x, m));
      if (j < 0) { p.meshes.push({ ...m, texture: m.texture >= 0 ? texMap[m.texture] ?? -1 : -1 }); j = p.meshes.length - 1; }
      meshMap[mi] = j;
    }
    // scripts and clips: reuse an identical one, rename on a clash
    const scriptMap = new Map(), animMap = new Map();
    for (const sc of b.scripts || []) {
      const have = scriptByName(sc.name);
      if (have && (have.source || "") === sc.source) { scriptMap.set(sc.name, sc.name); continue; }
      let name = sc.name;
      for (let n = 2; scriptByName(name); n++) name = `${sc.name}_${n}`;
      if (name !== sc.name) notes.push(`script "${sc.name}" added as "${name}" (this project has a different one)`);
      (p.scripts ||= []).push({ name, source: sc.source });
      scriptMap.set(sc.name, name); addedScripts = true;
    }
    const clipKey = a => JSON.stringify({ ...a, name: "" });
    for (const a of b.anims || []) {
      const list = (p.anims ||= []), have = list.find(x => x.name === a.name);
      if (have && clipKey(have) === clipKey(a)) { animMap.set(a.name, a.name); continue; }
      let name = a.name;
      for (let n = 2; list.some(x => x.name === name); n++) name = `${a.name} ${n}`;
      if (name !== a.name) notes.push(`clip "${a.name}" added as "${name}"`);
      list.push({ ...JSON.parse(JSON.stringify(a)), name });
      animMap.set(a.name, name);
    }
    // sounds: keep this project's sound of the same name (scripts name them in strings)
    const own = resolveSounds(p).sounds;
    const missing = (b.sounds || []).filter(snd => !own.some(x => x.name === snd.name));
    if (missing.length) ownSounds().push(...missing.map(x => JSON.parse(JSON.stringify(x))));
    // Keep the group's layout, centred on the camera target.
    const c = [0, 2].map(k => b.ents.reduce((a, e) => a + e.pos[k], 0) / b.ents.length);
    const t = fromEngine(S.cam.target);
    const off = [snapV(t[0] - c[0]), 0, snapV(t[2] - c[1])];
    const first = ents.length;
    const hasPlayer = ents.some(e => e.behavior === "player"), hasP2 = ents.some(e => e.behavior === "player2");
    const oldNames = b.ents.map(e => e.name);
    for (const e0 of b.ents) {
      const e = JSON.parse(JSON.stringify(e0));
      if (e.behavior === "player" && hasPlayer) { e.behavior = "static"; e.params = {}; notes.push(`"${e.name}" became a static object (the scene already has a player)`); }
      if (e.behavior === "player2" && hasP2) { e.behavior = "static"; e.params = {}; notes.push(`"${e.name}" became a static object (the scene already has a Player 2)`); }
      e.mesh = e.mesh >= 0 ? meshMap[e.mesh] ?? -1 : -1;
      if (e.script) e.script = scriptMap.get(e.script) ?? e.script;
      if (e.anim) e.anim = animMap.get(e.anim) ?? e.anim;
      if (e.behavior === "part") for (const k of ["idle", "move", "air"]) if (e.params?.[k]) e.params[k] = animMap.get(e.params[k]) ?? e.params[k];
      e.pos = e.pos.map((v, k) => v + off[k]);
      if (ents.some(x => x.name === e.name)) e.name = uniqueName(e.name);
      ents.push(e);
    }
    relinkCopies(oldNames, ents.slice(first));
    retagCopies(ents.slice(first));
    S.sel = { kind: "entity", idx: first };
    S.multi = new Set(b.ents.map((_, k) => first + k).slice(1));
  }, { assets: true });
  if (addedScripts) scheduleScriptCompile(0);
  toast(`${what} ${b.ents.length} object${b.ents.length === 1 ? "" : "s"} at the view centre` + (notes.length ? ": " + notes.join("; ") : ""), notes.length ? 6000 : 2200);
  return notes;
}
function copySelection() {
  const sel = selEnts();
  if (!sel.length) return false;
  const b = makeBundle(sel);
  localStorage.setItem("psxforge.clipboard", JSON.stringify(b));
  toast(`Copied ${b.ents.length} entit${b.ents.length === 1 ? "y" : "ies"}`);
  return true;
}
function pasteClipboard() {
  const clip = JSON.parse(localStorage.getItem("psxforge.clipboard") || "null");
  if (!clip?.ents?.length) return toast("Clipboard is empty");
  insertBundle(clip, "Pasted");
}
function rotateSelection(deg) {
  const sel = selEnts();
  if (!sel.length) return;
  mutate(() => {
    const ents = withChildren(sel).map(i => scene().entities[i]);
    // Rotate the group (and children) around the primary entity, so arrangements stay intact.
    const piv = ents[0].pos, a = deg * Math.PI / 180, cs = Math.cos(a), sn = Math.sin(a);
    for (const e of ents) {
      e.rot = [e.rot[0], (((e.rot[1] + deg) % 360) + 360) % 360, e.rot[2]];
      const dx = e.pos[0] - piv[0], dz = e.pos[2] - piv[2];
      e.pos = [Math.round(piv[0] + dx * cs + dz * sn), e.pos[1], Math.round(piv[2] - dx * sn + dz * cs)];
    }
  });
}
// ---------------------------------------------------------------- prefabs --
// A prefab is a saved group (a root plus its children). Definitions live in
// project.prefabs with offsets in the root's own frame; instances are plain
// entities tagged with e.prefab = { name, inst, key } (key = member name in
// the definition). Each instance keeps its own root position, rotation,
// parent and names; everything else follows the definition. The exporter
// never sees prefabs: instances are ordinary entities.
const prefabList = () => S.project.prefabs || [];
const prefabByName = n => prefabList().find(p => p.name === n);
const clone = o => JSON.parse(JSON.stringify(o));
const newInstId = () => Math.random().toString(36).slice(2, 10);
const wrap360 = d => ((d % 360) + 360) % 360;
// Same yaw convention as rotateSelection(): rot[1] += deg turns (dx, dz) this way.
function yawOff(v, deg) {
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
}
function freshName(base, taken) {
  if (!taken.has(base)) return base;
  const b = base.replace(/ \d+$/, "");
  for (let n = 2; ; n++) if (!taken.has(`${b} ${n}`)) return `${b} ${n}`;
}
const instanceMembers = (ents, inst) => ents.flatMap((e, i) => e.prefab?.inst === inst ? [i] : []);
function instanceRoot(ents, inst) {
  const m = instanceMembers(ents, inst);
  if (!m.length) return -1;
  const pf = prefabByName(ents[m[0]].prefab.name);
  return m.find(i => pf && ents[i].prefab.key === pf.entities[0].name) ?? m.find(i => parentIdx(ents, i) < 0 || !m.includes(parentIdx(ents, i))) ?? m[0];
}
// Root + its children, minus the player and members of other instances.
function prefabGroup(ents, rootIdx, inst) {
  return withChildren([rootIdx]).filter(i => !["player", "player2"].includes(ents[i].behavior) && (!ents[i].prefab || ents[i].prefab.inst === inst || i === rootIdx))
    .sort((a, b) => (a === rootIdx ? -1 : b === rootIdx ? 1 : a - b));
}
function buildDef(ents, idxs, keyOf) {
  const root = ents[idxs[0]], yaw = root.rot[1];
  const toKey = new Map(idxs.map(i => [ents[i].name, keyOf(i)]));
  return idxs.map((i, k) => {
    const e = clone(ents[i]);
    delete e.prefab; delete e.locked; delete e.editorHidden;
    e.name = keyOf(i);
    e.pos = yawOff(e.pos.map((v, j) => v - root.pos[j]), -yaw).map(Math.round);
    e.pos[1] = ents[i].pos[1] - (k ? root.pos[1] : 0);  // the root keeps its height
    e.rot = [e.rot[0], wrap360(e.rot[1] - yaw), e.rot[2]];
    if (k === 0 || !toKey.has(e.parent)) delete e.parent; else e.parent = toKey.get(e.parent);
    for (const a of e.actions || []) if (toKey.has(a.target)) a.target = toKey.get(a.target);
    return e;
  });
}
function uniqueKeys(ents, idxs, keyOf0) {
  const used = new Set(), keys = new Map();
  for (const i of idxs) { const k = freshName(keyOf0(i), used); used.add(k); keys.set(i, k); }
  return i => keys.get(i);
}
// Fresh entities for one instance. pos = root position, yaw = root yaw.
function instantiate(pf, pos, yaw, inst, names) {
  return pf.entities.map((d, k) => {
    const e = clone(d);
    e.prefab = { name: pf.name, inst, key: d.name };
    e.name = names.get(d.name);
    if (k === 0) e.pos = pos.slice();
    else { const o = yawOff(d.pos, yaw); e.pos = [Math.round(pos[0] + o[0]), pos[1] + d.pos[1], Math.round(pos[2] + o[2])]; }
    e.rot = [d.rot[0], wrap360(d.rot[1] + yaw), d.rot[2]];
    if (e.parent) e.parent = names.get(e.parent) ?? e.parent;
    for (const a of e.actions || []) if (names.has(a.target)) a.target = names.get(a.target);
    return e;
  });
}
// Replace one instance with a fresh copy of its definition, in place.
function rebuildInstance(ents, inst, pf) {
  const idxs = instanceMembers(ents, inst);
  if (!idxs.length) return -1;
  const root = ents[instanceRoot(ents, inst)];
  const oldName = new Map(idxs.map(i => [ents[i].prefab.key, ents[i].name]));
  const taken = new Set(ents.filter(e => e.prefab?.inst !== inst).map(e => e.name)), names = new Map();
  for (const d of pf.entities) {
    const n = freshName(oldName.get(d.name) ?? d.name, taken);
    taken.add(n); names.set(d.name, n);
  }
  const fresh = instantiate(pf, root.pos, root.rot[1], inst, names);
  fresh[0].rot = root.rot.slice();
  if (root.parent) fresh[0].parent = root.parent; else delete fresh[0].parent;
  // Outside children of members that no longer exist hang off the root instead.
  const gone = new Set([...oldName.values()].filter(n => ![...names.values()].includes(n)));
  for (const e of ents) if (e.prefab?.inst !== inst && gone.has(e.parent)) e.parent = fresh[0].name;
  const at = Math.min(...idxs);
  for (const i of idxs.slice().reverse()) ents.splice(i, 1);
  ents.splice(at, 0, ...fresh);
  return at;
}
function allInstances(name, skip) {
  const out = [];
  S.project.scenes.forEach((s, si) => {
    const seen = new Set();
    for (const e of s.entities) if (e.prefab?.name === name && e.prefab.inst !== skip && !seen.has(e.prefab.inst)) { seen.add(e.prefab.inst); out.push([si, e.prefab.inst]); }
  });
  return out;
}

function savePrefab(idx) {
  const ents = scene().entities, root = ents[idx];
  if (root.behavior === "player" || root.behavior === "player2") return toast("The player can't be a prefab (there is only one per scene).");
  let name = prompt("Prefab name:", freshName(root.prefab ? root.name.replace(/ \d+$/, "") : root.name, new Set(prefabList().map(p => p.name))));
  if (name === null) return;
  name = name.trim().slice(0, 40);
  if (!name) return;
  if (prefabByName(name)) return toast(`A prefab called "${name}" already exists.`);
  const inst = newInstId(), group = prefabGroup(ents, idx, root.prefab?.inst);
  const keyOf = uniqueKeys(ents, group, i => ents[i].name);
  mutate(() => {
    (S.project.prefabs ||= []).push({ name, entities: buildDef(ents, group, keyOf) });
    for (const i of group) ents[i].prefab = { name, inst, key: keyOf(i) };
  });
  toast(`Saved prefab "${name}" (${group.length} object${group.length === 1 ? "" : "s"}). Place copies from the Assets tab.`, 3500);
}
function placePrefab(name) {
  const pf = prefabByName(name);
  if (!pf) return;
  const ents = scene().entities;
  if (ents.length + pf.entities.length > 256) return toast("Too many objects in this scene (max 256).");
  mutate(() => {
    const t = fromEngine(S.cam.target), taken = new Set(ents.map(e => e.name)), names = new Map();
    for (const d of pf.entities) { const n = freshName(d.name, taken); taken.add(n); names.set(d.name, n); }
    const fresh = instantiate(pf, [snapV(t[0]), pf.entities[0].pos[1], snapV(t[2])], 0, newInstId(), names);
    const first = ents.length;
    ents.push(...fresh);
    S.sel = { kind: "entity", idx: first }; S.multi.clear();
  });
  toast(`Placed "${name}" at the view centre`);
}
function applyPrefab(idx) {
  const ents = scene().entities, tag = ents[idx].prefab, pf = prefabByName(tag.name);
  if (!pf) return toast(`Prefab "${tag.name}" no longer exists — use Unlink.`);
  const rootIdx = instanceRoot(ents, tag.inst), group = prefabGroup(ents, rootIdx, tag.inst);
  const keyOf = uniqueKeys(ents, group, i => ents[i].prefab?.inst === tag.inst ? ents[i].prefab.key : ents[i].name);
  const others = allInstances(tag.name, tag.inst);
  mutate(() => {
    pf.entities = buildDef(ents, group, keyOf);
    const inGroup = new Set(group);
    ents.forEach((e, i) => { if (e.prefab?.inst === tag.inst && !inGroup.has(i)) delete e.prefab; });
    for (const i of group) ents[i].prefab = { name: pf.name, inst: tag.inst, key: keyOf(i) };
    for (const [si, inst] of others) rebuildInstance(S.project.scenes[si].entities, inst, pf);
    S.sel = { kind: "entity", idx: instanceRoot(ents, tag.inst) }; S.multi.clear();
  });
  toast(`Applied to "${pf.name}"${others.length ? ` and updated ${others.length} other instance${others.length === 1 ? "" : "s"}` : ""}`, 3000);
}
function revertPrefab(idx) {
  const ents = scene().entities, tag = ents[idx].prefab, pf = prefabByName(tag.name);
  if (!pf) return toast(`Prefab "${tag.name}" no longer exists — use Unlink.`);
  mutate(() => { const at = rebuildInstance(ents, tag.inst, pf); S.sel = { kind: "entity", idx: at }; S.multi.clear(); });
  toast(`Reverted to "${pf.name}"`);
}
function unlinkPrefab(idx) {
  const ents = scene().entities, inst = ents[idx].prefab.inst;
  mutate(() => ents.forEach(e => { if (e.prefab?.inst === inst) delete e.prefab; }));
  toast("Unlinked: these are plain objects now");
}
function deletePrefab(name) {
  const n = allInstances(name).length;
  if (!confirm(`Delete prefab "${name}"?${n ? ` Its ${n} instance${n === 1 ? "" : "s"} stay in the scenes as plain objects.` : ""}`)) return;
  mutate(() => {
    S.project.prefabs = prefabList().filter(p => p.name !== name);
    for (const s of S.project.scenes) for (const e of s.entities) if (e.prefab?.name === name) delete e.prefab;
  });
}
// Copied groups point at their own copies (parents and action targets), not the originals.
function relinkCopies(oldNames, copies) {
  const map = new Map(oldNames.map((n, k) => [n, copies[k].name]));
  for (const e of copies) {
    if (map.has(e.parent)) e.parent = map.get(e.parent);
    for (const a of e.actions || []) if (map.has(a.target)) a.target = map.get(a.target);
  }
}
// Copies of instance members become new instances (or plain objects if the prefab is unknown).
function retagCopies(list) {
  const map = new Map();
  for (const e of list) {
    if (!e.prefab) continue;
    if (!prefabByName(e.prefab.name)) { delete e.prefab; continue; }
    if (!map.has(e.prefab.inst)) map.set(e.prefab.inst, newInstId());
    e.prefab = { ...e.prefab, inst: map.get(e.prefab.inst) };
  }
}
function prefabSection(e, idx) {
  if (!e.prefab) return el("div", {},
    el("div", { class: "row" }, el("button", { onclick: () => savePrefab(idx), title: "Save this object and its children as a reusable prefab" }, "Save as prefab"),
      el("button", { onclick: addToLibrary, title: "Keep a copy (with children, meshes, scripts and sounds) for any project: Assets tab → Object library" }, "Add to library")));
  const pf = prefabByName(e.prefab.name), ents = scene().entities;
  const n = allInstances(e.prefab.name).length;
  return el("div", { class: "prefabBox" },
    el("div", { class: "field" }, el("span", {}, "Prefab"), el("b", {}, e.prefab.name + (pf ? "" : " (missing!)"))),
    el("div", { class: "help" }, pf ? `${n} instance${n === 1 ? "" : "s"}. Apply copies this group's changes into the prefab and every other instance (each keeps its own position, turn and names).`
      : "The prefab definition is gone. Unlink to keep these as plain objects."),
    el("div", { class: "row" },
      pf ? el("button", { onclick: () => applyPrefab(idx), title: "Update the prefab from this instance" }, "Apply") : null,
      pf ? el("button", { onclick: () => revertPrefab(idx), title: "Throw away this instance's changes" }, "Revert") : null,
      el("button", { onclick: () => unlinkPrefab(idx), title: "Turn this instance into plain objects" }, "Unlink"),
      el("button", { onclick: () => { S.sel = { kind: "entity", idx: instanceRoot(ents, e.prefab.inst) }; S.multi = new Set(instanceMembers(ents, e.prefab.inst)); refreshUI(); }, title: "Select every object of this instance" }, "Select all")));
}
function renderPrefabList() {
  const ul = $("#prefabList");
  if (!ul) return;
  ul.innerHTML = "";
  if (!prefabList().length) ul.append(el("li", { class: "empty" }, "Select an object, then Save as prefab in the inspector."));
  for (const pf of prefabList()) {
    const n = allInstances(pf.name).length;
    ul.append(el("li", { title: "Click to place a copy at the view centre", onclick: () => placePrefab(pf.name) },
      el("span", { class: "pfx" }, "◆"), pf.name,
      el("span", { class: "tag" }, `${pf.entities.length} obj · ${n} placed`),
      el("button", { class: "x", title: "Delete prefab", onclick: ev => { ev.stopPropagation(); deletePrefab(pf.name); } }, "×")));
  }
}

// ------------------------------------------------------- object library --
// Bundles (see makeBundle) kept by the server in the data folder's library/,
// shared by all projects.
async function renderLibrary() {
  const ul = $("#libraryList");
  if (!ul) return;
  let items;
  try { items = await api("/api/library"); } catch { ul.innerHTML = ""; ul.append(el("li", { class: "empty" }, "The library needs the editor's server.")); return; }
  ul.innerHTML = "";
  if (!items.length) ul.append(el("li", { class: "empty" }, "Select objects, then + Add selection to library. Items can be placed in any project."));
  for (const it of items) ul.append(el("li", { title: `Click to place at the view centre${it.from ? ` · from ${it.from}` : ""}${it.scripts.length ? ` · scripts: ${it.scripts.join(", ")}` : ""}`,
    onclick: async () => { try { insertBundle(await api("/api/library/" + encodeURIComponent(it.name)), "Placed"); } catch (e) { toast("Couldn't load: " + e.message); } } },
    el("span", { class: "pfx" }, "▣"), it.name,
    el("span", { class: "tag" }, `${it.objects} obj${it.scripts.length ? ` · ${it.scripts.length} script${it.scripts.length > 1 ? "s" : ""}` : ""}`),
    el("button", { class: "x", title: "Delete from the library", onclick: async ev => {
      ev.stopPropagation();
      if (!confirm(`Delete "${it.name}" from the library?`)) return;
      await api("/api/library/" + encodeURIComponent(it.name) + "/delete", {}); renderLibrary();
    } }, "×")));
}
async function addToLibrary() {
  const sel = selEnts();
  if (!sel.length) return toast("Select the objects to add first.");
  const idxs = withChildren(sel), first = scene().entities[sel[0]];
  let items = [];
  try { items = await api("/api/library"); } catch (e) { return toast("The library needs the editor's server."); }
  const name = (prompt(`Library name for ${idxs.length} object${idxs.length === 1 ? "" : "s"}:`, first.name.replace(/ \d+$/, "")) || "").trim();
  if (!name) return;
  if (!/^[A-Za-z0-9_\- ]{1,48}$/.test(name)) return alert("Use 1–48 letters, numbers, spaces, - and _.");
  if (items.some(x => x.name === name) && !confirm(`Replace "${name}" in the library?`)) return;
  const b = makeBundle(idxs);
  b.from = S.name;
  for (const e of b.ents) delete e.prefab;   // prefabs belong to one project
  await api("/api/library/" + encodeURIComponent(name), b);
  toast(`Added "${name}" to the library (Assets tab)`);
  renderLibrary();
}

function toggleFlag(flag) {
  const sel = selEnts();
  if (!sel.length) return;
  const on = !scene().entities[sel[0]][flag];
  mutate(() => sel.forEach(i => scene().entities[i][flag] = on));
  if (on) { S.sel = { kind: "scene", idx: -1 }; S.multi.clear(); refreshUI(); }
  toast(`${sel.length} ${flag === "locked" ? (on ? "locked" : "unlocked") : (on ? "hidden in editor (Alt+H shows all)" : "shown")}`);
}
function unhideAll() { mutate(() => scene().entities.forEach(e => { delete e.editorHidden; })); }
function alignSelection(axis) {
  const sel = selEnts(), ents = scene().entities;
  if (sel.length < 2) return;
  mutate(() => sel.forEach(i => ents[i].pos[axis] = ents[sel[0]].pos[axis]));
}
function nudge(key, mul) {
  const sel = selEnts();
  if (!sel.length) return;
  const st = Math.max(snapSize(), 1) * mul;
  // Arrow keys move relative to the camera's facing, snapped to the nearest world axis.
  const yaw = S.cam.yaw, fwd = Math.abs(Math.sin(yaw)) > Math.abs(Math.cos(yaw)) ? [Math.sign(Math.sin(yaw)), 0] : [0, Math.sign(Math.cos(yaw))];
  const fx = fwd[0], fz = -fwd[1];                    // engine +z = editor -z
  const right = [-fz, fx];
  const d = { ArrowUp: [fx, 0, fz], ArrowDown: [-fx, 0, -fz], ArrowRight: [right[0], 0, right[1]], ArrowLeft: [-right[0], 0, -right[1]],
    PageUp: [0, 1, 0], PageDown: [0, -1, 0] }[key];
  mutate(() => withChildren(sel).forEach(i => { const e = scene().entities[i]; e.pos = e.pos.map((v, k) => v + d[k] * st); }), { rebuild: false });
  renderInspector();
}
// Put each selected entity on top of the highest solid surface beneath it.
function dropToFloor() {
  const sel = selEnts();
  if (!sel.length) return;
  mutate(() => {
    for (const i of sel) {
      const cs = compileScene(scene(), S.project.meshes, [], 1, [], false), d = cs.ents[i];
      const bottom = d.y + d.by + d.hy;
      let best = null;
      cs.ents.forEach((o, j) => {
        if (j === i) return;
        if (!(o.flags & 1) && o.behavior !== B.MOVER) return;
        if (Math.abs(d.x + d.bx - (o.x + o.bx)) >= d.hx + o.hx || Math.abs(d.z + d.bz - (o.z + o.bz)) >= d.hz + o.hz) return;
        const top = o.y + o.by - o.hy;
        if (top >= bottom - 8 && (best === null || top < best)) best = top;
      });
      const e = scene().entities[i];
      if (best !== null) e.pos[1] -= best - bottom;          // engine y is down
      else e.pos[1] = Math.round(e.pos[1] + bottom);         // nothing below: sit on y=0
    }
  });
}
function viewPreset(k, opposite) {
  const c = S.cam;
  if (k === "1") { c.yaw = opposite ? 0 : Math.PI; c.pitch = 0.12; }
  if (k === "3") { c.yaw = opposite ? -Math.PI / 2 : Math.PI / 2; c.pitch = 0.12; }
  if (k === "7") { c.pitch = 1.45; }
  S.needsRender = true;
}
function playFromHere() {
  const t = S.cam.target;
  startPlay(false, [Math.round(t[0]), Math.round(t[1]) - 120, Math.round(t[2])]);
  toast("Playing from the view centre");
}

// Modal dialog
function showModal(...content) {
  const m = $("#modal"), b = $("#modalBody");
  b.innerHTML = ""; b.append(...content, el("div", { class: "row" }, el("button", { onclick: closeModal }, "Close")));
  m.hidden = false;
}
function closeModal() { $("#modal").hidden = true; }
function showHelp() {
  const rows = [
    ["Click / Ctrl-click", "Select / add or remove (viewport and list)"], ["Shift-click (list)", "Select a range"], ["Ctrl+A, Esc", "Select all, deselect"],
    ["Drag", "Move selection on the ground plane"], ["Shift+drag", "Move up/down"],
    ["W / E / T", "Handles: move along an axis / rotate (Shift = 1° steps) / scale"],
    ["Arrows, PgUp/PgDn", "Nudge by snap size (Shift = ×4)"], ["R / Shift+R", "Rotate 90° / −90°"],
    ["End", "Drop onto the surface below"], ["Ctrl+D", "Duplicate"], ["Ctrl+C / X / V", "Copy / cut / paste (works across projects)"],
    ["Del", "Delete"], ["H / Alt+H", "Hide selection in the editor / show all"], ["L", "Lock (unclickable)"],
    ["F / Home", "Focus selection / frame the scene"], ["1 / 3 / 7 (Ctrl = opposite)", "Front / side / top view"],
    ["Right-drag, Middle-drag, Wheel", "Orbit, pan, zoom"],
    ["P / Shift+P", "Play scene / play from the view centre"], ["Ctrl+S, Ctrl+Z / Ctrl+Y", "Save, undo / redo"],
    ["In play: Arrows/WASD, Space, Q/E, Enter, Esc", "Move, jump (✕), camera (L1/R1), start, stop"],
    ["In play: K, U, I, Z / C, Backspace", "○, □, △, L2 / R2, Select (for scripts)"],
    ["Drag in the entity list", "Drop onto another entity to make it a child; onto empty space to unparent"],
    ["Script editor: Tab / Shift+Tab, Ctrl+/", "Indent / dedent, comment lines"],
    ["Script editor: click a line number", "Set or clear a breakpoint"],
    ["In play: F8, F10, F11, Shift+F11", "Debugger: pause / continue, step over, step in, step out"],
  ];
  showModal(el("h3", {}, "Keyboard shortcuts"),
    el("table", { class: "keys" }, rows.map(([k, v]) => el("tr", {}, el("td", {}, el("kbd", {}, k)), el("td", {}, v)))));
}

// Problems panel
function updateProblems() {
  try { S.problems = validateProject(S.project); } catch (e) { S.problems = [{ level: "error", msg: "Validator crashed: " + e.message }]; }
  for (const sc of S.project.scripts || []) {
    const r = S.scriptRes.get(sc.name);
    if (r && r.src === sc.source && !r.ok) for (const er of r.errors) S.problems.unshift({ level: "error", msg: `Script "${sc.name}" line ${er.line}: ${er.msg}`, script: sc.name, line: er.line });
  }
  updateMemory();
  const errs = S.problems.filter(p => p.level === "error").length, warns = S.problems.filter(p => p.level === "warn").length;
  const b = $("#btnProblems");
  b.textContent = errs ? `✖ ${errs} error${errs > 1 ? "s" : ""}${warns ? `, ${warns} warning${warns > 1 ? "s" : ""}` : ""}` : warns ? `⚠ ${warns} warning${warns > 1 ? "s" : ""}` : `✔ No problems`;
  b.className = errs ? "bad" : warns ? "warn" : "good";
  if (!$("#problemsPanel").hidden) renderProblems();
}
// Memory meter
function updateMemory() {
  try {
    S.mem = memoryEstimate(S.project, scriptList().map(sc => ({ ...(S.scriptRes.get(sc.name) || {}), name: sc.name })));
  } catch (e) { S.mem = null; console.warn("memory estimate failed", e); }
  const b = $("#btnMemory"), m = S.mem;
  if (!m) { b.textContent = "RAM ?"; return; }
  const pct = Math.round(m.ram * 100 / m.ramUsable);
  b.textContent = `RAM ${pct}%`;
  b.className = pct > 100 ? "bad" : pct >= 90 ? "warn" : "";
  const fix = memoryAdvice(m);
  if (pct > 100) S.problems.unshift({ level: "error", msg: `The game needs ${fmtKB(m.ram)} of RAM but the PS1 has ${fmtKB(m.ramUsable)} free. ${fix}`, memory: true });
  else if (pct >= 90) S.problems.unshift({ level: "warn", msg: `RAM is ${pct}% full (${fmtKB(m.ram)} of ${fmtKB(m.ramUsable)}). ${fix}`, memory: true });
}
// Model import dialog: size, triangle budget, texture, live preview.
function showImportModel(model) {
  const full = weld(model).tris.length, img = mainImage(model);
  const missing = model.images.filter(i => !i.blob).map(i => i.name);
  const o = { name: model.name, size: 160, budget: Math.min(full, 300), useTex: img >= 0, texSize: 64, place: true };
  const cv = el("canvas", { width: 320, height: 220, class: "imprev" });
  const info = el("div", { class: "help" });
  let mesh = null, timer = 0;
  const update = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      mesh = toMesh(model, { size: o.size, budget: o.budget });
      drawPreview(cv, mesh);
      info.textContent = `${mesh.faces.length} triangles, ${mesh.verts.length} vertices (the file has ${full}). ` +
        (mesh.faces.length > 600 ? "That's a lot for one PS1 object; the whole screen should stay under about 1,500." : "");
    }, 60);
  };
  const doImport = async () => {
    const m = toMesh(model, { size: o.size, budget: o.budget, image: o.useTex ? img : -1, texture: o.useTex ? S.project.textures.length : -1 });
    m.name = o.name || model.name;
    let tex = null;
    if (o.useTex) {
      if (S.project.textures.length >= 10) return alert("The PS1 build supports up to 10 textures. Untick the texture or delete one first.");
      try { tex = imageToTexture(await loadImage(model.images[img].blob), m.name, o.texSize, false); }
      catch (e) { return alert(e.message); }
    }
    closeModal();
    mutate(() => {
      const p = S.project;
      if (tex) { m.texture = p.textures.length; p.textures.push(tex); } else m.texture = -1;
      p.meshes.push(m);
      if (o.place) {
        const t = S.cam.target, at = fromEngine([snapV(t[0]), 0, snapV(t[2])]);
        at[1] = 0;
        scene().entities.push(newEntity(scene().entities.some(e => e.name === m.name) ? uniqueName(m.name) : m.name, p.meshes.length - 1, "static", at));
        S.sel = { kind: "entity", idx: scene().entities.length - 1 }; S.multi.clear();
      } else S.sel = { kind: "mesh", idx: p.meshes.length - 1 };
    }, { assets: true });
    toast(`Imported "${m.name}": ${m.faces.length} triangles${tex ? " + texture" : ""}`);
  };
  showModal(
    el("h3", {}, "Import model"),
    el("div", { class: "impgrid" }, cv, el("div", {},
      field("Name", el("input", { type: "text", value: o.name, oninput: e => o.name = e.target.value })),
      field("Size", el("input", { type: "number", value: o.size, step: 16, min: 8, onchange: e => { o.size = Math.max(8, +e.target.value || 160); update(); } })),
      field("Triangles", el("input", { type: "range", min: Math.min(full, 12), max: full, value: o.budget, oninput: e => { o.budget = +e.target.value; update(); } })),
      ...(img >= 0 ? [
        field("Texture", el("input", { type: "checkbox", checked: o.useTex, onchange: e => o.useTex = e.target.checked })),
        field("Texture size", el("select", { onchange: e => o.texSize = +e.target.value }, [32, 64, 128].map(n => el("option", { value: n, selected: n === o.texSize }, `${n}×${n}`)))),
      ] : []),
      field("Add to scene", el("input", { type: "checkbox", checked: o.place, onchange: e => o.place = e.target.checked })),
    )),
    info,
    el("div", { class: "help" }, "Size is the longest side in world units (the hero is about 64 tall). Big models are simplified to the triangle count; " +
      "the PS1 has one 16-colour texture per object, so extra materials become flat colours." +
      (missing.length ? ` Not found: ${missing.join(", ")}. Pick the texture files together with the model to use them.` : "")),
    el("div", { class: "row" }, el("button", { class: "primary", onclick: doImport }, "Import")),
  );
  update();
}

// Flat-shaded preview of a mesh on a 2D canvas (painter's algorithm).
function drawPreview(cv, m) {
  const ctx = cv.getContext("2d"), W2 = cv.width, H2 = cv.height;
  ctx.fillStyle = "#15171c"; ctx.fillRect(0, 0, W2, H2);
  const a = 0.6, b = -0.45, ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
  for (const v of m.verts) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], v[i]); hi[i] = Math.max(hi[i], v[i]); }
  const c = lo.map((x, i) => (x + hi[i]) / 2), ext = Math.max(...hi.map((x, i) => x - lo[i])) || 1, sc = Math.min(W2, H2) * 0.8 / ext;
  const P = m.verts.map(v => {
    const x = v[0] - c[0], y = v[1] - c[1], z = v[2] - c[2];
    const x1 = x * ca + z * sa, z1 = -x * sa + z * ca;
    const y2 = y * cb - z1 * sb, z2 = y * sb + z1 * cb;
    return [W2 / 2 + x1 * sc, H2 / 2 - y2 * sc, z2];
  });
  const L = [0.4, 0.8, 0.45], ll = Math.hypot(...L);
  const tris = m.faces.map(f => {
    const [p0, p1, p2] = f.v.map(i => P[i]);
    const u = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]], w = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const nl = Math.hypot(...n) || 1;
    const lit = 0.35 + 0.65 * Math.abs((n[0] * L[0] - n[1] * L[1] + n[2] * L[2]) / (nl * ll));
    return { f, pts: [p0, p1, p2], z: (p0[2] + p1[2] + p2[2]) / 3, lit };
  }).sort((x, y) => y.z - x.z);
  for (const t of tris) {
    const col = (t.f.color || m.color || [200, 200, 200]).map(x => Math.round(Math.min(255, x * t.lit)));
    ctx.fillStyle = ctx.strokeStyle = `rgb(${col})`;
    ctx.beginPath(); ctx.moveTo(t.pts[0][0], t.pts[0][1]); ctx.lineTo(t.pts[1][0], t.pts[1][1]); ctx.lineTo(t.pts[2][0], t.pts[2][1]); ctx.closePath();
    ctx.fill(); ctx.stroke();
  }
}

function showMemory() {
  updateMemory();
  const m = S.mem;
  if (!m) return;
  const bar = (used, total, segs) => el("div", { class: "membar" }, segs.filter(([, v]) => v > 0).map(([cls, v, label]) =>
    el("span", { class: "seg " + cls, style: `width:${Math.min(100, v * 100 / total)}%`, title: `${label}: ${fmtKB(v)}` })));
  const line = (label, used, total) => el("div", { class: "memline" }, el("b", {}, label),
    el("span", { class: used > total ? "bad" : "" }, `${fmtKB(used)} of ${fmtKB(total)} (${Math.round(used * 100 / total)}%)`));
  const P = m.parts;
  const ramSegs = [["engine", P.engine, "Engine code and work buffers"], ["meshes", P.meshes, "Meshes"], ["textures", P.textures, "Textures"],
    ["sounds", P.sounds, "Sounds"], ["scenes", P.scenes + P.scripts, "Levels and scripts"], ["buffer", P.buffer, "CD load buffer"]];
  const legend = el("table", { class: "memlegend" }, ramSegs.filter(([, v]) => v > 0).map(([cls, v, label]) =>
    el("tr", {}, el("td", {}, el("span", { class: "sw " + cls })), el("td", {}, label), el("td", { class: "num" }, fmtKB(v)))));
  showModal(el("h3", {}, "PS1 memory"),
    line("Main RAM", m.ram, m.ramUsable), bar(m.ram, m.ramUsable, ramSegs), legend,
    el("p", { class: "help" }, `The PS1 has ${fmtKB(RAM_TOTAL)} of RAM; ${fmtKB(RAM_KERNEL)} belong to the BIOS and ${fmtKB(RAM_STACK)} are kept for the stack. `,
      m.disc ? `Textures, sounds and meshes load from GAME.DAT on the disc, so only one level's meshes are in RAM at a time (the biggest level needs ${fmtKB(m.biggestLevel)}).`
        : m.discSaving > 0 ? `Everything is inside the program. "Load data from CD" in Game settings would free about ${fmtKB(m.discSaving)}.` : "Everything is inside the program.",
      " This estimate matches real builds to within a few hundred bytes; Build PS1 Disc prints the exact figure."),
    line("Video RAM", m.vram, m.vramTotal), bar(m.vram, m.vramTotal, [["engine", m.vram, "Screen buffers, font and texture pages"]]),
    el("p", { class: "help" }, "Two 320×240 screen buffers, the font and one page per texture (at most 10)."),
    line("Sound RAM", m.spu, m.spuTotal), bar(m.spu, m.spuTotal, [["sounds", m.spu, "Sounds"]]),
    el("p", { class: "help" }, "All sounds are loaded into the sound chip's memory at boot. Shorten music or lower its sample rate if this is full."));
}
function renderProblems() {
  const ul = $("#problemList");
  ul.innerHTML = "";
  if (!S.problems.length) ul.append(el("li", {}, "Nothing to report — ready to build."));
  for (const pr of S.problems) {
    ul.append(el("li", { class: pr.level, onclick: () => gotoProblem(pr) },
      el("span", { class: "lvl" }, { error: "✖", warn: "⚠", info: "ℹ" }[pr.level]),
      pr.scene !== undefined && pr.scene !== S.scene ? el("span", { class: "tag" }, `scene ${pr.scene + 1}`) : null, pr.msg));
  }
}
function gotoProblem(pr) {
  if (pr.memory) return showMemory();
  if (pr.script !== undefined) return openScript(pr.script, pr.line);
  if (pr.scene !== undefined && pr.scene !== S.scene) { S.scene = pr.scene; frameScene(); }
  if (pr.entity !== undefined) { select("entity", pr.entity); focusSelected(); }
  else if (pr.mesh !== undefined) { switchTab("assets"); select("mesh", pr.mesh); }
  else if (pr.texture !== undefined) { switchTab("assets"); select("texture", pr.texture); }
  else if (pr.sound !== undefined) { switchTab("audio"); select("sound", pr.sound); }
  else if (pr.game) select("game", -1);
  else select("scene", -1);
}
function switchTab(name) {
  $$(".tabs button").forEach(x => x.classList.toggle("active", x.dataset.tab === name));
  $$(".tab").forEach(t => t.classList.toggle("active", t.id === "tab-" + name));
  if (name === "assets") renderLibrary();
}

// Project files
async function saveAs() {
  const name = prompt("Save a copy as (letters, numbers, - and _):", S.name + "-copy");
  if (!name) return;
  if (!/^[A-Za-z0-9_\- ]{1,48}$/.test(name)) return alert("Invalid name");
  const names = await api("/api/projects");
  if (names.includes(name) && !confirm(`"${name}" exists. Overwrite it?`)) return;
  const old = S.name;
  S.name = name; S.project.name = name;
  await saveProject();
  await api("/api/project/" + encodeURIComponent(name) + "/copyaudio", { from: old });
  localStorage.removeItem("psxforge.autosave." + old);
  await refreshProjectList();
}
// Desktop app (psxforge.py): native Save dialogs and file manager via pywebview.
const desktop = () => window.pywebview && window.pywebview.api;
function initDesktop() {
  if (!desktop()) return;
  document.body.classList.add("desktop");
  $("#btnFolder").hidden = false;
  $("#btnAppSettings").hidden = false;
  $("#btnDownload").title = "Save a copy of the project file (backup / share)";
}
// App settings (desktop app only): PS1 SDK, compiler and emulator, picked with native dialogs.
async function showAppSettings(st) {
  st = st || await desktop().get_settings();
  const dot = (ok, yes, no) => el("span", { class: ok ? "ok" : "bad" }, ok ? "● " + yes : "● " + no);
  const apply = async p => { showAppSettings(await p); checkSDK(); };
  const row = (label, value, status, buttons) => el("div", { class: "setrow" },
    el("div", { class: "setlbl" }, label), el("div", { class: "setval", title: value || "" }, value ? el("bdi", { dir: "ltr" }, value) : value === null ? "" : el("i", {}, "auto-detect")),
    el("div", { class: "setbtns" }, ...buttons), el("div", { class: "setstat" }, status));
  showModal(el("h3", {}, "App settings"),
    el("p", { class: "help" }, "Editing, Play and Export C work without any of these. Building a PS1 disc needs PSn00bSDK, its MIPS compiler and CMake."),
    row("PSn00bSDK folder", st.sdk_path, dot(!!st.sdk, "found", "not found"), [
      el("button", { onclick: () => apply(desktop().choose_folder("sdk")) }, "Browse…"),
      st.sdk_path ? el("button", { onclick: () => apply(desktop().clear_setting("sdk")) }, "Auto") : null]),
    row("MIPS compiler folder", st.toolchain, dot(st.compiler, st.target + "-gcc found", st.target + "-gcc not found"), [
      el("button", { onclick: () => apply(desktop().choose_folder("toolchain")) }, "Browse…"),
      st.toolchain ? el("button", { onclick: () => apply(desktop().clear_setting("toolchain")) }, "Auto") : null]),
    row("CMake", null, dot(st.cmake, "found", "not found — install from cmake.org"), []),
    row("Emulator", st.emulator_cmd, dot(!!st.emulator, st.emulator || "", "none — Build & Run hidden"), [
      el("button", { onclick: () => apply(desktop().choose_emulator()) }, "Browse…"),
      st.emulator_cmd ? el("button", { onclick: () => apply(desktop().clear_setting("emulator")) }, "Clear") : null]),
    row("Projects", st.projects, "", [el("button", { onclick: () => desktop().open_folder("projects") }, "Open")]),
    el("p", { class: "help" }, "Pick the folder you installed PSn00bSDK into (it contains lib/libpsn00b). If the compiler isn't on your PATH, pick the folder that contains mipsel-none-elf-gcc. For the emulator, pick DuckStation or PCSX-Redux."));
}
async function desktopSave(promise) {
  try {
    const r = await promise;
    if (r && r.ok) toast("Saved " + r.path, 3500);
    else if (r && r.error) toast("Error: " + r.error, 4000);
  } catch (e) { toast("Error: " + e.message, 4000); }
}
function downloadProject() {
  if (desktop()) return desktopSave(desktop().save_text(`${S.name}.psxforge.json`, JSON.stringify(S.project, null, 1)));
  const blob = new Blob([JSON.stringify(S.project, null, 1)], { type: "application/json" });
  const a = el("a", { href: URL.createObjectURL(blob), download: `${S.name}.psxforge.json` });
  document.body.append(a); a.click(); a.remove();
}
async function importProject(file) {
  let proj;
  try { proj = JSON.parse(await file.text()); } catch { return alert("Not a valid project file."); }
  if (!proj.scenes || !proj.meshes) return alert("That file isn't a PSXForge project.");
  proj.textures ||= [];
  const name = prompt("Import as project name:", (proj.name || file.name.replace(/\..*$/, "")).replace(/[^A-Za-z0-9_\- ]/g, "").slice(0, 48) || "imported");
  if (!name || !/^[A-Za-z0-9_\- ]{1,48}$/.test(name)) return;
  if (S.dirty && !confirm("Discard unsaved changes?")) return;
  await api("/api/project/" + encodeURIComponent(name), proj);
  S.dirty = false;
  await refreshProjectList();
  await openProject(name);
}

// ------------------------------------------------------------------ build --
let polling = null;
async function runBuild(kind, run = false) {
  try {
    await saveProject();
    $("#logPanel").hidden = false; layoutViewport();
    $("#log").textContent = kind === "build" ? "Building PS1 executable...\n" : "Exporting...\n";
    $("#downloads").innerHTML = "";
    await api(`/api/${kind}/${encodeURIComponent(S.name)}`, S.project);
    clearInterval(polling);
    polling = setInterval(async () => {
      const j = await api(`/api/build/${encodeURIComponent(S.name)}/log`);
      const log = $("#log");
      log.textContent = j.log.join("\n");
      log.scrollTop = log.scrollHeight;
      if (j.done) {
        clearInterval(polling);
        const d = $("#downloads");
        d.innerHTML = "";
        if (j.ok) {
          const link = f => el("a", { href: `/api/download/${encodeURIComponent(S.name)}/${encodeURIComponent(f)}`,
            onclick: ev => { if (desktop()) { ev.preventDefault(); desktopSave(desktop().save_build_file(S.name, f)); } } }, f);
          for (const f of j.files) d.append(link(f));
          d.append(link("source.zip"));
          if (desktop()) d.append(el("button", { title: "Show the build output in the file manager", onclick: () => desktop().open_folder("build", S.name) }, "📂 Folder"));
          if (kind === "build" && S.emulator) d.append(el("button", { onclick: () => runEmulator() }, "▶ Run in emulator"));
          if (run) runEmulator();
          else toast(kind === "build" ? "Build finished — download the .bin/.cue or .exe" : "Exported");
        } else toast("Build failed — see log", 4000);
      }
    }, 400);
  } catch (e) { toast("Error: " + e.message, 4000); }
}

async function runEmulator() {
  try { await api(`/api/run/${encodeURIComponent(S.name)}`, {}); toast("Launched " + S.emulator); }
  catch (e) { toast("Couldn't launch the emulator: " + e.message, 5000); }
}
async function checkSDK() {
  try {
    const s = await api("/api/status");
    S.emulator = s.emulator;
    $("#btnBuildRun").hidden = !(s.sdk && s.emulator);
    $("#btnBuildRun").title = s.emulator ? `Build, then open the disc in ${s.emulator}` : "";
    const missing = [!s.compiler && `${s.target}-gcc`, s.cmake === false && "CMake"].filter(Boolean);
    $("#sdkStatus").innerHTML = !s.sdk
      ? `<span class="bad">●</span> PSn00bSDK not found — Build disabled, Export works`
      : missing.length ? `<span class="warn">●</span> PSn00bSDK found, but ${missing.join(" and ")} not found`
      : `<span class="ok">●</span> PSn00bSDK ready (${s.target})`;
    $("#btnBuild").disabled = !s.sdk;
  } catch { $("#sdkStatus").textContent = "server offline"; }
}

// ------------------------------------------------------------- scene tree --
// Parents are referenced by name (entity.parent); positions stay in world space.
function parentIdx(ents, i) {
  const pn = ents[i].parent;
  if (!pn || ents[i].behavior === "player" || ents[i].behavior === "player2") return -1;
  const j = ents.findIndex(x => x.name === pn);
  return j === i ? -1 : j;
}
// Every descendant of the given entities (not the entities themselves).
function descendants(ents, roots) {
  const rs = new Set(roots), out = new Set();
  ents.forEach((_, i) => {
    if (rs.has(i)) return;
    let j = parentIdx(ents, i), guard = 0;
    while (j >= 0 && guard++ <= MAX_DEPTH) { if (rs.has(j)) { out.add(i); break; } j = parentIdx(ents, j); }
  });
  return out;
}
const withChildren = idxs => [...new Set([...idxs, ...descendants(scene().entities, idxs)])];

function reparent(idxs, target) {
  const ents = scene().entities;
  const ok = idxs.filter(i => i !== target && !["player", "player2"].includes(ents[i].behavior) && !descendants(ents, [i]).has(target));
  if (!ok.length) { toast(target >= 0 ? "Can't put an object inside itself or its own children." : "Nothing to move."); return; }
  if (target >= 0 && ents.filter(x => x.name === ents[target].name).length > 1) toast(`Several objects are named "${ents[target].name}": rename it so children find the right parent.`, 3500);
  mutate(() => ok.forEach(i => { if (target >= 0) ents[i].parent = ents[target].name; else delete ents[i].parent; }));
  if (target >= 0) S.collapsed.delete(S.scene + ":" + ents[target].name);
}
function renameEntity(e, v) {
  const old = e.name, ents = scene().entities;
  e.name = v;
  if (!old || old === v || ents.some(x => x !== e && x.name === old)) return;
  for (const x of ents) {
    if (x.parent === old) x.parent = v;
    for (const a of x.actions || []) if (a.target === old) a.target = v;
  }
}

function renderEntityTree() {
  const list = $("#entityList"), ents = scene().entities;
  list.innerHTML = "";
  const filt = ($("#entityFilter").value || "").toLowerCase();
  const rows = [];
  if (filt) {
    ents.forEach((e, i) => { if (e.name.toLowerCase().includes(filt) || e.behavior.includes(filt) || (e.script || "").toLowerCase().includes(filt)) rows.push([i, 0, false]); });
  } else {
    const kids = ents.map(() => []), roots = [], seen = new Set();
    ents.forEach((_, i) => { const p = parentIdx(ents, i); (p >= 0 ? kids[p] : roots).push(i); });
    const visit = (i, d) => {
      if (seen.has(i)) return;
      seen.add(i);
      const closed = S.collapsed.has(S.scene + ":" + ents[i].name);
      rows.push([i, d, kids[i].length ? (closed ? "closed" : "open") : false]);
      if (!closed) kids[i].forEach(k => visit(k, d + 1));
      else descendants(ents, [i]).forEach(k => seen.add(k));
    };
    roots.forEach(i => visit(i, 0));
    ents.forEach((_, i) => { if (!seen.has(i)) visit(i, 0); });   // cycles: show them flat
  }
  for (const [i, depth, twist] of rows) {
    const e = ents[i];
    const [, color] = BEH_INFO[e.behavior] || BEH_INFO.static;
    const icon = (on, txt, title, flag) => el("span", { class: "icon" + (on ? " on" : ""), title,
      onclick: ev => { ev.stopPropagation(); mutate(() => { e[flag] = !e[flag]; }); } }, txt);
    const li = el("li", { class: (isSel(i) ? "sel" : "") + (e.editorHidden ? " ghost" : ""), draggable: "true",
      style: depth ? `padding-left:${6 + depth * 14}px` : null,
      onclick: ev => select("entity", i, ev.ctrlKey || ev.metaKey, ev.shiftKey),
      ondblclick: () => { select("entity", i); focusSelected(); },
      ondragstart: ev => { S.dragEnts = isSel(i) ? selEnts() : [i]; ev.dataTransfer.setData("text/plain", e.name); ev.dataTransfer.effectAllowed = "move"; },
      ondragend: () => { S.dragEnts = null; },
      ondragover: ev => { if (S.dragEnts) { ev.preventDefault(); ev.stopPropagation(); li.classList.add("drop-into"); } },
      ondragleave: () => li.classList.remove("drop-into"),
      ondrop: ev => { ev.preventDefault(); ev.stopPropagation(); li.classList.remove("drop-into"); if (S.dragEnts) reparent(S.dragEnts, i); S.dragEnts = null; } },
      el("span", { class: "twist", onclick: ev => {
        if (!twist) return;
        ev.stopPropagation();
        const k = S.scene + ":" + e.name;
        S.collapsed.has(k) ? S.collapsed.delete(k) : S.collapsed.add(k);
        renderEntityTree();
      } }, twist === "open" ? "▾" : twist === "closed" ? "▸" : ""),
      el("span", { class: "dot", style: `background:${color}` }), el("span", { class: "nm" }, e.name),
      e.script ? el("span", { class: "scr", title: "Script: " + e.script }, "📜") : null,
      e.prefab ? el("span", { class: "pfx", title: "Prefab: " + e.prefab.name }, "◆") : null,
      el("span", { class: "tag" }, e.behavior),
      icon(e.editorHidden, e.editorHidden ? "◌" : "◉", "Hide in editor (H)", "editorHidden"),
      icon(e.locked, e.locked ? "🔒" : "·", "Lock: can't be clicked in the viewport (L)", "locked"));
    list.append(li);
  }
}

function parentField(e, idx) {
  if (e.behavior === "player" || e.behavior === "player2") return el("div", { class: "help" }, "The player can't have a parent (but other objects can be children of the player).");
  const ents = scene().entities, desc = descendants(ents, [idx]);
  const opts = [["", "(none — top level)"]];
  ents.forEach((x, i) => { if (i !== idx && !desc.has(i)) opts.push([x.name, x.name]); });
  if (e.parent && !opts.some(o => o[0] === e.parent)) opts.push([e.parent, e.parent + " (missing!)"]);
  return el("div", {},
    field("Parent", el("select", { onchange: ev => { const v = ev.target.value; mutate(() => { if (v) e.parent = v; else delete e.parent; }); } },
      opts.map(([v, l]) => el("option", { value: v, selected: v === (e.parent || "") }, l)))),
    el("div", { class: "help" }, "Children follow their parent as it moves and turns, in Play and on the PS1. Drag entities in the list to reparent."));
}

// ---------------------------------------------------------------- scripts --
const scriptList = () => S.project.scripts || [];
const scriptByName = n => scriptList().find(s => s.name === n);
const soundNames = () => resolveSounds(S.project).sounds.map(s => s.name);
let codeEd = null, compileTimer = null, varSig = "";

function resetScriptUI() {
  S.openScripts = []; S.scriptRes.clear(); S.scriptVars.clear(); S.collapsed.clear();
  showCenter(null);
}
async function compileProject() {
  const list = scriptList().map(s => ({ name: s.name, source: s.source || "" }));
  if (!list.length) return [];
  const res = await compileScripts(list, soundNames());
  res.forEach((r, i) => {
    r.src = list[i].source;
    S.scriptRes.set(r.name, r);
    if (r.ok) S.scriptVars.set(r.name, r.vars);
  });
  return res;
}
function scheduleScriptCompile(delay = 300) {
  clearTimeout(compileTimer);
  compileTimer = setTimeout(async () => {
    try { await compileProject(); } catch { $("#scriptStatus").textContent = "compiler unreachable (is server.py running?)"; return; }
    refreshScriptViews();
  }, delay);
}
function refreshScriptViews() {
  renderCenterTabs(); renderScriptList(); updateScriptPane(); updateProblems(); refreshDebug();
  // exported vars changed: refresh the inspector (unless the user is typing in it)
  const sig = JSON.stringify([...S.scriptVars].map(([n, v]) => [n, v.filter(x => x.export)]));
  if (sig !== varSig) { varSig = sig; if (!$("#inspector").contains(document.activeElement)) renderInspector(); }
}

function renderCenterTabs() {
  const bar = $("#centerTabs");
  bar.innerHTML = "";
  if (!S.openScripts.length) { bar.hidden = true; return; }
  bar.hidden = false;
  const tab = (label, active, onclick, onclose, bad) => el("div", { class: "ctab" + (active ? " active" : "") + (bad ? " bad" : ""), onclick,
    onauxclick: ev => { if (ev.button === 1 && onclose) { ev.preventDefault(); onclose(); } } },
    label, onclose ? el("span", { class: "x", title: "Close", onclick: ev => { ev.stopPropagation(); onclose(); } }, "✕") : null);
  bar.append(tab("🎬 Scene", S.centerTab === null, () => showCenter(null)));
  for (const n of S.openScripts) {
    const r = S.scriptRes.get(n), sc = scriptByName(n);
    bar.append(tab("📜 " + n, S.centerTab === n, () => showCenter(n), () => closeScript(n), r && sc && r.src === sc.source && !r.ok));
  }
}
function showCenter(name) {
  if (name !== null && !scriptByName(name)) name = null;
  S.centerTab = name;
  S.openScripts = S.openScripts.filter(n => scriptByName(n));
  $("#scriptPane").hidden = name === null;
  $("#viewportWrap").hidden = name !== null;
  renderCenterTabs(); renderScriptList();
  if (name === null) layoutViewport();
  else updateScriptPane(true);
}
function openScript(name, line) {
  if (!scriptByName(name)) return;
  if (S.game) stopPlay();
  if (!S.openScripts.includes(name)) S.openScripts.push(name);
  showCenter(name);
  if (line) codeEd.gotoLine(line); else codeEd.focus();
}
function closeScript(name) {
  S.openScripts = S.openScripts.filter(n => n !== name);
  if (S.centerTab === name) showCenter(S.openScripts.at(-1) ?? null); else renderCenterTabs();
}
function onScriptInput(text) {
  const sc = scriptByName(S.centerTab);
  if (!sc) return;
  // one undo step per burst of typing
  if (!S.scriptEditGroup) { S.undo.push(snapshot()); if (S.undo.length > 120) S.undo.shift(); S.redo.length = 0; }
  clearTimeout(S.scriptEditGroup);
  S.scriptEditGroup = setTimeout(() => { S.scriptEditGroup = null; }, 1200);
  sc.source = text;
  S.dirty = true; updateTitle(); scheduleAutosave();
  const st = $("#scriptStatus"); st.className = "dim"; st.textContent = "checking…";
  scheduleScriptCompile(350);
}
function updateScriptPane(load = false) {
  const name = S.centerTab;
  if (name === null) return;
  const sc = scriptByName(name);
  if (!sc) return showCenter(null);
  if (!codeEd) codeEd = new CodeEditor($("#codeHost"), { onInput: onScriptInput, onGutter: n => toggleBreakpoint(S.centerTab, n) });
  if (load || codeEd.value !== (sc.source || "")) codeEd.setValue(sc.source || "");
  markDebugLines();
  $("#scriptTitle").textContent = "📜 " + name;
  const r = S.scriptRes.get(name), st = $("#scriptStatus"), ul = $("#scriptErrors");
  if (!r || r.src !== sc.source) { st.className = "dim"; st.textContent = "checking…"; return; }
  const users = S.project.scenes.reduce((a, s2) => a + s2.entities.filter(e => e.script === name).length, 0);
  if (r.ok) { st.className = "ok"; st.textContent = `✔ compiles · ${r.code.length} bytes · used by ${users} object${users === 1 ? "" : "s"}`; }
  else { st.className = "bad"; st.textContent = `✖ ${r.errors.length} error${r.errors.length > 1 ? "s" : ""}`; }
  codeEd.setErrors(r.errors);
  ul.innerHTML = "";
  for (const er of r.errors) ul.append(el("li", { onclick: () => codeEd.gotoLine(er.line, er.col) }, `✖ line ${er.line}: ${er.msg}`));
  for (const w of r.warnings || []) ul.append(el("li", { class: "warn", onclick: () => codeEd.gotoLine(w.line, w.col) }, `⚠ line ${w.line}: ${w.msg}`));
}
function renderScriptList() {
  const ul = $("#scriptList");
  if (!ul || !S.project) return;
  ul.innerHTML = "";
  for (const sc of scriptList()) {
    const r = S.scriptRes.get(sc.name), bad = r && r.src === sc.source && !r.ok;
    const users = S.project.scenes.reduce((a, s2) => a + s2.entities.filter(e => e.script === sc.name).length, 0);
    ul.append(el("li", { class: S.centerTab === sc.name ? "sel" : "", onclick: () => openScript(sc.name), title: bad ? "Has errors" : "" },
      el("span", { class: "scr" }, bad ? "✖" : "📜"), el("span", { class: "nm" }, sc.name),
      el("span", { class: "tag" }, `${users} obj`),
      el("span", { class: "icon", title: "Rename", onclick: ev => { ev.stopPropagation(); renameScript(sc.name); } }, "✎"),
      el("span", { class: "icon", title: "Delete", onclick: ev => { ev.stopPropagation(); deleteScript(sc.name); } }, "🗑")));
  }
  if (!scriptList().length) ul.append(el("li", { class: "ghost" }, "No scripts yet"));
}
function cleanScriptName(n) { return String(n || "").trim().replace(/[^A-Za-z0-9_ \-]/g, "").slice(0, 32); }
function newScript(attach = null) {
  const base = attach ? cleanScriptName(scene().entities[attach[0]].name.replace(/ \d+$/, "")).toLowerCase().replace(/ /g, "_") : "script";
  let name = base, n = 2;
  while (scriptByName(name)) name = `${base}_${n++}`;
  name = cleanScriptName(prompt("Name of the new script:", name));
  if (!name) return renderInspector();
  if (scriptByName(name)) { alert(`There is already a script called "${name}".`); return renderInspector(); }
  mutate(() => {
    (S.project.scripts ||= []).push({ name, source: SCRIPT_TEMPLATE(name) });
    if (attach) for (const i of attach) scene().entities[i].script = name;
  });
  scheduleScriptCompile(0);
  openScript(name);
}
// Ready-made scripts in editor/static/kits/ (see README: Battles and random encounters)
async function kitScript(kit) {
  let src;
  try {
    const r = await fetch(`kits/${kit}.psx`);
    if (!r.ok) throw new Error(r.status);
    src = await r.text();
  } catch (e) { return toast(`Couldn't load the ${kit} kit script.`); }
  let name = kit, n = 2;
  while (scriptByName(name)) name = `${kit}_${n++}`;
  name = cleanScriptName(prompt("Name of the new script:", name));
  if (!name) return;
  if (scriptByName(name)) return alert(`There is already a script called "${name}".`);
  mutate(() => { (S.project.scripts ||= []).push({ name, source: src }); });
  scheduleScriptCompile(0);
  openScript(name);
}
function renameScript(old) {
  const name = cleanScriptName(prompt("Rename script:", old));
  if (!name || name === old) return;
  if (scriptByName(name)) return alert(`There is already a script called "${name}".`);
  mutate(() => {
    scriptByName(old).name = name;
    for (const s2 of S.project.scenes) for (const e of s2.entities) if (e.script === old) e.script = name;
  });
  S.openScripts = S.openScripts.map(n => n === old ? name : n);
  if (S.centerTab === old) S.centerTab = name;
  S.scriptRes.delete(old); S.scriptVars.delete(old);
  showCenter(S.centerTab); scheduleScriptCompile(0);
}
function deleteScript(name) {
  const users = S.project.scenes.reduce((a, s2) => a + s2.entities.filter(e => e.script === name).length, 0);
  if (!confirm(users ? `Delete script "${name}"? ${users} object${users > 1 ? "s" : ""} will lose it.` : `Delete script "${name}"?`)) return;
  mutate(() => {
    S.project.scripts = scriptList().filter(s2 => s2.name !== name);
    for (const s2 of S.project.scenes) for (const e of s2.entities) if (e.script === name) { delete e.script; delete e.vars; }
  });
  closeScript(name);
}

// Inspector: script picker + exported variables. ents = indices (several for multi-select).
function scriptSection(e, idxs) {
  const ents = idxs.map(i => scene().entities[i]);
  const cur = e ? (e.script || "") : (ents.every(x => (x.script || "") === (ents[0].script || "")) ? ents[0].script || "" : "__mixed");
  const opts = [...(cur === "__mixed" ? [["__mixed", "(mixed)"]] : []), ["", "(none)"], ...scriptList().map(s2 => [s2.name, s2.name]), ["__new", "+ New script…"]];
  const box = el("div", {},
    field("Script", el("select", { onchange: ev => {
      const v = ev.target.value;
      if (v === "__new") return newScript(idxs);
      if (v === "__mixed") return;
      mutate(() => ents.forEach(x => { if (v) { if (x.script !== v) delete x.vars; x.script = v; } else { delete x.script; delete x.vars; } }));
    } }, opts.map(([v, l]) => el("option", { value: v, selected: v === cur }, l)))));
  if (!e || !e.script) {
    if (e) box.append(el("div", { class: "help" }, "Attach a script to give this object custom behaviour (runs next to its behaviour)."));
    return box;
  }
  const sc = scriptByName(e.script);
  if (!sc) { box.append(el("div", { class: "help" }, `Script "${e.script}" doesn't exist any more.`)); return box; }
  const r = S.scriptRes.get(e.script), vars = S.scriptVars.get(e.script);
  if (r && r.src === sc.source && !r.ok) box.append(el("div", { class: "help", style: "color:var(--red)" }, "This script has errors; open it to fix them."));
  if (!vars) { box.append(el("div", { class: "help" }, "Compiling…")); scheduleScriptCompile(0); }
  else {
    const ex = vars.filter(v => v.export);
    for (const v of ex) {
      const over = e.vars && Object.prototype.hasOwnProperty.call(e.vars, v.name);
      box.append(el("div", { class: "varrow" }, el("span", { title: `export var ${v.name} = ${v.default}` }, v.name),
        el("input", { type: "number", step: 1, value: over ? e.vars[v.name] : v.default, class: over ? "over" : "", title: over ? "Set for this object" : "Script default",
          onchange: ev => mutate(() => { (e.vars ||= {})[v.name] = Math.trunc(+ev.target.value || 0); }) }),
        over ? el("button", { title: "Back to the script's default", onclick: () => mutate(() => { delete e.vars[v.name]; if (!Object.keys(e.vars).length) delete e.vars; }) }, "↺") : el("span")));
    }
    if (!ex.length) box.append(el("div", { class: "help" }, "Values declared with “export var” in the script can be set per object here."));
  }
  box.append(el("div", { class: "row" }, el("button", { onclick: () => openScript(e.script) }, "Open script")));
  return box;
}

function renderApiPanel() {
  const ref = reference(), p = $("#apiPanel");
  if (!ref || !p) return;
  p.innerHTML = "";
  const ins = txt => {
    if (!codeEd || S.centerTab === null) return;
    const ta = codeEd.ta;
    codeEd.insert(txt, ta.selectionStart, ta.selectionEnd);
    ta.focus();
  };
  const sect = (title, items) => { p.append(el("div", { class: "sub" }, title)); items.forEach(x => p.append(x)); };
  sect("Callbacks", ref.callbacks.map(c => el("div", { class: "api", title: "Insert", onclick: () => ins(`func ${c}(${c === "_on_choice" ? "i" : c.startsWith("_on") ? "other" : ""}):\n    pass\n`) }, `func ${c}()`,
    el("small", {}, { _ready: "once, when the stage starts", _process: "every frame", _on_enter: "player starts touching", _on_exit: "player stops touching", _on_interact: "player presses ✕ while touching", _on_choice: "the answer to ask(): 0 = first option" }[c] || ""))));
  sect("Functions", Object.entries(ref.builtins).map(([n, doc]) => el("div", { class: "api", onclick: () => ins(n + "(") }, n, el("small", {}, doc))));
  sect("Object properties", Object.entries(ref.props).map(([n, rw]) => el("div", { class: "api", onclick: () => ins(n) }, n, el("small", {}, rw ? "read / write · self or obj." + n : "read only"))));
  sect("Game values", Object.entries(ref.globals).map(([n, rw]) => el("div", { class: "api", onclick: () => ins(n) }, n, el("small", {}, rw ? "read / write" : "read only"))));
  sect("Constants", [el("div", { class: "api" }, ref.constants.join(" "))]);
}

function showScriptReference() {
  const ref = reference();
  const code = t => el("pre", {}, t);
  showModal(el("div", { class: "refdoc" },
    el("h3", {}, "PSXScript reference"),
    el("p", { class: "help" }, "A small Python/GDScript-style language compiled to bytecode. The same bytecode runs in Play mode and in the PS1 runtime's VM. Numbers are whole 32-bit integers (no floats): positions are in world units, angles in degrees, sin/cos return −4096…4096 (ONE)."),
    code(`# variables kept per object. "export" ones show in the Inspector
export var speed = 3
var timer = 0
var door = null

func _ready():
    door = find("Door")            # look up another object by name

func _process():
    timer += 1
    ry += speed                    # spin (degrees per frame)
    y = start_y + sin(timer * 4) * 20 / ONE
    if pressed(CROSS) and touching(self, player):
        message("THE DOOR OPENS")
        door.active = false

func _on_enter(other):            # other == the player
    score += 10
    play_sound("coin")
    destroy(self)`),
    el("p", { class: "help" }, "Control flow: if / elif / else, while, for i in range(n) or range(a, b), break, continue, return, pass. Operators: + − * / % (integer), == != < <= > >=, and or not, & | ^ << >> ~. Write obj.prop to use another object's properties; self is this object, player is the player."),
    ref ? el("table", {}, Object.entries(ref.builtins).map(([n, d]) => el("tr", {}, el("td", {}, n), el("td", {}, d)))) : el("p", {}, "(start server.py to see the function list)"),
    ref ? el("p", { class: "help" }, "Properties: " + Object.keys(ref.props).join(", ") + ". Game values: " + Object.keys(ref.globals).join(", ") + ". Pad buttons for btn()/pressed(): " + ref.constants.filter(c => /^[A-Z][A-Z0-9]+$/.test(c) && c !== "ONE").join(", ") + ".") : null));
}

// --------------------------------------------------------------- debugger --
// Play mode records every script line it runs while breakpoints are set (vm.js
// dbgEvent). After a frame that hit one, the game pauses and the debugger
// walks through that frame's recorded lines; stepping past its end runs on.
function bpMap() {
  if (S.bpsFor !== S.name) {
    S.bpsFor = S.name; S.bps = new Map();
    try { for (const [n, l] of JSON.parse(localStorage.getItem("psxforge.bp." + (S.name || "untitled")) || "[]")) S.bps.set(n, new Set(l)); } catch { /* none */ }
  }
  return S.bps;
}
function saveBps() {
  localStorage.setItem("psxforge.bp." + (S.name || "untitled"),
    JSON.stringify([...bpMap()].filter(([n, set]) => set.size && scriptByName(n)).map(([n, set]) => [n, [...set].sort((a, b) => a - b)])));
}
const bpCount = () => [...bpMap()].reduce((a, [n, set]) => a + (scriptByName(n) ? set.size : 0), 0);
const isBp = e => !!bpMap().get(e.script)?.has(e.line);
function toggleBreakpoint(name, line) {
  if (!name) return;
  const set = bpMap().get(name) || new Set();
  if (!set.has(line)) {
    // snap to the next line that has code
    const r = S.scriptRes.get(name), sc = scriptByName(name);
    if (r && r.ok && sc && r.src === sc.source) {
      const n = [...new Set((r.lines || []).map(x => x[1]))].sort((a, b) => a - b).find(l => l >= line);
      if (n === undefined) { toast("There's no code on or after that line."); return; }
      line = n;
    }
  }
  if (set.has(line)) set.delete(line); else set.add(line);
  bpMap().set(name, set); saveBps();
  markDebugLines(); refreshDebug();
}
function dbgRecorder() {
  if (!S.dbgStep && !bpCount()) return null;
  const d = S.dbgRec || (S.dbgRec = { call: 0 });
  d.events = []; d.truncated = false; d.cur = null;
  return d;
}
function dbgFrameStart() { if (S.game) S.game.dbg = dbgRecorder(); }
function dbgFrameEnd() {
  const d = S.game?.dbg;
  if (!d || !d.events.length) return false;
  const ev = d.events;
  const i = S.dbgStep ? 0 : ev.findIndex(e => e.error || isBp(e));
  if (i < 0) return false;
  S.dbgStep = null;
  S.dbgPaused = { events: ev, i, frame: S.game.frame, truncated: d.truncated };
  S.game.dbg = null;
  $("#debugPanel").hidden = false; layoutViewport();
  showDbgEvent();
  return true;
}
function showDbgEvent() {
  const P = S.dbgPaused, e = P.events[P.i];
  if (scriptByName(e.script)) {
    if (!S.openScripts.includes(e.script)) S.openScripts.push(e.script);
    if (S.centerTab !== e.script) showCenter(e.script);
    codeEd.ta.readOnly = true;
    revealLine(e.line);
  }
  markDebugLines(); refreshDebug();
}
function revealLine(n) {
  const lh = parseFloat(getComputedStyle(codeEd.ta).lineHeight) || 18, ta = codeEd.ta;
  const top = (n - 1) * lh;
  if (top < ta.scrollTop + lh || top > ta.scrollTop + ta.clientHeight - 2 * lh) ta.scrollTop = Math.max(0, top - ta.clientHeight / 3);
  codeEd.syncScroll();
}
function markDebugLines() {
  if (!codeEd || S.centerTab === null) return;
  const e = S.dbgPaused && S.dbgPaused.events[S.dbgPaused.i];
  codeEd.setDebug(bpMap().get(S.centerTab), e && e.script === S.centerTab ? e.line : 0);
}
function dbgNext(mode) {   // "in" | "over" | "out" | "cont"
  const P = S.dbgPaused;
  if (!P) return;
  const ev = P.events, c = ev[P.i];
  let last = P.i;   // the current call's last recorded line: until then, over/out skip other calls (callbacks it set off)
  for (let k = P.i + 1; k < ev.length; k++) if (ev[k].call === c.call) last = k;
  for (let k = P.i + 1; k < ev.length; k++) {
    const e = ev[k], same = e.call === c.call;
    if (!same && k < last && mode !== "in" && mode !== "cont") continue;
    if (mode === "in" || (mode === "over" && (!same || e.depth <= c.depth)) ||
        (mode === "out" && (!same || e.depth < c.depth)) || (mode === "cont" && (e.error || isBp(e)))) {
      P.i = k; showDbgEvent(); return;
    }
  }
  // past the end of this frame: run on (a step stops at the next line run)
  S.dbgStep = mode === "cont" ? null : true;
  S.dbgPaused = null;
  if (codeEd) codeEd.ta.readOnly = false;
  if (mode === "cont" && S.centerTab !== null) showCenter(null);
  S.lastT = performance.now(); S.acc = 0;
  markDebugLines(); refreshDebug();
}
function dbgPauseNow() { if (S.game && !S.dbgPaused) { S.dbgStep = true; $("#debugPanel").hidden = false; layoutViewport(); refreshDebug(); } }
function dbgKey(ev) {
  const act = ev.key === "F8" ? (S.dbgPaused ? () => dbgNext("cont") : dbgPauseNow)
    : ev.key === "F10" ? () => dbgNext("over") : ev.key === "F11" ? () => dbgNext(ev.shiftKey ? "out" : "in") : null;
  if (!act) return false;
  ev.preventDefault(); act(); return true;
}
function dbgWatchList() { try { return JSON.parse(localStorage.getItem("psxforge.watch") || "[]"); } catch { return []; } }
function refreshDebug() {
  const panel = $("#debugPanel");
  if (!panel) return;
  const P = S.dbgPaused, e = P && P.events[P.i], playing = !!S.game;
  $("#dbgPause").hidden = !!P; $("#dbgContinue").hidden = !P;
  $("#dbgPause").disabled = !playing;
  for (const id of ["#dbgOver", "#dbgIn", "#dbgOut"]) $(id).disabled = !P;
  const n = bpCount();
  $("#btnDebug").textContent = n ? `Debugger (${n})` : "Debugger";
  $("#dbgWhere").textContent = P
    ? `${e.error ? "Error: " + e.error + " — " : isBp(e) ? "Breakpoint — " : ""}${e.script} line ${e.line}, ${e.fn}() of "${e.obj}" · frame ${P.frame} (the view shows the end of this frame)${P.truncated ? " · only the first lines of this frame were recorded" : ""}`
    : playing ? (S.dbgStep ? "Pausing at the next script line…" : n ? `Running — pauses at ${n} breakpoint${n > 1 ? "s" : ""}` : "Running — click a script's line numbers to add breakpoints")
    : "Click a line number in a script to set a breakpoint, then press Play.";
  const kv = (k, v, changed, extra) => el("div", { class: "kv" + (changed ? " changed" : "") }, el("span", {}, k), el("span", { class: "v" }, String(v)), extra || "");
  // call stack
  const st = $("#dbgStack"); st.innerHTML = "";
  if (e) {
    const frames = [{ fn: e.fn, line: e.line }, ...e.stack.slice().reverse()];
    frames.forEach((f, k) => st.append(el("div", { class: "frame" + (k ? "" : " top"), title: "Show this line",
      onclick: () => { if (S.centerTab !== e.script) showCenter(e.script); revealLine(f.line); } }, `${f.fn}()  ${e.script}:${f.line}`)));
    if (e.error) st.append(el("div", { class: "err" }, "✖ " + e.error));
  } else st.append(el("div", { class: "dim" }, "—"));
  // breakpoints
  const bl = $("#dbgBps"); bl.innerHTML = "";
  for (const [name, set] of bpMap()) if (scriptByName(name)) for (const line of [...set].sort((a, b) => a - b))
    bl.append(el("div", { class: "frame", onclick: () => { if (S.game) showCenter(name); else openScript(name, line); if (S.game) revealLine(line); } },
      `${name}:${line}`, el("span", { class: "x", title: "Remove", onclick: ev => { ev.stopPropagation(); toggleBreakpoint(name, line); } }, "✕")));
  if (!bl.childNodes.length) bl.append(el("div", { class: "dim" }, "none"));
  // values, with the ones that changed since the previous line of the same call highlighted
  let prev = null;
  if (P) for (let k = P.i - 1; k >= 0; k--) if (P.events[k].call === e.call) { prev = P.events[k]; break; }
  const changed = (list, name, v) => prev && prev[list].some(([pn, pv]) => pn === name && pv !== v);
  const fill = (id, list, empty) => {
    const box = $(id); box.innerHTML = "";
    if (!e) { box.append(el("div", { class: "dim" }, "—")); return; }
    for (const [k, v] of e[list]) box.append(kv(k, v, changed(list, k, v)));
    if (!e[list].length) box.append(el("div", { class: "dim" }, empty));
  };
  fill("#dbgLocals", "locals", "no locals here");
  fill("#dbgVars", "vars", "this script has no variables");
  fill("#dbgGlobals", "globals", "");
  $("#dbgVarsHead").textContent = e ? `Variables of “${e.obj}”` : "Script variables";
  // watch
  const w = $("#dbgWatch"); w.innerHTML = "";
  for (const name of dbgWatchList()) {
    let v = "—";
    if (e) for (const list of ["locals", "vars", "globals"]) { const hit = e[list].find(([k]) => k === name); if (hit) { v = hit[1]; break; } }
    w.append(kv(name, e ? (v === "—" ? "not here" : v) : "—", false,
      el("span", { class: "x", title: "Stop watching", onclick: () => { localStorage.setItem("psxforge.watch", JSON.stringify(dbgWatchList().filter(x => x !== name))); refreshDebug(); } }, "✕")));
  }
}

// ---------------------------------------------------------------- console --
function consoleLog(text, kind = "print") {
  const pre = $("#console");
  while (pre.childElementCount > 500) pre.firstChild.remove();
  const m = kind === "error" && /in '(.+?)' line (\d+)/.exec(text);
  pre.append(el("div", { class: kind, style: m ? "cursor:pointer" : null, title: m ? "Open the script at this line" : null,
    onclick: m ? () => openScript(m[1], +m[2]) : null }, text));
  pre.scrollTop = pre.scrollHeight;
  if (kind !== "info") S.consoleCount++;
  const b = $("#btnConsole");
  b.textContent = S.consoleCount ? `Console (${S.consoleCount})` : "Console";
  if (kind === "error") b.className = "err"; else if (kind === "print" && b.className !== "err") b.className = "has";
  if ((kind === "error" || (kind === "print" && !S.printedThisRun)) && $("#consolePanel").hidden) { $("#consolePanel").hidden = false; layoutViewport(); }
  if (kind === "print") S.printedThisRun = true;
}
function consoleClear() {
  $("#console").innerHTML = ""; S.consoleCount = 0;
  const b = $("#btnConsole"); b.textContent = "Console"; b.className = "";
}

// ------------------------------------------------------------------ wiring --
function wire() {
  $$(".tabs button").forEach(b => b.onclick = () => switchTab(b.dataset.tab));
  $("#btnNew").onclick = newProject;
  $("#btnSave").onclick = saveProject;
  $("#btnUndo").onclick = undo;
  $("#btnRedo").onclick = redo;
  $("#btnPlay").onclick = () => S.game ? stopPlay() : startPlay();
  $("#btnBuild").onclick = () => runBuild("build");
  $("#btnExport").onclick = () => runBuild("export");
  $("#btnBuildRun").onclick = () => runBuild("build", true);
  $("#btnSaveAs").onclick = saveAs;
  $("#btnDownload").onclick = downloadProject;
  $("#btnFolder").onclick = () => desktop() && desktop().open_folder("projects");
  $("#btnAppSettings").onclick = () => desktop() && showAppSettings();
  if (desktop()) initDesktop(); else window.addEventListener("pywebviewready", initDesktop);
  $("#importFile").onchange = ev => { const f = ev.target.files[0]; ev.target.value = ""; if (f) importProject(f); };
  $("#btnHelp").onclick = showHelp;
  $("#modal").onclick = ev => { if (ev.target.id === "modal") closeModal(); };
  $("#btnProblems").onclick = () => {
    const pnl = $("#problemsPanel"); pnl.hidden = !pnl.hidden;
    if (!pnl.hidden) renderProblems();
    layoutViewport();
  };
  $("#btnCloseProblems").onclick = () => { $("#problemsPanel").hidden = true; layoutViewport(); };
  $("#entityFilter").oninput = () => refreshUI();
  $("#btnAddLibrary").onclick = addToLibrary;
  $("#btnCleanAssets").onclick = () => {
    const before = [S.project.meshes.length, S.project.textures.length];
    let removed;
    mutate(() => { removed = removeUnusedAssets(S.project); S.sel = { kind: "scene", idx: -1 }; }, { assets: true });
    toast(removed[0] + removed[1] ? `Removed ${removed[0]} meshes and ${removed[1]} textures` : "Nothing unused to remove");
  };
  const snapSel = $("#snapSize");
  snapSel.value = localStorage.getItem("psxforge.snap") || "16";
  snapSel.onchange = () => localStorage.setItem("psxforge.snap", snapSel.value);
  $("#btnCloseLog").onclick = () => { $("#logPanel").hidden = true; layoutViewport(); };
  $("#btnNewScript").onclick = () => newScript();
  $("#kitScript").onchange = ev => { const k = ev.target.value; ev.target.value = ""; if (k) kitScript(k); };
  $("#btnScriptRef").onclick = showScriptReference;
  $("#btnScriptRename").onclick = () => S.centerTab !== null && renameScript(S.centerTab);
  $("#btnScriptRefToggle").onclick = () => { const a = $("#apiPanel"); a.hidden = !a.hidden; localStorage.setItem("psxforge.api", a.hidden ? "0" : "1"); };
  $("#apiPanel").hidden = localStorage.getItem("psxforge.api") === "0";
  $("#btnConsole").onclick = () => { const c = $("#consolePanel"); c.hidden = !c.hidden; layoutViewport(); };
  $("#btnCloseConsole").onclick = () => { $("#consolePanel").hidden = true; layoutViewport(); };
  $("#btnDebug").onclick = () => { const c = $("#debugPanel"); c.hidden = !c.hidden; refreshDebug(); layoutViewport(); };
  $("#btnCloseDebug").onclick = () => { $("#debugPanel").hidden = true; layoutViewport(); };
  $("#dbgPause").onclick = dbgPauseNow;
  $("#dbgContinue").onclick = () => dbgNext("cont");
  $("#dbgOver").onclick = () => dbgNext("over");
  $("#dbgIn").onclick = () => dbgNext("in");
  $("#dbgOut").onclick = () => dbgNext("out");
  $("#dbgWatchIn").onkeydown = ev => {
    if (ev.key !== "Enter") return;
    ev.stopPropagation();
    const v = ev.target.value.trim();
    if (/^[A-Za-z_]\w*$/.test(v) && !dbgWatchList().includes(v)) localStorage.setItem("psxforge.watch", JSON.stringify([...dbgWatchList(), v]));
    ev.target.value = ""; refreshDebug();
  };
  $("#btnClearConsole").onclick = consoleClear;
  $("#btnMemory").onclick = showMemory;
  const elist = $("#entityList");
  elist.addEventListener("dragover", ev => { if (S.dragEnts) { ev.preventDefault(); elist.classList.add("drop-root"); } });
  elist.addEventListener("dragleave", ev => { if (ev.target === elist) elist.classList.remove("drop-root"); });
  elist.addEventListener("drop", ev => { ev.preventDefault(); elist.classList.remove("drop-root"); if (S.dragEnts) reparent(S.dragEnts, -1); S.dragEnts = null; });
  window.addEventListener("keydown", ev => { if (ev.key === "F1") { ev.preventDefault(); showHelp(); } });
  $("#btnGameSettings").onclick = () => select("game", -1);
  $("#btnSceneSettings").onclick = () => select("scene", -1);
  $("#projectSelect").onchange = ev => openProject(ev.target.value);
  $("#sceneSelect").onchange = ev => { S.scene = +ev.target.value; S.sel = { kind: "scene", idx: -1 }; frameScene(); refreshUI(); };
  $("#btnAddScene").onclick = () => mutate(() => {
    const s = newScene(`STAGE ${S.project.scenes.length + 1}`);
    const g = meshIndexByName("Ground", PRIMITIVES.Ground), h = meshIndexByName("Hero", PRIMITIVES.Hero), f = meshIndexByName("Goal Flag", PRIMITIVES["Goal Flag"]);
    s.entities = [newEntity("Ground", g, "static", [0, 0, 0]), newEntity("Player", h, "player", [0, 0, 600]), newEntity("Goal", f, "goal", [0, 0, -600])];
    S.project.scenes.push(s); S.scene = S.project.scenes.length - 1; S.sel = { kind: "scene", idx: -1 };
  }, { assets: true });
  $("#accurate").onchange = () => S.needsRender = true;
  $$("#gizmoBar button").forEach(b => b.onclick = () => setGizmo(b.dataset.g));
  setGizmo(S.gizmo);

  const ab = $("#addButtons");
  for (const label of Object.keys(ADD)) ab.append(el("button", { onclick: () => addEntity(label) }, label));
  const pb = $("#primButtons");
  for (const name of Object.keys(PRIMITIVES)) pb.append(el("button", { onclick: () => mutate(() => { S.project.meshes.push(PRIMITIVES[name]()); S.sel = { kind: "mesh", idx: S.project.meshes.length - 1 }; }, { assets: true }) }, "+ " + name));

  $("#btnNewAnim").onclick = () => newAnim();
  $("#objFile").onchange = async ev => {
    const files = [...ev.target.files]; ev.target.value = "";
    if (!files.length) return;
    let model;
    try { model = await readModelFiles(files); } catch (e) { return alert("Model import failed: " + e.message); }
    showImportModel(model);
  };
  $("#imgFile").onchange = async ev => {
    const f = ev.target.files[0]; ev.target.value = "";
    if (!f) return;
    if (S.project.textures.length >= 10) return alert("The PS1 build supports up to 10 textures.");
    const size = +prompt("Texture size (32, 64, 128 or 256):", "64");
    if (![32, 64, 128, 256].includes(size)) return;
    const img = new Image();
    img.onload = () => {
      const t = imageToTexture(img, f.name.replace(/\.[^.]+$/, ""), size, confirm("Use transparency (alpha → index 0)?"));
      mutate(() => { S.project.textures.push(t); S.sel = { kind: "texture", idx: S.project.textures.length - 1 }; }, { assets: true });
    };
    img.src = URL.createObjectURL(f);
  };
  $$("[data-proc]").forEach(b => b.onclick = () => {
    if (S.project.textures.length >= 10) return alert("The PS1 build supports up to 10 textures.");
    const kind = b.dataset.proc;
    mutate(() => { S.project.textures.push(proceduralTexture(kind[0].toUpperCase() + kind.slice(1), kind)); S.sel = { kind: "texture", idx: S.project.textures.length - 1 }; }, { assets: true });
  });

  $("#btnAddSfx").onclick = () => addSound({ name: "sfx", kind: "sfx", wave: "square", freq: 440, freqEnd: 880, dur: 0.2, attack: 0.005, volume: 90 });
  $("#btnAddMelody").onclick = () => addSound({ name: "music", kind: "melody", wave: "triangle", tempo: 300,
    notes: "C4 E4 G4 E4 F4 A4 C5 A4 G4 B4 D5 B4 C5:2 - -", volume: 70, loop: true });
  $("#btnAddInstrument").onclick = () => addSound({ name: "Lead", kind: "instrument", wave: "square", dur: 0.5, attack: 0.005, volume: 80 });
  $("#btnAddSong").onclick = () => mutate(() => {
    const list = ownSounds();
    if (!list.some(x => x.kind === "instrument")) list.push(
      { name: uniqueSoundName("Lead"), kind: "instrument", wave: "square", dur: 0.5, attack: 0.005, volume: 80 },
      { name: uniqueSoundName("Bass"), kind: "instrument", wave: "triangle", dur: 0.8, attack: 0.005, volume: 110 });
    const all = list.filter(x => x.kind === "instrument");
    list.push({ name: uniqueSoundName("song"), kind: "song", tempo: 480, loop: true, volume: 100, tracks: [
      { instrument: all[0].name, notes: "C5:2 E5:2 G5:2 E5:2 F5:2 A5:2 C6:4 B5:2 G5:2 D5:4 C5:8", volume: 100 },
      { instrument: (all[1] || all[0]).name, notes: "C3:8 F3:8 G3:8 C3:8", volume: 110 }] });
    S.sel = { kind: "sound", idx: list.length - 1 };
    switchTab("audio");
  });
  $("#midiFile").onchange = async ev => {
    const f = ev.target.files[0]; ev.target.value = "";
    if (f) try { await importMidi(f); } catch (e) { alert("MIDI import failed: " + e.message); }
  };
  $("#cdFile").onchange = async ev => {
    const f = ev.target.files[0]; ev.target.value = "";
    if (f) try { await addCdAudio(f); } catch (e) { alert("CD audio import failed: " + e.message); }
  };
  $("#audioFile").onchange = async ev => {
    const f = ev.target.files[0]; ev.target.value = "";
    if (!f) return;
    try {
      const snd = await importAudioFile(f);
      addSound(snd);
      toast(`Imported ${f.name} (${snd.rate} Hz mono, ${(soundBytes(snd) / 1024).toFixed(0)} KB on the PS1)`);
    } catch (e) { alert("Audio import failed: " + e.message); }
  };
  const muteBtn = $("#btnMute");
  const syncMute = () => { const m = localStorage.getItem("psxforge.mute") === "1"; muteBtn.textContent = m ? "Unmute play" : "Mute play"; if (S.audio) S.audio.muted = m; };
  muteBtn.onclick = () => { localStorage.setItem("psxforge.mute", localStorage.getItem("psxforge.mute") === "1" ? "0" : "1"); syncMute(); if (S.audio?.muted) S.audio.music(-1); };
  syncMute();

  window.addEventListener("resize", layoutViewport);
  window.addEventListener("beforeunload", ev => { if (S.dirty) { ev.preventDefault(); ev.returnValue = ""; } });
}

async function init() {
  wire();
  try { await loadDefaultSounds(); } catch (e) { toast("Could not load the built-in sounds: " + e.message); }
  try { await loadReference(); renderApiPanel(); } catch { /* no server: scripts can't be compiled */ }
  layoutViewport();
  checkSDK();
  let names = [];
  try { names = await refreshProjectList(); } catch (e) { toast("Cannot reach the PSXForge server: " + e.message, 6000); }
  if (!names.length) {
    S.project = demoProject(); S.name = "demo";
    try { await saveProject(); await refreshProjectList(); } catch { /* offline */ }
    frameScene(); refreshUI(); updateTitle();
  } else {
    const last = localStorage.getItem("psxforge.last");
    await openProject(names.includes(last) ? last : names.includes("demo") ? "demo" : names[0]);
  }
  requestAnimationFrame(loop);
}
init();
