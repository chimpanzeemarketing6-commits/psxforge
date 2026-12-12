// PS1 memory estimate for the editor's memory meter.
//
// RAM: the engine, libraries and work buffers (measured from a real
// PSn00bSDK build) plus the game data the exporter puts in scene_data.c,
// counted with the MIPS struct sizes from runtime/engine.h. In "Load data
// from CD" mode the texture, sound and mesh arrays live in GAME.DAT and only
// one load buffer (the biggest level's meshes) is in RAM.
// After a build, the exporter reports the exact figure from the .elf.
import { usesCard } from "./game.js";
import { compileScene, expandPools, animKeys } from "./compile.js";
import { resolveSounds, soundBytes, songNotes, SPU_RAM } from "./audio.js";

export const KB = 1024;
export const RAM_TOTAL = 2048 * KB;
export const RAM_KERNEL = 64 * KB;          // BIOS / kernel area at the bottom of RAM
export const RAM_STACK = 16 * KB;           // kept free for the stack
export const RAM_USABLE = RAM_TOTAL - RAM_KERNEL - RAM_STACK;
// engine.c + libpsn00b code, plus the engine's static buffers (2 x 96 KB
// drawing packets, 2 x 8 KB ordering tables, script variables, entity state).
// Measured: demo.elf text+data+bss minus scene_data.o.
export const ENGINE_BYTES = 335088;
export const VRAM_TOTAL = 1024 * KB;
const VRAM_FRAMEBUFFERS = 2 * 320 * 240 * 2;  // double-buffered 320x240, 16-bit
const VRAM_FONT = 4 * 128 * 2 + 256 * 2;      // debug font (FntLoad) + its CLUT, approx.
const VRAM_TEXPAGE = 64 * 256 * 2;            // each texture gets one 4bpp page slot
const SECTOR = 2048;

// MIPS sizes (engine.h, checked with mipsel-gcc)
const SZ = { face: 22, vert: 8, mesh: 16, tex: 12, snd: 20, song: 44, action: 10, func: 4, script: 32, ent: 52, scene: 96, game: 88, anim: 12, key: 16, blob: 8, ptr: 4 };
const a4 = n => (n + 3) & ~3;
const str = s => a4(new TextEncoder().encode(s || "").length + 1);
const tris = m => (m.faces || []).reduce((n, f) => n + Math.max(0, (f.v || []).length - 2), 0);

function meshBytes(m) { return { v: a4(SZ.vert * (m.verts || []).length), f: a4(SZ.face * tris(m)) }; }
function texBytes(t) { return a4(Math.ceil(t.w * t.h / 8) * 4) + 32; }

