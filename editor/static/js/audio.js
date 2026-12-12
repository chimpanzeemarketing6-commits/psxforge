// PSXForge - sounds. The synthesizer here is the same as the one in
// exporter/export.py (sound_pcm), so previews sound like the PS1 build.
import { SFX_EVENTS, soundIndex } from "./compile.js";

export const SYNTH_RATE = 11025;
export const WAVES = ["square", "triangle", "saw", "sine", "noise"];
const NOTE_INDEX = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

let DEFAULTS = null;
export async function loadDefaultSounds() {
  if (!DEFAULTS) DEFAULTS = await (await fetch("default_sounds.json")).json();
  return DEFAULTS;
}
export const defaultSounds = () => DEFAULTS;

// Same rules as export.py resolve_sounds(): a project without a "sounds" key
// uses the built-in set.
export function resolveSounds(project) {
  if ("sounds" in project) return { sounds: project.sounds || [], sfx: project.sfx ?? (DEFAULTS ? DEFAULTS.sfx : {}) };
  return DEFAULTS ? { sounds: DEFAULTS.sounds, sfx: DEFAULTS.sfx } : { sounds: [], sfx: {} };
}

export function sfxIndices(project) {
  const { sounds, sfx } = resolveSounds(project);
  return SFX_EVENTS.map(ev => soundIndex(sounds, sfx[ev]));
}

export function noteFreq(tok) {
  const m = /^([A-Ga-g])([#b]?)(-?\d)?$/.exec(tok);
  if (!m) return null;
  const n = NOTE_INDEX[m[1].toUpperCase()] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0);
  const octave = m[3] ? +m[3] : 4;
  return 440 * 2 ** ((12 * (octave + 1) + n - 69) / 12);
}

class Osc {
  constructor(wave) { this.wave = wave; this.phase = 0; this.seed = 22222; this.hold = 0; }
  rand() {
    // (seed * 1103515245 + 12345) & 0x7fffffff, exactly, with BigInt-free maths
    const hi = Math.floor(this.seed / 65536), lo = this.seed % 65536;
    const m = ((hi * 1103515245) % 2147483648) * 65536 + lo * 1103515245 + 12345;
    this.seed = ((m % 2147483648) + 2147483648) % 2147483648;
    return this.seed / 0x3fffffff - 1;
  }
  step(f, rate) {
    const prev = this.phase;
    this.phase += f / rate;
    if (this.wave === "noise") {
      if (Math.floor(this.phase) !== Math.floor(prev) || prev === 0) this.hold = this.rand();
      return this.hold;
    }
    const fr = this.phase % 1;
    if (this.wave === "square") return fr < 0.5 ? 1 : -1;
    if (this.wave === "triangle") return 1 - 4 * Math.abs(fr - 0.5);
    if (this.wave === "saw") return 2 * fr - 1;
    return Math.sin(2 * Math.PI * fr);
  }
}

function synthSfx(d, rate) {
  const n = Math.max(28, Math.round((d.dur ?? 0.2) * rate));
  const f0 = Math.max(20, +(d.freq ?? 440)), f1 = Math.max(20, +(d.freqEnd ?? f0));
  const att = Math.max(1 / rate, +(d.attack ?? 0.005));
  const arp = d.arp && d.arp.length ? d.arp : [0];
  const osc = new Osc(d.wave || "square");
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const p = i / n;
    const f = f0 * (f1 / f0) ** p * 2 ** (arp[Math.min(arp.length - 1, Math.floor(p * arp.length))] / 12);
    out[i] = osc.step(f, rate) * Math.min(1, (i / rate) / att) * (1 - p);
  }
  return out;
}

