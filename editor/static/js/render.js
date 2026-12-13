// PSXForge - software renderer that mimics the PlayStation GPU/GTE:
// 320x240, integer vertex snapping, affine texture mapping, ordering-table
// depth sorting (no z-buffer), 15-bit colour with 4x4 ordered dithering.
import { ONE, isin, icos, rotMatrix, mul3, FACE_DOUBLE, FACE_UNLIT, FACE_SEMI, FACE_FLOOR } from "./compile.js";

export const W = 320, H = 240, GEOM_SCREEN = 180, NEAR_Z = 24, OT_SHIFT = 2, OT_LEN = 2048;
const DITHER = [-4, 0, -3, 1, 2, -2, 3, -1, -3, 1, -4, 0, 3, -1, 2, -2];

export class PS1Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    canvas.width = W; canvas.height = H;
    this.ctx = canvas.getContext("2d");
    this.img = this.ctx.createImageData(W, H);
    this.px = new Uint32Array(this.img.data.buffer);
    this.ids = new Int32Array(W * H);
    this.tris = [];
    this.view = null;
    this.eye = [0, 0, 0];
    this.accurate = false;  // true = drop near triangles exactly like the PS1 runtime
    this.stats = { tris: 0, drawn: 0 };
  }

  // Camera: same maths as the runtime's look_at() (engine space, Y down).
  lookAt(eye, at) {
    let z = [at[0] - eye[0], at[1] - eye[1], at[2] - eye[2]];
    let l = Math.hypot(...z) || 1; z = z.map(v => v / l);
    const up = [0, -1, 0];
    let x = [z[1] * up[2] - z[2] * up[1], z[2] * up[0] - z[0] * up[2], z[0] * up[1] - z[1] * up[0]];
    l = Math.hypot(...x) || 1; x = x.map(v => v / l);
    let y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    this.view = [x, y, z];
    this.eye = eye.slice();
  }

  toCam(p) {
    const d = [p[0] - this.eye[0], p[1] - this.eye[1], p[2] - this.eye[2]], v = this.view;
    return [v[0][0] * d[0] + v[0][1] * d[1] + v[0][2] * d[2], v[1][0] * d[0] + v[1][1] * d[1] + v[1][2] * d[2], v[2][0] * d[0] + v[2][1] * d[1] + v[2][2] * d[2]];
  }
  project(c) { return [W / 2 + GEOM_SCREEN * c[0] / c[2], H / 2 + GEOM_SCREEN * c[1] / c[2]]; }
  // Ray from a screen point (internal pixels) in engine space.
  ray(sx, sy) {
    const d = [(sx - W / 2) / GEOM_SCREEN, (sy - H / 2) / GEOM_SCREEN, 1], v = this.view;
    return { o: this.eye.slice(), d: [0, 1, 2].map(i => v[0][i] * d[0] + v[1][i] * d[1] + v[2][i] * d[2]) };
  }

  begin() { this.tris.length = 0; this.stats.tris = 0; }

  // mesh: compiled mesh, st: {x,y,z,rx,ry,rz,scale}, scene: compiled scene
  drawMesh(mesh, st, scene, tex, id, tint) {
    // body parts (st.yawLast) turn in their own frame first, then by their facing (engine.c draw_mesh)
    const R = st.yawLast ? mul3(rotMatrix(0, st.ry, 0), rotMatrix(st.rx, 0, st.rz)) : rotMatrix(st.rx, st.ry, st.rz), s = st.scale / ONE;
    const L = scene.light.map(v => v / ONE), amb = scene.ambient.map(v => v / 256);
    const cam = new Array(mesh.verts.length);
    for (let i = 0; i < mesh.verts.length; i++) {
      const v = mesh.verts[i];
      const w = [0, 1, 2].map(k => (R[k][0] * v[0] + R[k][1] * v[1] + R[k][2] * v[2]) * s + [st.x, st.y, st.z][k]);
      cam[i] = this.toCam(w);
    }
    for (const f of mesh.faces) {
      this.stats.tris++;
      const c0 = cam[f.v[0]], c1 = cam[f.v[1]], c2 = cam[f.v[2]];
      if (!c0 || !c1 || !c2) continue;
      // lighting (gte_nccs): col * (BK + max(0, L . (R n)))
      let col = f.col;
      if (!(f.flags & FACE_UNLIT)) {
        const n = [0, 1, 2].map(k => (R[k][0] * f.n[0] + R[k][1] * f.n[1] + R[k][2] * f.n[2]) / ONE);
        const d = Math.max(0, Math.min(1, L[0] * n[0] + L[1] * n[1] + L[2] * n[2]));
        col = [0, 1, 2].map(k => Math.min(255, Math.floor(f.col[k] * (amb[k] + d))));
      }
      if (tint) col = col.map((c, k) => Math.min(255, (c + tint[k]) >> 1));
      const uv = f.uv;
      const polys = this.clipNear([[c0, uv[0], uv[1]], [c1, uv[2], uv[3]], [c2, uv[4], uv[5]]]);
      if (!polys) continue;
      for (let k = 1; k < polys.length - 1; k++) {
        const P = [polys[0], polys[k], polys[k + 1]];
        const sc = P.map(p => this.project(p[0]).map(Math.round)); // vertex snapping
        const nclip = (sc[1][0] - sc[0][0]) * (sc[2][1] - sc[0][1]) - (sc[2][0] - sc[0][0]) * (sc[1][1] - sc[0][1]);
        if (nclip >= 0 && !(f.flags & FACE_DOUBLE)) continue;
        if (sc.some(p => Math.abs(p[0]) > 1000 || Math.abs(p[1]) > 900)) continue;
        const zs = P.map(p => Math.floor(p[0][2]));
        const depth = Math.trunc((zs[0] + zs[1] + zs[2]) / 3);
        if (scene.fog_on && depth >= scene.fog_far) continue;          // fully fogged
        // gte_avsz3 (ZSF3 = 0x155) then >> OT_SHIFT, as in engine.c
        let otz = (((zs[0] + zs[1] + zs[2]) * 0x155) >> 12) >> OT_SHIFT;
        if (otz <= 0 || otz >= OT_LEN) continue;
        if (f.flags & FACE_FLOOR) otz = OT_LEN - 1;
        let fc = col;
        if (scene.fog_on && depth > scene.fog_near) {
          const t = Math.min(256, Math.trunc(((depth - scene.fog_near) << 8) / Math.max(1, scene.fog_far - scene.fog_near)));
          fc = col.map((c0, k) => { const tg = tex ? Math.trunc(scene.fog[k] * 128 / 255) : scene.fog[k]; return c0 + (((tg - c0) * t) >> 8); });
        }
        this.tris.push({ sc, uv: P.map(p => [p[1], p[2]]), col: fc, tex, otz, id, semi: f.flags & FACE_SEMI, seq: this.tris.length });
      }
    }
  }

  // Blob shadow: an octagon of subtractive triangles on the ground (engine.c draw_shadow)
  drawShadow(cx, gy, cz, r, dark, id) {
    const c = this.toCam([cx, gy, cz]);
    const pts = [];
    for (let k = 0; k < 8; k++) {
      const a = k * 512;
      pts.push(this.toCam([cx + ((icos(a) * r) >> 12), gy, cz + ((isin(a) * r) >> 12)]));
    }
    let slot = 0;
    for (let k = 0; k < 8; k++) {
      const P = [c, pts[k], pts[(k + 1) & 7]];
      if (P.some(p => p[2] < NEAR_Z)) return;
      const zs = P.map(p => Math.floor(p[2]));
      const otz = ((((zs[0] + zs[1] + zs[2]) * 0x155) >> 12) >> OT_SHIFT) - 2;
      if (otz <= 1 || otz >= OT_LEN - 1) return;
      if (!slot) slot = otz;
      const sc = P.map(p => this.project(p).map(Math.round));
      this.tris.push({ sc, uv: [[0, 0], [0, 0], [0, 0]], col: [dark, dark, dark], tex: null, otz: slot, id: -1, semi: 2, seq: this.tris.length });
    }
  }

  clipNear(poly) {
    const inside = poly.map(p => p[0][2] >= NEAR_Z);
    if (inside.every(Boolean)) return poly;
    if (this.accurate || !inside.some(Boolean)) return null;
    const out = [];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length], ia = inside[i], ib = inside[(i + 1) % poly.length];
      if (ia) out.push(a);
      if (ia !== ib) {
        const t = (NEAR_Z - a[0][2]) / (b[0][2] - a[0][2]);
        out.push([[0, 1, 2].map(k => a[0][k] + (b[0][k] - a[0][k]) * t), a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
      }
    }
    return out.length >= 3 ? out : null;
  }

  // Draw everything: far buckets first, newest-first inside a bucket (like addPrim/DrawOTag).
  // hud: optional { box: [y0, y1] | null, fade } overlay drawn on top (subtractive tiles)
  end(bg, hud) {
    const bgc = 0xff000000 | ((bg[2] & 0xf8) << 16) | ((bg[1] & 0xf8) << 8) | (bg[0] & 0xf8);
    this.px.fill(bgc);
    this.ids.fill(-1);
    this.tris.sort((a, b) => b.otz - a.otz || b.seq - a.seq);
    this.stats.drawn = this.tris.length;
    for (const t of this.tris) this.raster(t);
    if (hud) {
      if (hud.box) this.darken(hud.box[0], hud.box[1], 140);
      for (const [x, y, w, h, c] of hud.wins || []) {   // draw_box(): fill, then a 2-pixel border
        if (c >= 0) { this.fillRect(x, y, w, h, [(c >> 16) & 255, (c >> 8) & 255, c & 255]); continue; }   // draw_rect()
        this.fillRect(x, y, w, h, [20, 28, 96]);
        for (const r of [[x, y, w, 2], [x, y + h - 2, w, 2], [x, y, 2, h], [x + w - 2, y, 2, h]]) this.fillRect(...r, [210, 210, 230]);
      }
      if (hud.fade > 0) this.darken(0, H, Math.min(255, hud.fade));
    }
    this.ctx.putImageData(this.img, 0, 0);
  }

  raster(t) {
    const [[x0, y0], [x1, y1], [x2, y2]] = t.sc;
    const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (area === 0) return;
    const minX = Math.max(0, Math.min(x0, x1, x2)), maxX = Math.min(W - 1, Math.max(x0, x1, x2) - 1);
    const minY = Math.max(0, Math.min(y0, y1, y2)), maxY = Math.min(H - 1, Math.max(y0, y1, y2) - 1);
    if (minX > maxX || minY > maxY) return;
    const px = this.px, ids = this.ids, tex = t.tex, id = t.id, semi = t.semi;
    const [r, g, b] = t.col;
    const flat = 0xff000000 | ((b & 0xf8) << 16) | ((g & 0xf8) << 8) | (r & 0xf8);
    const inv = 1 / area;
    const [[u0, v0], [u1, v1], [u2, v2]] = t.uv;
    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x++) {
        const pxx = x + 0.5;
        let w0 = (x1 - pxx) * (y2 - py) - (x2 - pxx) * (y1 - py);
        let w1 = (x2 - pxx) * (y0 - py) - (x0 - pxx) * (y2 - py);
        let w2 = (x0 - pxx) * (y1 - py) - (x1 - pxx) * (y0 - py);
        if (area < 0) { w0 = -w0; w1 = -w1; w2 = -w2; }
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const o = y * W + x;
        let c = flat;
        if (tex) {
          const a = Math.abs(inv);
          // affine (screen-space) interpolation, like the real GPU
          const u = ((w0 * u0 + w1 * u1 + w2 * u2) * a) | 0, v = ((w0 * v0 + w1 * v1 + w2 * v2) * a) | 0;
          const ti = tex.idx[(v % tex.h) * tex.w + (u % tex.w)];
          if (tex.trans[ti]) continue;
          const tc = tex.pal[ti], d = DITHER[(y & 3) * 4 + (x & 3)];
          const cr = Math.min(255, Math.max(0, (((tc & 0xff) * r) >> 7) + d));
          const cg = Math.min(255, Math.max(0, ((((tc >> 8) & 0xff) * g) >> 7) + d));
          const cb = Math.min(255, Math.max(0, ((((tc >> 16) & 0xff) * b) >> 7) + d));
          c = 0xff000000 | ((cb & 0xf8) << 16) | ((cg & 0xf8) << 8) | (cr & 0xf8);
        }
        if (semi === 2) {            // subtractive (shadows)
          const p = px[o];
          c = 0xff000000 | (Math.max(0, ((p >> 16) & 0xff) - b) << 16) | (Math.max(0, ((p >> 8) & 0xff) - g) << 8) | Math.max(0, (p & 0xff) - r);
          px[o] = c;
          continue;
        } else if (semi) {
          const p = px[o];
          c = 0xff000000 | ((((p >> 1) & 0x7f7f7f) + ((c >> 1) & 0x7f7f7f)) & 0xffffff);
        }
        px[o] = c;
        ids[o] = id;
      }
    }
  }

  fillRect(x, y, w, h, [r, g, b]) {
    const c = 0xff000000 | ((b & 0xf8) << 16) | ((g & 0xf8) << 8) | (r & 0xf8);
    for (let yy = Math.max(0, y); yy < Math.min(H, y + h); yy++)
      this.px.fill(c, yy * W + Math.max(0, x), yy * W + Math.max(0, Math.min(W, x + w)));
  }
  darken(y0, y1, amount) {
    const px = this.px;
    for (let o = Math.max(0, y0) * W; o < Math.min(H, y1) * W; o++) {
      const p = px[o];
      px[o] = 0xff000000 | (Math.max(0, ((p >> 16) & 0xff) - amount) << 16) | (Math.max(0, ((p >> 8) & 0xff) - amount) << 8) | Math.max(0, (p & 0xff) - amount);
    }
  }

  pick(sx, sy) {
    sx |= 0; sy |= 0;
    if (sx < 0 || sy < 0 || sx >= W || sy >= H) return -1;
    return this.ids[sy * W + sx];
  }
}
