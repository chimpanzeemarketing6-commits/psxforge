// Runs the C runtime (hostsim binary) and the editor's game.js on the same
// pad input and reports the first frame where they disagree.
//   node tools/hostsim/parity.mjs <project.json> <hostsim binary> [frames=1500] [seed=1]
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS = path.join(HERE, "..", "..", "editor", "static", "js");
const { Game } = await import(path.join(JS, "game.js"));
const { compileScene } = await import(path.join(JS, "compile.js"));
const { prepareScript } = await import(path.join(JS, "vm.js"));
const audioMod = await import(path.join(JS, "audio.js"));

const [pf, bin, nframes = "1500", seedArg = "1"] = process.argv.slice(2);
const p = JSON.parse(fs.readFileSync(pf));
const defaults = JSON.parse(fs.readFileSync(path.join(HERE, "..", "..", "editor", "static", "default_sounds.json")));
globalThis.fetch = async () => ({ json: async () => defaults });
await audioMod.loadDefaultSounds();
const { sounds } = audioMod.resolveSounds(p);
const compiled = JSON.parse(execFileSync("python3", [path.join(HERE, "compile_scripts.py"), pf]).toString());
const bad = compiled.find(r => !r.ok);
if (bad) { console.log("script error", bad.name, bad.errors); process.exit(2); }

// pad input: start the game, then random button holds (seeded)
let seed = +seedArg >>> 0 || 1;
const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 16) % n; };
const BITS = { select: 1, start: 8, up: 16, right: 32, down: 64, left: 128, l2: 256, r2: 512, l1: 1024, r1: 2048, triangle: 4096, circle: 8192, cross: 16384, square: 32768 };
const inputs = [];
for (let i = 0; i < 12; i++) inputs.push(0);
inputs.push(BITS.start);
let cur = 0, hold = 0;
while (inputs.length < +nframes) {
  if (hold-- <= 0) {
    hold = 5 + rnd(40);
    cur = 0;
    const dirs = [0, BITS.up, BITS.down, BITS.left, BITS.right, BITS.up | BITS.left, BITS.up | BITS.right];
    cur |= dirs[rnd(dirs.length)];
    if (rnd(3) === 0) cur |= BITS.cross;
    if (rnd(8) === 0) cur |= [BITS.circle, BITS.square, BITS.triangle, BITS.l1, BITS.r1][rnd(5)];
    if (rnd(60) === 0) cur |= BITS.start;   // pause now and then
  }
  inputs.push(cur);
}
// $PARITY_INPUTS: a fixed plan instead of random input after START, e.g.
// "60*up 20*up+cross 90*right" (frames*buttons); idle once it runs out.
if (process.env.PARITY_INPUTS) {
  inputs.length = 13;
  for (const tok of process.env.PARITY_INPUTS.trim().split(/\s+/)) {
    const [n, keys] = tok.split("*");
    const m = (keys || "").split("+").filter(Boolean).reduce((a, k) => a | BITS[k], 0);
    for (let i = 0; i < +n; i++) inputs.push(m);
  }
  while (inputs.length < +nframes) inputs.push(0);
  inputs.length = +nframes;
}
// controller 2: its own random stream, so controller 1's input stays as before
let seed2 = (+seedArg * 7919 + 17) >>> 0;
const rnd2 = n => { seed2 = (Math.imul(seed2, 1103515245) + 12345) >>> 0; return (seed2 >>> 16) % n; };
const inputs2 = [];
for (let i = 0, cur2 = 0, hold2 = 0; i < inputs.length; i++) {
  if (hold2-- <= 0) {
    hold2 = 5 + rnd2(40);
    cur2 = [0, BITS.up, BITS.down, BITS.left, BITS.right, BITS.up | BITS.right][rnd2(6)];
    if (rnd2(3) === 0) cur2 |= BITS.cross;
  }
  inputs2.push(i < 13 ? 0 : cur2);
}

// memory card: $PARITY_CARD names a card file both sides start from (made if
// missing). The C run writes it; game.js gets a copy of how it was before.
const SAVE_INTS = 262, SAVE_SLOTS = 3, SLOT_BYTES = 1152, CARD_BYTES = 256 + SAVE_SLOTS * SLOT_BYTES;   // engine.h
const cardFile = process.env.PARITY_CARD || path.join(fs.mkdtempSync("/tmp/pfcard"), "card.mcd");
const decodeCard = buf => {
  // all slots as one flat list, like game.js keeps them
  if (!buf || buf.length < CARD_BYTES || buf[0] !== 0x53 || buf[1] !== 0x43) return null;
  return Array.from({ length: SAVE_SLOTS * SAVE_INTS }, (_, i) => buf.readInt32LE(256 + Math.floor(i / SAVE_INTS) * SLOT_BYTES + (i % SAVE_INTS) * 4));
};
const cardBefore = fs.existsSync(cardFile) ? fs.readFileSync(cardFile) : null;
let jsCard = decodeCard(cardBefore), jsWrites = 0;
const storage = { load: () => jsCard && jsCard.slice(), save: r => { jsCard = r.slice(); jsWrites++; return true; } };