function synthMelody(d, rate) {
  const step = 60 / Math.max(30, +(d.tempo ?? 240));
  const osc = new Osc(d.wave || "square");
  const out = [];
  for (const raw of String(d.notes || "").split(/\s+/).filter(Boolean)) {
    const [tok, mul] = raw.split(":");
    const k = mul && isFinite(+mul) ? +mul : 1;
    const n = Math.max(1, Math.round(step * k * rate));
    const f = noteFreq(tok);
    for (let i = 0; i < n; i++) {
      if (f === null) { out.push(0); continue; }
      const q = i / n;
      let env = Math.min(1, (i / rate) / 0.004) * (1 - 0.5 * q);
      if (q > 0.85) env *= (1 - q) / 0.15;
      out.push(osc.step(f, rate) * env);
    }
  }
  return out.length ? out : new Array(28).fill(0);
}

export const C4_HZ = 261.6255653005986;   // instruments are synthesized at C4 (MIDI 60)

export function noteMidi(tok) {
  const m = /^([A-Ga-g])([#b]?)(-?\d)?$/.exec(tok);
  if (!m) return null;
  const n = NOTE_INDEX[m[1].toUpperCase()] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0);
  return Math.max(1, Math.min(127, 12 * ((m[3] ? +m[3] : 4) + 1) + n));
}
const midiName = n => ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"][n % 12] + (Math.floor(n / 12) - 1);
export { midiName };

// A song track: "C4 E4:2 - G4:4" -> [[midi or 0, steps]]. Same as export.py song_notes().
export function songNotes(text) {
  return String(text || "").split(/\s+/).filter(Boolean).map(raw => {
    const [tok, mul] = raw.split(":");
    const k = mul && /^-?\d+$/.test(mul) ? Math.max(1, Math.min(255, +mul)) : 1;
    return [noteMidi(tok) || 0, k];
  });
}
export const songLength = snd => Math.max(0, ...(snd.tracks || []).slice(0, 4).map(t => songNotes(t.notes).reduce((a, n) => a + n[1], 0)));

// MIDI note a sound plays at its own rate when used as an instrument (export.py sound_root()).
export function soundRoot(snd) {
  const r = noteMidi(String(snd.root || ""));
  if (r) return r;
  if (snd.kind === "sfx") {
    const f = Math.max(20, +(snd.freq ?? 440));
    return Math.max(1, Math.min(127, Math.round(69 + 12 * Math.log2(f / 440))));
  }
  return 60;
}

// Returns { pcm: Float32Array (-1..1), rate }
export function soundPCM(snd) {
  if (snd.kind === "song" || snd.kind === "cdda") return { pcm: new Float32Array(0), rate: SYNTH_RATE };
  if (snd.kind === "instrument") {
    const d = { ...snd, freq: C4_HZ, freqEnd: C4_HZ, arp: null, dur: snd.dur ?? 0.6 };
    return { pcm: Float32Array.from(synthSfx(d, SYNTH_RATE), x => Math.max(-32768, Math.min(32767, Math.round(x * 29000))) / 32768), rate: SYNTH_RATE };
  }
  if (snd.kind === "pcm") {
    const bin = atob(snd.data || "");
    const n = bin.length >> 1, pcm = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
      if (v >= 32768) v -= 65536;
      pcm[i] = v / 32768;
    }
    return { pcm, rate: snd.rate || 22050 };
  }
  const pcm = snd.kind === "melody" ? synthMelody(snd, SYNTH_RATE) : synthSfx(snd, SYNTH_RATE);
  return { pcm: Float32Array.from(pcm, x => Math.max(-32768, Math.min(32767, Math.round(x * 29000))) / 32768), rate: SYNTH_RATE };
}

// SPU RAM used by a sound once ADPCM encoded (16 bytes per 28 samples, padded to 64)
const bytesCache = new Map();
export function soundBytes(snd) {
  if (snd.kind === "song" || snd.kind === "cdda") return 0;
  const key = snd.kind === "pcm" ? `pcm:${snd.rate}:${(snd.data || "").length}` : JSON.stringify(snd);
  if (bytesCache.has(key)) return bytesCache.get(key);
  if (bytesCache.size > 500) bytesCache.clear();
  const { pcm } = soundPCM(snd);
  const blocks = Math.max(1, Math.ceil(pcm.length / 28));
  const bytes = Math.ceil(blocks * 16 / 64) * 64;
  bytesCache.set(key, bytes);
  return bytes;
}
export const SPU_RAM = 0x7f000 - 0x1010;

