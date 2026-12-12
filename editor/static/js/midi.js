// PSXForge - Standard MIDI File import, turned into a song (up to 4 tracks
// of one note at a time, on a grid of steps).
import { midiName } from "./audio.js";

export function parseMidi(buf) {
  const d = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer);
  let p = 0;
  const u8 = () => d.getUint8(p++), u16 = () => { const v = d.getUint16(p); p += 2; return v; }, u32 = () => { const v = d.getUint32(p); p += 4; return v; };
  const tag = () => String.fromCharCode(u8(), u8(), u8(), u8());
  const vlq = () => { let v = 0, b; do { b = u8(); v = (v << 7) | (b & 127); } while (b & 128); return v; };
  if (tag() !== "MThd") throw new Error("not a MIDI file");
  const hlen = u32(), format = u16(), ntracks = u16(), division = u16();
  p = 8 + hlen;
  if (division & 0x8000) throw new Error("SMPTE-timed MIDI files aren't supported");
  const tracks = [];
  let tempo = 500000;
  for (let t = 0; t < ntracks && p + 8 <= d.byteLength; t++) {
    const id = tag(), len = u32(), end = p + len;
    if (id !== "MTrk") { p = end; continue; }
    let time = 0, status = 0, name = "";
    const open = new Map(), notes = [];
    while (p < end) {
      time += vlq();
      let b = d.getUint8(p);
      if (b & 0x80) { p++; status = b; } else b = status;   // running status
      const hi = status & 0xf0, ch = status & 15;
      if (status === 0xff) {
        const type = u8(), n = vlq(), at = p;
        if (type === 0x51 && n === 3 && tempo === 500000) tempo = (d.getUint8(at) << 16) | (d.getUint8(at + 1) << 8) | d.getUint8(at + 2);
        if (type === 0x03) name = new TextDecoder().decode(new Uint8Array(d.buffer, d.byteOffset + at, n));
        p = at + n;
        if (type === 0x2f) break;
      } else if (status === 0xf0 || status === 0xf7) {
        p += vlq();
      } else if (hi === 0x90 || hi === 0x80) {
        const note = u8(), vel = u8(), key = ch * 128 + note;
        if (hi === 0x90 && vel > 0) { if (!open.has(key)) open.set(key, { t: time, n: note, ch, vel }); }
        else if (open.has(key)) { const o = open.get(key); open.delete(key); notes.push({ ...o, dur: time - o.t }); }
      } else if (hi === 0xc0 || hi === 0xd0) p += 1;
      else p += 2;
    }
    for (const o of open.values()) notes.push({ ...o, dur: Math.max(1, time - o.t) });
    p = end;
    tracks.push({ name, notes });
  }
  return { format, ppq: division, tempo, tracks };
}

// Pick the busiest parts (a part = one track's notes on one channel; drums on
// channel 10 are left out) and write them as note lists.
export function midiToSong(midi, { stepsPerBeat = 4, maxTracks = 4 } = {}) {
  const parts = [];
  midi.tracks.forEach((tr, ti) => {
    const byCh = new Map();
    for (const n of tr.notes) if (n.ch !== 9) (byCh.get(n.ch) || byCh.set(n.ch, []).get(n.ch)).push(n);
    for (const [ch, notes] of byCh) parts.push({ name: tr.name || `track ${ti + 1}${byCh.size > 1 ? ` ch ${ch + 1}` : ""}`, notes });
  });
  parts.sort((a, b) => b.notes.length - a.notes.length);
  const step = midi.ppq / stepsPerBeat;
  const out = parts.slice(0, maxTracks).map(part => {
    // quantize, then one note at a time: the highest note wins a shared start,
    // and each note ends where the next one starts
    const q = new Map();
    for (const n of part.notes) {
      const s = Math.round(n.t / step), e = Math.max(s + 1, Math.round((n.t + n.dur) / step));
      if (!q.has(s) || q.get(s).n < n.n) q.set(s, { s, e, n: n.n });
    }
    const list = [...q.values()].sort((a, b) => a.s - b.s);
    const toks = [];
    let pos = 0;
    const emit = (tok, k) => { while (k > 0) { const c = Math.min(255, k); toks.push(c > 1 ? `${tok}:${c}` : tok); k -= c; tok = "-"; } };
    list.forEach((n, i) => {
      if (n.s > pos) emit("-", n.s - pos);
      const end = Math.min(n.e, i + 1 < list.length ? list[i + 1].s : n.e);
      emit(midiName(n.n), end - n.s);
      pos = end;
    });
    const avg = list.reduce((a, n) => a + n.n, 0) / Math.max(1, list.length);
    return { name: part.name, notes: toks.join(" "), count: list.length, avg };
  });
  const bpm = 60e6 / midi.tempo;
  return { tempo: Math.max(30, Math.min(3600, Math.round(bpm * stepsPerBeat))), bpm, tracks: out, skipped: Math.max(0, parts.length - maxTracks) };
}