const cOut = execFileSync(bin, { input: inputs.map((m, i) => `${m} ${inputs2[i]}`).join("\n") + "\n", maxBuffer: 1 << 28,
  env: { ...process.env, HOST_CARD: cardFile } }).toString().split("\n");

const scenes = p.scenes.map(s => compileScene(s, p.meshes, sounds, p.scenes.length, compiled, true, p.anims || []));
const jsOut = [];
const g = new Game(p, scenes, 0, false, { audio: { play() {}, music() {} },
  sfx: [], scripts: compiled.map(r => prepareScript(r, r.name)), log: t => jsOut.push(t), storage });
// PARITY_DEBUGGER=1: record script lines like the editor's debugger does, to check recording changes nothing
const recorder = process.env.PARITY_DEBUGGER ? { call: 0, events: [] } : null;
let recorded = 0;
for (const [fi, m] of inputs.entries()) {
  if (recorder) { recorded += recorder.events.length; recorder.events = []; g.dbg = recorder; }
  const inp = { stickX: 0, stickY: 0 };
  for (const k in BITS) inp[k] = !!(m & BITS[k]);
  inp.p2 = {};
  for (const k in BITS) inp.p2[k] = !!(inputs2[fi] & BITS[k]);
  const hud = g.step(inp);
  const ents = g.scene ? g.ents.map(e => ` ${e.x},${e.y},${e.z},${e.ry & 4095},${e.active ? 1 : 0}${e.hidden ? 1 : 0}`).join("") : "";
  jsOut.push(`F ${g.frame} ${g.state} ${g.px} ${g.py} ${g.pz} ${g.pvy} ${g.score} ${g.coins} ${g.state === 0 ? -1 : g.lives} ${g.keys} ${g.collected} ${g.timeLeft} ${g.msgTimer} ${g.vmOps}${ents}`);
  jsOut.push("H " + (hud?.texts || []).map(t => t.s.replace(/\n/g, "/")).join("|"));
}
if (process.env.PARITY_DUMP) fs.writeFileSync(process.env.PARITY_DUMP, jsOut.join("\n"));   // Play mode's per-frame states, HUD and prints
const c = cOut.filter(l => l !== ""), j = jsOut;
let diffs = 0;
for (let i = 0; i < Math.max(c.length, j.length); i++) {
  if (c[i] === j[i]) continue;
  // script errors: the PS1 names the code offset, Play mode the line and object name
  const errKey = l => l?.startsWith("script error:") ? l.replace(/ \((object|line) .*$/, "").replace(/ line \d+$/, "") : null;
  if (errKey(c[i]) && errKey(c[i]) === errKey(j[i])) continue;
  if (c[i]?.startsWith("H ") && j[i]?.startsWith("H ")) { if (++diffs < 4) console.log(`HUD differs at line ${i}:\n  C : ${c[i]}\n  JS: ${j[i]}`); continue; }
  console.log(`MISMATCH at output line ${i}:\n  C : ${(c[i] || "<end>").slice(0, 400)}\n  JS: ${(j[i] || "<end>").slice(0, 400)}`);
  if (c[i]?.startsWith("F ") && j[i]?.startsWith("F ")) {
    const a = c[i].split(" "), b = j[i].split(" ");
    const names = ["F", "frame", "state", "px", "py", "pz", "pvy", "score", "coins", "lives", "keys", "collected", "time_left", "msg_timer", "vm_ops"];
    for (let k = 0; k < Math.max(a.length, b.length); k++) if (a[k] !== b[k]) console.log(`  field ${names[k] || "entity " + (k - 15) + " (" + (p.scenes[g.sceneIdx]?.entities[k - 15]?.name ?? "?") + ")"}: C=${a[k]} JS=${b[k]}`);
  }
  process.exit(1);
}
const cCard = decodeCard(fs.existsSync(cardFile) ? fs.readFileSync(cardFile) : null);
if (JSON.stringify(cCard) !== JSON.stringify(jsCard)) {
  console.log(`MISMATCH in the saved game:\n  C : ${cCard}\n  JS: ${jsCard}`);
  process.exit(1);
}
if (jsWrites || cCard) console.log(`card: ${jsWrites} saves this run, record ${cCard ? [0, 1, 2].map(k => cCard[k * SAVE_INTS] ? `slot ${k}: ` + cCard.slice(k * SAVE_INTS + 1, k * SAVE_INTS + 6).join(",") + " g0=" + cCard[k * SAVE_INTS + 6] : `slot ${k}: -`).join("; ") : "none"}`);
console.log(`parity OK: ${inputs.length} frames, ${c.filter(l => l.startsWith("F ")).length} states identical${recorder ? `, ${recorded} script lines recorded` : ""}${diffs ? `, ${diffs} HUD differences` : ""}`);
