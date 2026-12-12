// PSXForge - converts images into PS1 4bpp textures (16 colour CLUT).

export function imageToTexture(img, name, size = 64, transparent = false) {
  const c = document.createElement("canvas");
  c.width = size; c.height = size;
  const ctx = c.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(img, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data;
  const px = [];
  const alpha = [];
  for (let i = 0; i < size * size; i++) {
    px.push([data[i * 4], data[i * 4 + 1], data[i * 4 + 2]]);
    alpha.push(data[i * 4 + 3] >= 128);
  }
  const k = transparent ? 15 : 16;
  const opaque = px.filter((_, i) => alpha[i]);
  const pal = kmeans(opaque.length ? opaque : px, k);
  const palette = transparent ? [[0, 0, 0], ...pal] : pal;
  while (palette.length < 16) palette.push([0, 0, 0]);
  const off = transparent ? 1 : 0;
  const indices = px.map((p, i) => transparent && !alpha[i] ? 0 : nearest(pal, p) + off);
  return { name, w: size, h: size, palette, indices, transparent };
}

function nearest(pal, p) {
  let best = 0, bd = 1e9;
  for (let j = 0; j < pal.length; j++) {
    const q = pal[j], d = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
    if (d < bd) { bd = d; best = j; }
  }
  return best;
}

// k-means++ style quantiser, deterministic.
function kmeans(px, k, iters = 12) {
  const sample = px.length > 4096 ? px.filter((_, i) => i % Math.ceil(px.length / 4096) === 0) : px;
  const cent = [sample[0].slice()];
  while (cent.length < k) {
    let far = sample[0], fd = -1;
    for (const p of sample) {
      const d = Math.min(...cent.map(c => (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2 + (p[2] - c[2]) ** 2));
      if (d > fd) { fd = d; far = p; }
    }
    if (fd <= 0) break;
    cent.push(far.slice());
  }
  for (let it = 0; it < iters; it++) {
    const sum = cent.map(() => [0, 0, 0, 0]);
    for (const p of sample) { const j = nearest(cent, p); sum[j][0] += p[0]; sum[j][1] += p[1]; sum[j][2] += p[2]; sum[j][3]++; }
    sum.forEach((s, j) => { if (s[3]) cent[j] = [s[0] / s[3], s[1] / s[3], s[2] / s[3]]; });
  }
  return cent.map(c => c.map(Math.round));
}

// Render a texture into a canvas for thumbnails.
export function textureToCanvas(t, scale = 1) {
  const c = document.createElement("canvas");
  c.width = t.w; c.height = t.h;
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(t.w, t.h);
  for (let i = 0; i < t.w * t.h; i++) {
    const ix = t.indices[i], col = t.palette[ix] || [0, 0, 0];
    img.data[i * 4] = col[0] & 0xf8; img.data[i * 4 + 1] = col[1] & 0xf8; img.data[i * 4 + 2] = col[2] & 0xf8;
    img.data[i * 4 + 3] = t.transparent && ix === 0 ? 0 : 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}
