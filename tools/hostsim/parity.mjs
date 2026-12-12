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

const cOut = execFileSync(bin, { input: inputs.join("\n") + "\n", maxBuffer: 1 << 28 }).toString().split("\n");

const scenes = p.scenes.map(s => compileScene(s, p.meshes, sounds, p.scenes.length, compiled));
const jsOut = [];
const g = new Game(p, scenes, 0, false, { audio: { play() {}, music() {} },
  sfx: [], scripts: compiled.map(r => prepareScript(r, r.name)), log: t => jsOut.push(t) });
for (const m of inputs) {
  const inp = { stickX: 0, stickY: 0 };
  for (const k in BITS) inp[k] = !!(m & BITS[k]);
  const hud = g.step(inp);
  const ents = g.scene ? g.ents.map(e => ` ${e.x},${e.y},${e.z},${e.ry & 4095},${e.active ? 1 : 0}${e.hidden ? 1 : 0}`).join("") : "";
  jsOut.push(`F ${g.frame} ${g.state} ${g.px} ${g.py} ${g.pz} ${g.pvy} ${g.score} ${g.coins} ${g.state === 0 ? -1 : g.lives} ${g.keys} ${g.collected} ${g.timeLeft} ${g.msgTimer} ${g.vmOps}${ents}`);
  jsOut.push("H " + (hud?.texts || []).map(t => t.s.replace(/\n/g, "/")).join("|"));
}
const c = cOut.filter(l => l !== ""), j = jsOut;
let diffs = 0;
for (let i = 0; i < Math.max(c.length, j.length); i++) {
  if (c[i] === j[i]) continue;
  if (c[i]?.startsWith("H ") && j[i]?.startsWith("H ")) { if (++diffs < 4) console.log(`HUD differs at line ${i}:\n  C : ${c[i]}\n  JS: ${j[i]}`); continue; }
  console.log(`MISMATCH at output line ${i}:\n  C : ${(c[i] || "<end>").slice(0, 400)}\n  JS: ${(j[i] || "<end>").slice(0, 400)}`);
  if (c[i]?.startsWith("F ") && j[i]?.startsWith("F ")) {
    const a = c[i].split(" "), b = j[i].split(" ");
    const names = ["F", "frame", "state", "px", "py", "pz", "pvy", "score", "coins", "lives", "keys", "collected", "time_left", "msg_timer", "vm_ops"];
    for (let k = 0; k < Math.max(a.length, b.length); k++) if (a[k] !== b[k]) console.log(`  field ${names[k] || "entity " + (k - 15) + " (" + (p.scenes[g.sceneIdx]?.entities[k - 15]?.name ?? "?") + ")"}: C=${a[k]} JS=${b[k]}`);
  }
  process.exit(1);
}
console.log(`parity OK: ${inputs.length} frames, ${c.filter(l => l.startsWith("F ")).length} states identical${diffs ? `, ${diffs} HUD differences` : ""}`);