// scripts: [{name, ok, code, funcs, strings, vars}] as the compiler returns them
export function memoryEstimate(project, scripts = []) {
  const meshes = project.meshes || [], textures = project.textures || [], disc = !!project.discData;
  const { sounds } = resolveSounds(project);
  const sndBytes = sounds.map(s => { try { return soundBytes(s); } catch { return 0; } });
  // + the memory card header and save file name (empty when the card isn't used)
  const parts = { engine: ENGINE_BYTES + 256 + (usesCard(project) ? 28 : 4), meshes: 0, textures: 0, sounds: 0, scenes: 0, scripts: 0, buffer: 0 };

  // asset tables are always there; the arrays only when the data is in the program
  parts.meshes += SZ.mesh * meshes.length;
  parts.textures += SZ.tex * textures.length;
  parts.sounds += SZ.snd * sounds.length;
  // songs stay in the program in both modes: PFSong + 2 bytes a note
  for (const s of sounds) if (s.kind === "song") {
    parts.sounds += SZ.song;
    for (const t of (s.tracks || []).slice(0, 4)) { const n = songNotes(t.notes).length; if (n) parts.sounds += a4(2 * n); }
  }
  let packMax = 0;
  if (!disc) {
    for (const m of meshes) { const b = meshBytes(m); parts.meshes += b.v + b.f; }
    for (const t of textures) parts.textures += texBytes(t);
    parts.sounds += sndBytes.reduce((a, b) => a + b, 0);
  } else {
    // one mesh pack per scene; the load buffer holds the biggest pack or texture
    for (const s of project.scenes || []) {
      const used = new Set(expandPools(s.entities || []).map(e => e.mesh).filter(i => i >= 0 && i < meshes.length));
      let pack = 4 + 12 * used.size;
      for (const i of used) { const b = meshBytes(meshes[i]); pack += b.v + b.f; }
      packMax = Math.max(packMax, pack);
    }
    const texMax = Math.max(0, ...textures.map(texBytes));
    const heap = Math.ceil(Math.max(packMax, texMax, 8 * SECTOR) / SECTOR) * SECTOR;  // whole CD sectors
    parts.buffer = heap + SZ.mesh * Math.max(1, meshes.length) + SZ.blob * (textures.length + sounds.length + (project.scenes || []).length);
  }

  // scenes: entity defs, actions, strings, script variables, names
  const scenes = project.scenes || [];
  for (const s of scenes) {
    let cs;
    try { cs = compileScene(s, meshes, sounds, scenes.length, scripts); } catch { cs = null; }
    parts.scenes += SZ.scene + str(s.name);
    if (!cs) { parts.scenes += SZ.ent * expandPools(s.entities || []).length; continue; }
    parts.scenes += SZ.ent * cs.ents.length + a4(SZ.action * cs.actions.length) + 4 * cs.nvars;
    for (const t of cs.strings) parts.scenes += SZ.ptr + str(t);
    for (const n of cs.names) parts.scenes += SZ.ptr + str(n);
  }
  // animation clips: a table entry plus 16 bytes a key
  for (const c of project.anims || []) parts.scenes += SZ.anim + SZ.key * animKeys(c).keys.length;
  for (const r of scripts) {
    if (!r || !r.ok) continue;
    parts.scripts += SZ.script + str(r.name) + a4((r.code || []).length) + SZ.func * (r.funcs || []).length;
    for (const t of r.strings || []) parts.scripts += SZ.ptr + str(t);
  }
  parts.scenes += SZ.game + str(project.title) + str(project.subtitle);

  const ram = Object.values(parts).reduce((a, b) => a + b, 0);
  const vram = VRAM_FRAMEBUFFERS + VRAM_FONT + VRAM_TEXPAGE * Math.min(textures.length, 10);
  const spu = sndBytes.reduce((a, b) => a + b, 0);
  return {
    disc, parts, ram, ramUsable: RAM_USABLE, ramFree: RAM_USABLE - ram,
    vram, vramTotal: VRAM_TOTAL, spu, spuTotal: SPU_RAM,
    ...discFigures(project, scripts, disc, ram, packMax),
  };
}

// What "Load data from CD" would free, and the biggest level's meshes (which
// have to fit in RAM either way).
function discFigures(project, scripts, disc, ram, packMax) {
  if (disc) return { discSaving: 0, biggestLevel: packMax };
  const alt = memoryEstimate({ ...project, discData: true }, scripts);
  return { discSaving: ram - alt.ram, biggestLevel: alt.biggestLevel };
}

// One sentence on how to make room, for the meter and the Problems panel.
export function memoryAdvice(m) {
  const cd = `"Load data from CD" in Game settings`;
  const fitsWithCD = m.ram - m.discSaving <= m.ramUsable * 0.9;
  if (!m.disc && m.discSaving > 0 && fitsWithCD) return `Turn on ${cd} (frees about ${fmtKB(m.discSaving)}).`;
  const level = `The biggest level's meshes alone need ${fmtKB(m.biggestLevel)}: use fewer or simpler meshes there, or split it into two levels`;
  return level + (!m.disc && m.discSaving > 32 * KB ? `, and turn on ${cd} (frees about ${fmtKB(m.discSaving)}).` : ".");
}

export const fmtKB = b => `${Math.round(b / KB).toLocaleString()} KB`;