// Convert an imported audio file into a project sound (mono 16-bit PCM).
export async function importAudioFile(file, maxRate = 22050) {
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  ctx.close();
  const rate = Math.min(maxRate, buf.sampleRate);
  const len = Math.floor(buf.duration * rate);
  const off = new OfflineAudioContext(1, Math.max(1, len), rate);
  const src = off.createBufferSource();
  src.buffer = buf; src.connect(off.destination); src.start();
  const out = (await off.startRendering()).getChannelData(0);
  const bytes = new Uint8Array(out.length * 2);
  for (let i = 0; i < out.length; i++) {
    const v = Math.max(-32768, Math.min(32767, Math.round(out[i] * 32767))) & 0xffff;
    bytes[2 * i] = v & 255; bytes[2 * i + 1] = v >> 8;
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { name: file.name.replace(/\.[^.]+$/, "").slice(0, 24), kind: "pcm", rate, data: btoa(bin), volume: 100, loop: false };
}

// CD audio: any file the browser can decode -> 44100 Hz 16-bit stereo WAV
// (Red Book format, what mkpsxiso puts on the disc). Returns { wav, seconds }.
export async function encodeCdAudio(file) {
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  ctx.close();
  const len = Math.max(1, Math.ceil(buf.duration * 44100));
  const off = new OfflineAudioContext(2, len, 44100);
  const src = off.createBufferSource();
  src.buffer = buf; src.connect(off.destination); src.start();
  const r = await off.startRendering();
  const L = r.getChannelData(0), R = r.getChannelData(1);
  const wav = new ArrayBuffer(44 + len * 4), d = new DataView(wav);
  const str = (o, t) => [...t].forEach((c, i) => d.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); d.setUint32(4, 36 + len * 4, true); str(8, "WAVE");
  str(12, "fmt "); d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 2, true);
  d.setUint32(24, 44100, true); d.setUint32(28, 44100 * 4, true); d.setUint16(32, 4, true); d.setUint16(34, 16, true);
  str(36, "data"); d.setUint32(40, len * 4, true);
  const q = x => Math.max(-32768, Math.min(32767, Math.round(x * 32767)));
  for (let i = 0, o = 44; i < len; i++, o += 4) { d.setInt16(o, q(L[i]), true); d.setInt16(o + 2, q(R[i]), true); }
  return { wav: new Uint8Array(wav), seconds: len / 44100 };
}

