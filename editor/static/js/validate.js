// PSXForge - project checks shown in the Problems panel.
// Each problem: { level: "error"|"warn"|"info", msg, scene?, entity?, mesh?, texture?, fix? }
import { compileScene, compileMesh, sceneTree, expandPools, FLAG_SOLID, B, SFX_EVENTS, soundIndex } from "./compile.js";
import { resolveSounds, soundBytes, SPU_RAM } from "./audio.js";

const I16 = v => v >= -32768 && v <= 32767;

export function validateProject(p) {
  const out = [];
  const add = (level, msg, where = {}) => out.push({ level, msg, ...where });

  if (!p.scenes?.length) add("error", "The project has no scenes.");
  if (p.textures.length > 10) add("error", `${p.textures.length} textures: the PS1 build supports at most 10.`);
  p.textures.forEach((t, i) => {
    if (t.w % 4 || t.w > 256 || t.h > 256) add("error", `Texture "${t.name}" must be ≤256×256 with a width divisible by 4.`, { texture: i });
  });

  const meshTris = p.meshes.map((m, i) => {
    const c = compileMesh(m, p.textures);
    if (m.verts.some(v => v.some(x => !I16(Math.round(x))))) add("error", `Mesh "${m.name}" has vertices outside the PS1's 16-bit range (±32767).`, { mesh: i });
    if (c.tris > 1500) add("warn", `Mesh "${m.name}" has ${c.tris} triangles; aim for well under 1500 per frame on the PS1.`, { mesh: i });
    if (!m.verts.length) add("error", `Mesh "${m.name}" is empty.`, { mesh: i });
    return c.tris;
  });

  const { sounds, sfx } = resolveSounds(p);
  const spu = sounds.reduce((a, snd) => a + soundBytes(snd), 0);
  if (spu > SPU_RAM) add("error", `Sounds need ${Math.round(spu / 1024)} KB but the SPU has ${Math.round(SPU_RAM / 1024)} KB. Shorten music or lower its sample rate.`, { game: true });
  for (const ev of SFX_EVENTS) if (sfx[ev] && soundIndex(sounds, sfx[ev]) < 0) add("warn", `The “${ev}” event uses missing sound "${sfx[ev]}".`, { game: true });
  if (p.titleMusic && soundIndex(sounds, p.titleMusic) < 0) add("warn", `Title music "${p.titleMusic}" doesn't exist.`, { game: true });
  sounds.forEach((snd, i) => {
    if (snd.kind === "melody" && !String(snd.notes || "").trim()) add("warn", `Melody "${snd.name}" has no notes.`, { sound: i });
    if (snd.kind === "song") {
      const tr = (snd.tracks || []).filter(t => String(t.notes || "").trim());
      if (!tr.length) add("warn", `Song "${snd.name}" has no notes.`, { sound: i });
      for (const t of tr) {
        const ins = sounds.find(x => x.name === t.instrument);
        if (!ins) add("warn", `Song "${snd.name}" uses missing instrument "${t.instrument || ""}".`, { sound: i });
        else if (ins.kind === "song" || ins.kind === "cdda") add("error", `Song "${snd.name}" can't use "${ins.name}" as an instrument.`, { sound: i });
      }
    }
    if (snd.kind === "cdda" && !snd.file) add("error", `CD audio "${snd.name}" has no file.`, { sound: i });
    if (sounds.findIndex(x => x.name === snd.name) !== i) add("error", `Two sounds are named "${snd.name}".`, { sound: i });
  });

  const usedMesh = new Set(), usedTex = new Set();
  const scriptNames = new Set((p.scripts || []).map(x => x.name));
  (p.scripts || []).forEach((x, i) => {
    if ((p.scripts || []).findIndex(y => y.name === x.name) !== i) add("error", `Two scripts are named "${x.name}".`, { script: x.name });
    if (!p.scenes.some(s => s.entities.some(e => e.script === x.name))) add("info", `Script "${x.name}" isn't attached to anything.`, { script: x.name });
  });
  p.scenes.forEach((s, si) => {
    const ents = s.entities || [];
    const cs = compileScene(s, p.meshes, sounds, p.scenes.length, [], false);
    if (s.music && soundIndex(sounds, s.music) < 0) add("warn", `"${s.name}": music "${s.music}" doesn't exist.`, { scene: si });
    if (s.fog?.on && (s.fog.far ?? 4000) <= (s.fog.near ?? 1500)) add("warn", `"${s.name}": fog end must be beyond fog start.`, { scene: si });
    const allActs = ents.flatMap(e => e.behavior === "trigger" ? (e.actions || []) : []);
    const names = new Set(ents.map(e => e.name));
    const where = (ei) => ({ scene: si, entity: ei });
    const players = ents.map((e, i) => [e, i]).filter(([e]) => e.behavior === "player");
    if (!players.length) add("warn", `"${s.name}": no player — the camera will be fixed and the stage can't be finished.`, { scene: si });
    if (players.length > 1) players.slice(1).forEach(([e, i]) => add("error", `"${s.name}": extra player "${e.name}" — only the first player is used.`, where(i)));
    const p2s = ents.map((e, i) => [e, i]).filter(([e]) => e.behavior === "player2");
    if (p2s.length && !players.length) add("warn", `"${s.name}": "${p2s[0][0].name}" is Player 2 but the scene has no Player — it won't appear.`, where(p2s[0][1]));
    if (p2s.length > 1) p2s.slice(1).forEach(([e, i]) => add("error", `"${s.name}": extra Player 2 "${e.name}" — only the first is used.`, where(i)));
    if (p.style !== "rpg" && !ents.some(e => e.behavior === "goal") && !allActs.some(a => a.type === "clear" || a.type === "scene")) add("warn", `"${s.name}": no goal, so the stage can never be cleared.`, { scene: si });
    const total = expandPools(ents).length;
    if (total > 256) add("error", `"${s.name}": ${total} entities${total > ents.length ? " counting spawn-pool copies" : ""} (max 256).`, { scene: si });

    const tree = sceneTree(ents), anyScript = ents.some(e => e.script);
    let tris = 0;
    ents.forEach((e, i) => {
      const d = cs.ents[i];
      if (e.mesh >= 0 && e.mesh < p.meshes.length) { usedMesh.add(e.mesh); tris += meshTris[e.mesh]; }
      if (e.mesh >= p.meshes.length) add("error", `"${e.name}" refers to a mesh that no longer exists.`, where(i));
      if (![d.x, d.y, d.z].every(I16)) add("error", `"${e.name}" is placed outside the 16-bit world range (±32767).`, where(i));
      if ((e.scale ?? 1) <= 0 || (e.scale ?? 1) > 7.9) add("error", `"${e.name}" scale must be between 0 and 7.9.`, where(i));
      if (d.y > cs.kill_y) add("warn", `"${e.name}" is below the scene's death height.`, where(i));
      if ((e.behavior === "patrol" || e.behavior === "mover") && !(e.params?.offset || []).some(Boolean))
        add("info", `"${e.name}" (${e.behavior}) has a zero offset, so it won't move.`, where(i));
      if (e.mesh < 0 && ["collect", "patrol", "hazard", "goal"].includes(e.behavior))
        add("info", `"${e.name}" is an invisible ${e.behavior}.`, where(i));
      if (e.behavior === "static" && !e.solid && e.mesh >= 0 && d.hy * 2 < 48 && d.hx > 96)
        add("info", `"${e.name}" looks like a floor but isn't Solid.`, where(i));
      if (e.behavior === "trigger") {
        const acts = e.actions || [];
        if (!acts.length) add("warn", `Trigger "${e.name}" has no actions.`, where(i));
        acts.forEach((a, k) => {
          const n = `Trigger "${e.name}" action ${k + 1}`;
          if (["enable", "disable", "toggle"].includes(a.type) && !names.has(a.target)) add("error", `${n} (${a.type}) has no target, or its target was renamed/deleted.`, where(i));
          if ((a.type === "sound") && soundIndex(sounds, a.sound) < 0) add("warn", `${n} plays a missing sound.`, where(i));
          if (a.type === "message" && !String(a.text || "").trim()) add("info", `${n} shows an empty message.`, where(i));
          if (a.type === "dialogue" && !String(a.text || "").trim()) add("warn", `${n} has a dialogue action with no text.`, where(i));
          if (a.type === "scene" && (a.scene ?? 0) >= p.scenes.length) add("error", `${n} goes to a scene that doesn't exist.`, where(i));
        });
      }
      if (e.behavior === "door" && !ents.some(k => k.behavior === "key" && (k.params?.color ?? 0) === (e.params?.color ?? 0)))
        add("warn", `Door "${e.name}" needs key ${(e.params?.color ?? 0) + 1}, but no such key is in this scene.`, where(i));
      if (e.script && !scriptNames.has(e.script)) add("error", `"${e.name}" uses script "${e.script}", which doesn't exist.`, where(i));
      if (e.anim && !(p.anims || []).some(c => c.name === e.anim)) add("warn", `"${e.name}" uses animation "${e.anim}", which doesn't exist.`, where(i));
      if (e.behavior === "part") {
        for (const k of ["idle", "move", "air"]) {
          const n = e.params?.[k];
          if (n && !(p.anims || []).some(c => c.name === n)) add("warn", `Body part "${e.name}" uses animation "${n}", which doesn't exist.`, where(i));
        }
        if (!e.parent) add("info", `Body part "${e.name}" has no parent, so it acts on its own movement.`, where(i));
      }
      if (e.anim && e.behavior === "player") add("info", `"${e.name}": the player ignores animation clips.`, where(i));
      if (e.parent && e.behavior !== "player" && e.behavior !== "player2") {
        if (!names.has(e.parent)) add("warn", `"${e.name}" has parent "${e.parent}", which isn't in this scene.`, where(i));
        else if (tree.depth[i] < 0) add("error", `"${e.name}" is inside itself (a parent loop) or nested more than 15 levels deep.`, where(i));
        else if (ents.filter(x => x.name === e.parent).length > 1) add("warn", `"${e.name}": several objects are named "${e.parent}"; the first one is its parent.`, where(i));
      }
      if (e.pool > 0 && ents.some(x => x.parent === e.name)) add("warn", `"${e.name}" has a spawn pool and children; only the first copy gets the children.`, where(i));
      if ((e.pushable || e.slope) && (e.behavior || "static") !== "static") add("info", `"${e.name}": ${e.slope ? "Slope" : "Pushable"} only works on static objects; it is ignored.`, where(i));
      else if ((e.pushable || e.slope) && !e.solid) add("warn", `"${e.name}": ${e.slope ? "a slope" : "a pushable box"} must be Solid to work.`, where(i));
      if (e.pushable && e.parent) add("warn", `"${e.name}": a pushable box with a parent gets moved by both; give it no parent.`, where(i));
      if (e.pool > 0 && (e.behavior === "player" || e.behavior === "player2")) add("warn", "The player can't have a spawn pool.", where(i));
      if (e.parent && (e.behavior === "player" || e.behavior === "player2")) add("info", `The player ignores its parent "${e.parent}".`, where(i));
      if (e.startDisabled && !anyScript && !allActs.some(a => (a.type === "enable" || a.type === "toggle") && a.target === e.name))
        add("info", `"${e.name}" starts disabled and no trigger enables it.`, where(i));
    });

    // Player spawn must be above something solid.
    for (const [, pi] of players.slice(0, 1)) {
      const pd = cs.ents[pi];
      const feet = pd.y + pd.by + pd.hy;
      const solidBeh = [B.MOVER, B.DOOR, B.SPRING, B.FALLING];
      const below = cs.ents.some((d, j) => j !== pi && ((d.flags & FLAG_SOLID) || solidBeh.includes(d.behavior)) &&
        Math.abs(pd.x - (d.x + d.bx)) < d.hx + pd.hx && Math.abs(pd.z - (d.z + d.bz)) < d.hz + pd.hz &&
        d.y + d.by - d.hy >= feet - 4);
      if (!below) add("warn", `"${s.name}": the player starts above nothing solid and will fall.`, where(pi));
    }
    if (tris > 4000) add("warn", `"${s.name}" has ${tris} triangles in total; expect slowdown where many are on screen.`, { scene: si });
  });

  p.meshes.forEach((m, i) => { if (m.texture >= 0) usedTex.add(m.texture); if (!usedMesh.has(i)) add("info", `Mesh "${m.name}" isn't used in any scene.`, { mesh: i, unused: true }); });
  p.textures.forEach((t, i) => { if (!usedTex.has(i)) add("info", `Texture "${t.name}" isn't used by any mesh.`, { texture: i, unused: true }); });

  const order = { error: 0, warn: 1, info: 2 };
  return out.sort((a, b) => order[a.level] - order[b.level]);
}

// Removes meshes/textures no entity uses, remapping indices. Returns counts.
export function removeUnusedAssets(p) {
  const used = new Set();
  const allEnts = [...p.scenes.flatMap(s => s.entities), ...(p.prefabs || []).flatMap(pf => pf.entities)];
  for (const e of allEnts) if (e.mesh >= 0) used.add(e.mesh);
  const mMap = [], meshes = [];
  p.meshes.forEach((m, i) => { if (used.has(i)) { mMap[i] = meshes.length; meshes.push(m); } });
  for (const e of allEnts) e.mesh = e.mesh >= 0 ? mMap[e.mesh] ?? -1 : -1;
  const usedT = new Set(meshes.filter(m => m.texture >= 0).map(m => m.texture));
  const tMap = [], textures = [];
  p.textures.forEach((t, i) => { if (usedT.has(i)) { tMap[i] = textures.length; textures.push(t); } });
  for (const m of meshes) m.texture = m.texture >= 0 ? tMap[m.texture] ?? -1 : -1;
  const removed = [p.meshes.length - meshes.length, p.textures.length - textures.length];
  p.meshes = meshes; p.textures = textures;
  return removed;
}