// Plays sounds with WebAudio: like the SPU, one-shots on 20 voices; music is
// a sample on one voice, a song on four, or a CD audio track (an <audio>
// element; opts.cdUrl(file) gives its address).
export const SONG_TRACKS = 4;
export class AudioPlayer {
  constructor(sounds, opts = {}) {
    this.sounds = sounds;
    this.opts = opts;
    this.ctx = null;
    this.buffers = new Map();
    this.musicSrc = null;
    this.musicIdx = -2;
    this.muted = false;
    this.song = null;
    this.cd = null;
    this.fpm = 3600;     // frames a minute (60 Hz)
  }
  ensure() {
    if (!this.ctx) {
      const C = window.AudioContext || window.webkitAudioContext;
      if (!C) return null;
      this.ctx = new C();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.5;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") this.ctx.resume();
    return this.ctx;
  }
  buffer(i) {
    if (!this.buffers.has(i)) {
      const { pcm, rate } = soundPCM(this.sounds[i]);
      const b = this.ctx.createBuffer(1, Math.max(1, pcm.length), Math.max(3000, rate));
      b.copyToChannel(pcm, 0);
      this.buffers.set(i, b);
    }
    return this.buffers.get(i);
  }
  source(i, loop, rate = 1, vol = 1) {
    const snd = this.sounds[i];
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer(i);
    src.loop = loop;
    src.playbackRate.value = rate;
    const g = this.ctx.createGain();
    g.gain.value = (snd.volume ?? 100) / 127 * vol;
    src.connect(g); g.connect(this.master);
    src.start();
    src.gainNode = g;
    return src;
  }
  playable(i) {
    const k = this.sounds[i]?.kind;
    return i >= 0 && i < this.sounds.length && k !== "song" && k !== "cdda";
  }
  play(i) {
    if (this.muted || !this.playable(i) || !this.ensure()) return;
    this.source(i, !!this.sounds[i].loop);
  }
  music(i) {
    if (i === this.musicIdx) return;
    this.musicIdx = i;
    if (this.musicSrc) { try { this.musicSrc.stop(); } catch (e) { /* already stopped */ } this.musicSrc = null; }
    this.songStop();
    if (this.cd) { this.cd.pause(); this.cd = null; }
    if (i < 0 || i >= this.sounds.length) return;
    const snd = this.sounds[i];
    if (snd.kind === "song") return this.songStart(snd);
    if (this.muted) return;
    if (snd.kind === "cdda") {
      if (!this.opts.cdUrl || !snd.file) return;
      this.cd = new Audio(this.opts.cdUrl(snd.file));
      this.cd.loop = snd.loop !== false;
      this.cd.volume = Math.max(0, Math.min(1, (snd.volume ?? 127) / 127 * 0.5));
      this.cd.play().catch(() => {});
      return;
    }
    if (!this.ensure()) return;
    this.musicSrc = this.source(i, !!snd.loop);
  }
  // ---- songs: stepped once per game frame, like the engine's music_update()
  songStart(snd) {
    const tracks = (snd.tracks || []).slice(0, SONG_TRACKS).map(t => {
      const notes = songNotes(t.notes);
      const inst = notes.length ? soundIndexByName(this.sounds, t.instrument) : -1;
      const ok = inst >= 0 && this.playable(inst);
      return { notes, inst: ok ? inst : -1, vol: Math.max(0, Math.min(127, t.volume ?? 100)), root: ok ? soundRoot(this.sounds[inst]) : 60, idx: 0, left: 0, src: null };
    });
    const length = Math.max(0, ...tracks.map(t => t.notes.reduce((a, n) => a + n[1], 0)));
    if (!length) return;
    this.song = { tracks, length, tempo: Math.max(30, Math.min(3600, Math.trunc(snd.tempo ?? 480))), vol: Math.max(0, Math.min(127, snd.volume ?? 100)),
      loop: snd.loop !== false, acc: 0, pos: 0 };
    this.songStep();
  }
  songStop() {
    if (!this.song) return;
    for (const t of this.song.tracks) this.noteOff(t);
    this.song = null;
  }
  noteOff(t) {
    if (!t.src) return;
    const src = t.src; t.src = null;
    try {
      const now = this.ctx.currentTime;
      src.gainNode.gain.setTargetAtTime(0, now, 0.02);
      src.stop(now + 0.15);
    } catch (e) { /* already stopped */ }
  }
  songNote(t) {
    this.noteOff(t);
    if (t.idx >= t.notes.length) { t.left = 0xffff; return; }
    const [note, steps] = t.notes[t.idx++];
    t.left = steps;
    if (!note || t.inst < 0 || this.muted || !this.ensure()) return;
    t.src = this.source(t.inst, false, 2 ** ((note - t.root) / 12), t.vol / 127 * this.song.vol / 127);
  }
  songStep() {
    const g = this.song;
    if (g.pos >= g.length) {
      if (!g.loop) { this.songStop(); return; }
      g.pos = 0;
      for (const t of g.tracks) { t.idx = 0; t.left = 0; }
    }
    for (const t of g.tracks) {
      if (t.inst < 0) continue;
      if (!t.left) this.songNote(t);
      if (t.left !== 0xffff) t.left--;
    }
    g.pos++;
  }
  tick() {
    if (!this.song) return;
    this.song.acc += this.song.tempo;
    while (this.song && this.song.acc >= this.fpm) { this.song.acc -= this.fpm; this.songStep(); }
  }
  stop() {
    this.music(-1);
    if (this.ctx) { this.ctx.close(); this.ctx = null; }
  }
}

function soundIndexByName(sounds, name) {
  return sounds.findIndex(s => s.name === name);
}
