/* Card Display — image pipeline: the output contract (palette, panel conversion),
   card detection, border trim, 3:4 fit, OCR image prep, the text-only card,
   and panel calibration.
   Port of the Flutter ImageProcessor plus the web-only auto-crop. Loads first. */
(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Output contract
  // ---------------------------------------------------------------------------
  const W = 300, H = 400;
  const PALETTE = [[0, 0, 0], [255, 255, 255], [255, 0, 0], [255, 255, 0]];

  function nearestColor(r, g, b) {
    let best = PALETTE[0], bestDistance = Infinity;
    for (let i = 0; i < PALETTE.length; i++) {
      const c = PALETTE[i];
      const dr = r - c[0], dg = g - c[1], db = b - c[2];
      const d = 0.30 * dr * dr + 0.59 * dg * dg + 0.11 * db * db;
      if (d < bestDistance) { bestDistance = d; best = c; }
    }
    return best;
  }

  // ---------------------------------------------------------------------------
  // Photo conversion for the panel. Must stay equivalent to convertForPanel in
  // mobile/lib/src/services/image_processor.dart: same constants, same order of
  // operations, doubles throughout. The shared fixture hash in both test suites
  // pins the result.
  // ---------------------------------------------------------------------------
  const TUNE = {
    blackCut: 0.08, whiteCut: 0.92, // near-black and near-white become solid ink
    midtone: 0.40, minGamma: 0.70, // lift dark art until its median reaches 0.40, never past gamma 0.70
    sharpen: 1.6, local: 0.35, // fine sharpening (radius 1) and local contrast (radius 10)
    chromaFloor: 8, paperFloor: 32, // ignore faint color casts, more so on light paper
    saturation: 1.25, // strengthen real color
  };
  // Red and yellow as the panel shows them, on a scale where the panel's own
  // black is 0 and its own white is 1. Pure values until measured with calibrate.html.
  const INKS = { red: [1, 0, 0], yellow: [1, 1, 0] };

  // Two box passes, edges clamped.
  function boxBlur2(src, w, h, r) {
    const n = 2 * r + 1;
    let s = src;
    for (let pass = 0; pass < 2; pass++) {
      const t = new Float64Array(w * h), o = new Float64Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let a = 0;
          for (let k = -r; k <= r; k++) a += s[y * w + Math.min(w - 1, Math.max(0, x + k))];
          t[y * w + x] = a / n;
        }
      }
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let a = 0;
          for (let k = -r; k <= r; k++) a += t[Math.min(h - 1, Math.max(0, y + k)) * w + x];
          o[y * w + x] = a / n;
        }
      }
      s = o;
    }
    return s;
  }

  // RGBA bytes in, exact palette RGBA out, in place.
  function convertForPanel(imageData, inks = INKS) {
    const { width: w, height: h, data: d } = imageData, n = w * h;
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

    // 1. Levels: stretch the photo's own black and white points to full range.
    const y0 = new Uint8Array(n), hist = new Uint32Array(256);
    for (let i = 0, p = 0; i < n; i++, p += 4) { y0[i] = Math.round(luma(d[p], d[p + 1], d[p + 2])); hist[y0[i]]++; }
    const percentile = f => { let c = 0; for (let v = 0; v < 256; v++) { c += hist[v]; if (c >= f * n) return v; } return 255; };
    const lo = Math.min(48, percentile(0.01)), hi = Math.max(170, percentile(0.985));
    const level = new Float64Array(256);
    for (let v = 0; v < 256; v++) level[v] = clamp(((v - lo) / (hi - lo) - TUNE.blackCut) / (TUNE.whiteCut - TUNE.blackCut), 0, 1);

    // 2. Lift: brighten dark art, judged by the median of pixels that are
    // neither solid black nor solid white.
    let total = 0, seen = 0, median = 0.5;
    for (let v = 0; v < 256; v++) if (level[v] > 0.04 && level[v] < 0.98) total += hist[v];
    for (let v = 0; v < 256 && total; v++) {
      if (!(level[v] > 0.04 && level[v] < 0.98)) continue;
      seen += hist[v];
      if (seen * 2 >= total) { median = level[v]; break; }
    }
    const gamma = clamp(Math.log(TUNE.midtone) / Math.log(median), TUNE.minGamma, 1);
    const curve = new Float64Array(256);
    for (let v = 0; v < 256; v++) curve[v] = Math.round(Math.pow(level[v], gamma) * 65280) / 256;

    // 3. Sharpen lightness at the panel's own pixel size.
    const tone = new Float64Array(n);
    for (let i = 0; i < n; i++) tone[i] = curve[y0[i]];
    const fine = boxBlur2(tone, w, h, 1), wide = boxBlur2(tone, w, h, 10);

    // 4. Split every pixel into ink shares (white, red, yellow; the rest is
    // black), so the dither never chases a color the panel cannot make.
    const R = inks.red, Y = inks.yellow;
    const lumR = luma(R[0], R[1], R[2]), lumY = luma(Y[0], Y[1], Y[2]);
    // Solve t = white·(1,1,1) + red·R + yellow·Y (inverse of the 3×3 ink matrix).
    const det = (R[1] * Y[2] - R[2] * Y[1]) - (R[0] * Y[2] - R[2] * Y[0]) + (R[0] * Y[1] - R[1] * Y[0]);
    const er = new Float64Array(n), eg = new Float64Array(n), eb = new Float64Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const s = clamp(tone[i] + TUNE.sharpen * (tone[i] - fine[i]) + TUNE.local * (tone[i] - wide[i]), 0, 255);
      const y = luma(d[p], d[p + 1], d[p + 2]);
      const cr = d[p] - y, cg = d[p + 1] - y, cb = d[p + 2] - y;
      const m = Math.max(Math.abs(cr), Math.abs(cg), Math.abs(cb));
      const floor = TUNE.chromaFloor + (TUNE.paperFloor - TUNE.chromaFloor) * clamp((s - 200) / 55, 0, 1);
      const k = m <= floor ? 0 : ((m - floor) / m) * TUNE.saturation * clamp((s + 20) / (y + 20), 0.6, 2);
      const r = clamp(s + cr * k, 0, 255) / 255, g = clamp(s + cg * k, 0, 255) / 255, b = clamp(s + cb * k, 0, 255) / 255;
      let ww = (r * (R[1] * Y[2] - R[2] * Y[1]) - g * (R[0] * Y[2] - R[2] * Y[0]) + b * (R[0] * Y[1] - R[1] * Y[0])) / det;
      let wr = ((g * Y[2] - b * Y[1]) - (r * Y[2] - b * Y[0]) + (r * Y[1] - g * Y[0])) / det;
      let wy = ((R[1] * b - R[2] * g) - (R[0] * b - R[2] * r) + (R[0] * g - R[1] * r)) / det;
      ww = Math.max(0, ww); wr = Math.max(0, wr); wy = Math.max(0, wy);
      // Dropping an impossible ink changes lightness; put it back.
      const want = luma(r, g, b), got = ww + wr * lumR + wy * lumY;
      if (got > 1e-9) { const f = want / got; ww *= f; wr *= f; wy *= f; }
      const sum = ww + wr + wy;
      if (sum > 1) { // brighter than these inks can be: mix in white
        ww /= sum; wr /= sum; wy /= sum;
        const have = ww + wr * lumR + wy * lumY, q = clamp((want - have) / Math.max(1e-9, 1 - have), 0, 1);
        ww += (1 - ww) * q; wr *= 1 - q; wy *= 1 - q;
      }
      er[i] = ww + wr * R[0] + wy * Y[0];
      eg[i] = ww + wr * R[1] + wy * Y[1];
      eb[i] = ww + wr * R[2] + wy * Y[2];
    }

    // 5. Floyd–Steinberg against the inks, every second row right to left.
    const ink = [[0, 0, 0], [1, 1, 1], R, Y]; // same order as PALETTE
    for (let y = 0; y < h; y++) {
      const dir = y % 2 ? -1 : 1;
      for (let step = 0; step < w; step++) {
        const x = dir === 1 ? step : w - 1 - step, i = y * w + x;
        let best = 0, bestDistance = Infinity;
        for (let j = 0; j < 4; j++) {
          const dr = er[i] - ink[j][0], dg = eg[i] - ink[j][1], db = eb[i] - ink[j][2];
          const distance = 0.30 * dr * dr + 0.59 * dg * dg + 0.11 * db * db;
          if (distance < bestDistance) { bestDistance = distance; best = j; }
        }
        const dr = er[i] - ink[best][0], dg = eg[i] - ink[best][1], db = eb[i] - ink[best][2];
        const spread = (sx, sy, f) => {
          if (sx < 0 || sx >= w || sy >= h) return;
          const k = sy * w + sx;
          er[k] += dr * f; eg[k] += dg * f; eb[k] += db * f;
        };
        spread(x + dir, y, 7 / 16); spread(x - dir, y + 1, 3 / 16); spread(x, y + 1, 5 / 16); spread(x + dir, y + 1, 1 / 16);
        const c = PALETTE[best], p = i * 4;
        d[p] = c[0]; d[p + 1] = c[1]; d[p + 2] = c[2]; d[p + 3] = 255;
      }
    }
    return imageData;
  }

  // Snap every pixel to the nearest palette color, no diffusion (used for text cards).
  function snapToPalette(imageData) {
    const d = imageData.data;
    for (let p = 0; p < d.length; p += 4) {
      const c = nearestColor(d[p], d[p + 1], d[p + 2]);
      d[p] = c[0]; d[p + 1] = c[1]; d[p + 2] = c[2]; d[p + 3] = 255;
    }
    return imageData;
  }

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  function sourceSize(img) {
    return { w: img.naturalWidth || img.videoWidth || img.width, h: img.naturalHeight || img.videoHeight || img.height };
  }

  // Draw a region of an image into a target size, halving in steps so large
  // phone photos downscale cleanly in every browser.
  function drawScaled(img, sx, sy, sw, sh, dw, dh) {
    let src = img, cx = sx, cy = sy, cw = sw, ch = sh;
    while (cw / 2 >= dw && ch / 2 >= dh) {
      const nw = Math.floor(cw / 2), nh = Math.floor(ch / 2);
      const c = makeCanvas(nw, nh);
      const g = c.getContext('2d');
      g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
      g.drawImage(src, cx, cy, cw, ch, 0, 0, nw, nh);
      src = c; cx = 0; cy = 0; cw = nw; ch = nh;
    }
    const out = makeCanvas(dw, dh);
    const g = out.getContext('2d');
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(src, cx, cy, cw, ch, 0, 0, dw, dh);
    return out;
  }

  // Center crop to 3:4 (port of ImageProcessor._centerCrop).
  function cropRect(img) {
    const { w: sw, h: sh } = sourceSize(img);
    const target = 3 / 4;
    if (sw / sh > target) {
      const cw = Math.round(sh * target);
      return { x: Math.floor((sw - cw) / 2), y: 0, w: cw, h: sh };
    }
    const ch = Math.round(sw / target);
    return { x: 0, y: Math.floor((sh - ch) / 2), w: sw, h: ch };
  }

  // Port of ImageProcessor.inspectFile: glare ratio and a crude detail score.
  function inspectImage(img) {
    const { w: iw, h: ih } = sourceSize(img);
    const w = 240, h = Math.max(2, Math.round(ih * (240 / iw)));
    const c = drawScaled(img, 0, 0, iw, ih, w, h);
    const d = c.getContext('2d').getImageData(0, 0, w, h).data;
    const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let highlights = 0, samples = 0, detail = 0;
    for (let y = 1; y < h - 1; y += 2) {
      for (let x = 1; x < w - 1; x += 2) {
        const p = (y * w + x) * 4;
        const r = d[p], g = d[p + 1], b = d[p + 2];
        if (r > 245 && g > 245 && b > 245) highlights++;
        const q = p + 4;
        detail += Math.abs(lum(r, g, b) - lum(d[q], d[q + 1], d[q + 2]));
        samples++;
      }
    }
    const highlightRatio = samples ? highlights / samples : 0;
    const detailScore = samples ? detail / samples : 0;
    const warnings = [];
    if (highlightRatio > 0.035) warnings.push('Strong glare detected. Remove the sleeve or change the camera angle.');
    if (detailScore < 12) warnings.push('The image may be blurry. Hold the phone steady and retake it.');
    return { highlightRatio, detailScore, warnings };
  }

  // ---------------------------------------------------------------------------
  // Auto-crop: find the card against its background, straighten it, trim a
  // solid black border, fit to 3:4. From scratch, no OpenCV.
  // ---------------------------------------------------------------------------
  const CARD_W = 900, CARD_H = 1200;
  const TRIM = { dark: 64, share: 0.92, slack: 0.01, min: 0.015, max: 0.07, margin: 0.015 };
  const FIT_MAX_CROP = 0.04;

  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  function median(values) {
    values.sort((a, b) => a - b);
    return values[values.length >> 1];
  }

  // 3×3 erode (AND) or dilate (OR) on a 0/1 mask, as two separable passes.
  function morph(mask, w, h, dilate) {
    const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    const pick = dilate ? (a, b, c) => a | b | c : (a, b, c) => a & b & c;
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) tmp[i] = pick(mask[x > 0 ? i - 1 : i], mask[i], mask[x < w - 1 ? i + 1 : i]);
    }
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) out[i] = pick(tmp[y > 0 ? i - w : i], tmp[i], tmp[y < h - 1 ? i + w : i]);
    }
    return out;
  }

  // Largest 4-connected component: a label map and the winning label, plus the
  // number of other blobs of at least minOther pixels that stay clear of the
  // image edge (text and symbols on a card face; a table around a card has few).
  function largestComponent(mask, w, h, minOther = Infinity) {
    const n = w * h, labels = new Int32Array(n), queue = new Int32Array(n);
    let best = 0, bestSize = 0, next = 0, inner = 0;
    for (let s = 0; s < n; s++) {
      if (!mask[s] || labels[s]) continue;
      next++;
      let head = 0, tail = 0, edge = false;
      queue[tail++] = s; labels[s] = next;
      while (head < tail) {
        const i = queue[head++], x = i % w;
        if (x === 0 || x === w - 1 || i < w || i >= n - w) edge = true;
        if (x > 0 && mask[i - 1] && !labels[i - 1]) { labels[i - 1] = next; queue[tail++] = i - 1; }
        if (x < w - 1 && mask[i + 1] && !labels[i + 1]) { labels[i + 1] = next; queue[tail++] = i + 1; }
        if (i >= w && mask[i - w] && !labels[i - w]) { labels[i - w] = next; queue[tail++] = i - w; }
        if (i + w < n && mask[i + w] && !labels[i + w]) { labels[i + w] = next; queue[tail++] = i + w; }
      }
      if (tail >= minOther && !edge) inner++;
      if (tail > bestSize) { bestSize = tail; best = next; }
    }
    if (bestSize >= minOther) inner--; // the winner is not an "other" blob (edge-touching winners are rejected anyway)
    return { labels, label: best, size: bestSize, others: Math.max(0, inner) };
  }

  function isConvex(q) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
      const cross = Math.sign((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]));
      if (!cross || (sign && cross !== sign)) return false;
      sign = cross;
    }
    return true;
  }

  // Every detection attempt runs on a small copy of the photo. steps are
  // color distances from the background, tried from strict to loose, so a
  // black-framed card is still separated from a dark table.
  const DETECT = {
    width: 480, ring: 0.05, steps: [40, 28, 20, 14, 10, 7], noise: 1.3,
    minBlob: 0.02, minArea: 0.12, minRatio: 1.22, maxRatio: 1.62,
    tolerance: 1.6, support: 0.72, meanSupport: 0.82, skew: 10, stray: 0.006,
  };

  // The background as a flat color plane per channel, fitted to the photo's
  // outer ring, so uneven light does not read as a card. The worst fifth of
  // the ring is dropped once and the plane fitted again.
  function fitBackground(d, w, h) {
    const rx = Math.max(1, Math.round(w * DETECT.ring)), ry = Math.max(1, Math.round(h * DETECT.ring));
    let ring = [];
    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w; x += 2) if (x < rx || x >= w - rx || y < ry || y >= h - ry) ring.push(y * w + x);
    }
    const fit = ids => {
      // Normal equations for value = a + b·u + c·v, with u and v centered.
      let n = 0, su = 0, sv = 0, suu = 0, suv = 0, svv = 0;
      const t = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      for (const i of ids) {
        const u = (i % w) / w - 0.5, v = Math.floor(i / w) / h - 0.5;
        n++; su += u; sv += v; suu += u * u; suv += u * v; svv += v * v;
        for (let c = 0; c < 3; c++) { const q = d[i * 4 + c]; t[c][0] += q; t[c][1] += q * u; t[c][2] += q * v; }
      }
      const det3 = (a, b, c) => a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
      const A = [n, su, sv], B = [su, suu, suv], C = [sv, suv, svv], D = det3(A, B, C) || 1;
      return t.map(q => [
        det3([q[0], su, sv], [q[1], suu, suv], [q[2], suv, svv]) / D,
        det3([n, q[0], sv], [su, q[1], suv], [sv, q[2], svv]) / D,
        det3([n, su, q[0]], [su, suu, q[1]], [sv, suv, q[2]]) / D,
      ]);
    };
    const distance = (planes, i) => {
      const u = (i % w) / w - 0.5, v = Math.floor(i / w) / h - 0.5;
      let s = 0;
      for (let c = 0; c < 3; c++) {
        const e = d[i * 4 + c] - planes[c][0] - planes[c][1] * u - planes[c][2] * v;
        s += (c === 0 ? 0.30 : c === 1 ? 0.59 : 0.11) * e * e;
      }
      return Math.sqrt(s);
    };
    let planes = fit(ring);
    const ranked = ring.map(i => [distance(planes, i), i]).sort((a, b) => a[0] - b[0]);
    planes = fit(ranked.slice(0, Math.ceil(ranked.length * 0.8)).map(r => r[1]));
    const field = new Float32Array(w * h);
    for (let i = 0; i < field.length; i++) field[i] = distance(planes, i);
    const spread = ring.map(i => field[i]).sort((a, b) => a - b);
    return { field, noise: spread[Math.floor(spread.length * 0.8)] };
  }

  // The straight line that most of points agree on: [nx, ny, c] with
  // nx·x + ny·y = c, or null.
  function dominantLine(points) {
    if (points.length < 20) return null;
    const pick = [], n = Math.min(36, points.length);
    for (let i = 0; i < n; i++) pick.push(points[Math.floor((i + 0.5) * points.length / n)]);
    let best = null, bestCount = 0;
    const inliers = l => points.filter(p => Math.abs(l[0] * p[0] + l[1] * p[1] - l[2]) <= DETECT.tolerance);
    for (let i = 0; i < n; i++) {
      for (let j = i + 4; j < n; j++) {
        const dx = pick[j][0] - pick[i][0], dy = pick[j][1] - pick[i][1], len = Math.hypot(dx, dy);
        if (len < 12) continue;
        const nx = -dy / len, ny = dx / len, c = nx * pick[i][0] + ny * pick[i][1];
        let count = 0;
        for (const p of points) if (Math.abs(nx * p[0] + ny * p[1] - c) <= DETECT.tolerance) count++;
        if (count > bestCount) { bestCount = count; best = [nx, ny, c]; }
      }
    }
    if (!best) return null;
    // Refit through the inliers (total least squares), twice.
    for (let pass = 0; pass < 2; pass++) {
      const on = inliers(best);
      let mx = 0, my = 0, xx = 0, xy = 0, yy = 0;
      for (const p of on) { mx += p[0]; my += p[1]; }
      mx /= on.length; my /= on.length;
      for (const p of on) { const x = p[0] - mx, y = p[1] - my; xx += x * x; xy += x * y; yy += y * y; }
      const angle = 0.5 * Math.atan2(2 * xy, xx - yy), nx = -Math.sin(angle), ny = Math.cos(angle);
      best = [nx, ny, nx * mx + ny * my];
    }
    return { line: best, on: inliers(best) };
  }

  const crossing = (a, b) => {
    const det = a[0] * b[1] - a[1] * b[0];
    return Math.abs(det) < 1e-6 ? null : [(a[2] * b[1] - a[1] * b[2]) / det, (a[0] * b[2] - a[2] * b[0]) / det];
  };

  // Fit one straight line to each side of a blob and intersect them. A side
  // only counts where the blob's edge really runs along the line, so a blob
  // with a step in it (a type line and a lower power/toughness box, say) is
  // reported with a weak side instead of a slanted crop.
  function blobQuad(labels, label, w, h) {
    const left = [], right = [], top = [], bottom = [];
    for (let y = 1; y < h - 1; y++) {
      let a = -1, b = -1;
      for (let x = 0; x < w; x++) if (labels[y * w + x] === label) { if (a < 0) a = x; b = x; }
      if (a > 0) left.push([a, y]);
      if (b >= 0 && b < w - 1) right.push([b, y]);
    }
    for (let x = 1; x < w - 1; x++) {
      let a = -1, b = -1;
      for (let y = 0; y < h; y++) if (labels[y * w + x] === label) { if (a < 0) a = y; b = y; }
      if (a > 0) top.push([x, a]);
      if (b >= 0 && b < h - 1) bottom.push([x, b]);
    }
    const sides = [top, right, bottom, left].map(dominantLine);
    if (sides.some(s => !s)) return null;
    const [t, r, b, l] = sides.map(s => s.line);
    const corners = [crossing(t, l), crossing(t, r), crossing(b, r), crossing(b, l)];
    if (corners.some(c => !c || c[0] < -0.05 * w || c[0] > 1.05 * w || c[1] < -0.05 * h || c[1] > 1.05 * h) || !isConvex(corners)) return null;
    const support = sides.map((s, i) => {
      const p = corners[i], q = corners[(i + 1) % 4], len = dist(p, q), ux = (q[0] - p[0]) / len, uy = (q[1] - p[1]) / len;
      const bins = Math.max(8, Math.round(len / 4)), hit = new Uint8Array(bins);
      for (const o of s.on) {
        const k = Math.floor(((o[0] - p[0]) * ux + (o[1] - p[1]) * uy) / len * bins);
        if (k >= 0 && k < bins) hit[k] = 1;
      }
      return hit.reduce((a, v) => a + v, 0) / bins;
    });
    return { corners, support };
  }

  // How much else stands out close around a quad, as a share of its area. Text
  // or a box just outside it means the quad is only part of a card.
  function strayShare(mask, corners, landscape, w, h) {
    const reach = landscape ? 1.8 : 1.14; // a sideways quad may be the art box of an upright card, so look further
    const cx = corners.reduce((a, c) => a + c[0], 0) / 4, cy = corners.reduce((a, c) => a + c[1], 0) / 4;
    const inside = (x, y, grow) => {
      for (let i = 0; i < 4; i++) {
        const a = corners[i], b = corners[(i + 1) % 4];
        const ax = cx + (a[0] - cx) * grow, ay = cy + (a[1] - cy) * grow, bx = cx + (b[0] - cx) * grow, by = cy + (b[1] - cy) * grow;
        if ((bx - ax) * (y - ay) - (by - ay) * (x - ax) < 0) return false;
      }
      return true;
    };
    let near = 0, nearArea = 0, far = 0, farArea = 0, within = 0;
    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w; x += 2) {
        const on = mask[y * w + x];
        if (inside(x, y, 1.03)) within++;
        else if (inside(x, y, reach)) { nearArea++; near += on; }
        else { farArea++; far += on; }
      }
    }
    // A patterned table is as busy far away as it is close by; that is not card content.
    if (!landscape && farArea && near / Math.max(1, nearArea) < 2 * far / farArea) return 0;
    return near / Math.max(1, within);
  }

  // Size, shape and side checks for a quad in small-copy pixels.
  // How far four corners are from any view of a real 63 × 88 mm card: 0 is a
  // perfect match. A tilted card's sides are neither parallel nor in proportion,
  // but only certain shapes can come from tilting one in front of a phone, so
  // this is a stricter test than side angles alone.
  const TILT = { off: 0.05, skew: 36, minRatio: 1.02, maxRatio: 2.1, lens: [0.62, 0.7, 0.78, 0.9, 1.1, 1.5, 2.2], near: 0.55 };
  function offCard(corners, landscape, w, h) {
    const q = corners.map(([x, y]) => [x - w / 2, y - h / 2]), long = Math.max(w, h);
    // Homography from the unit square, by the usual closed form.
    const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
    const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2, sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
    const det = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(det) < 1e-6) return 1;
    const g = (sx * dy2 - dx2 * sy) / det, k = (dx1 * sy - sx * dy1) / det;
    const W = landscape ? 88 : 63, H = landscape ? 63 : 88;
    const a = [(x1 - x0 + g * x1) / W, (y1 - y0 + g * y1) / W, g / W], b = [(x3 - x0 + k * x3) / H, (y3 - y0 + k * y3) / H, k / H];
    let best = 1;
    for (const lens of TILT.lens) {
      const f = lens * long, p = [a[0] / f, a[1] / f, a[2]], r = [b[0] / f, b[1] / f, b[2]];
      const np = Math.hypot(...p), nr = Math.hypot(...r), lean = Math.abs(p[0] * r[0] + p[1] * r[1] + p[2] * r[2]) / (np * nr);
      const cross = (p[0] * r[1] - p[1] * r[0]) / (np * nr); // how squarely the camera faces the card
      if (Math.abs(cross) < TILT.near) continue;
      best = Math.min(best, Math.max(lean, Math.abs(Math.log(np / nr))));
    }
    return best;
  }

  // Whether the card lies on its side: the way round that fits a real card
  // better, or the longer sides when both fit about as well.
  const liesDown = (corners, across, down, w, h) => {
    const lying = offCard(corners, true, w, h), standing = offCard(corners, false, w, h);
    return Math.abs(lying - standing) > TILT.off ? lying < standing : across > down;
  };

  function gradeQuad({ corners, support }, w, h) {
    const [tl, tr, br, bl] = corners;
    const across = (dist(tl, tr) + dist(bl, br)) / 2, down = (dist(tl, bl) + dist(tr, br)) / 2;
    const ratio = Math.max(across, down) / Math.min(across, down);
    const heading = (p, q) => Math.atan2(q[1] - p[1], q[0] - p[0]) * 180 / Math.PI;
    const skew = Math.max(Math.abs(heading(tl, tr) - heading(bl, br)), Math.abs(heading(tl, bl) - heading(tr, br)), Math.abs(heading(tl, bl) - heading(tl, tr) - 90));
    const mean = support.reduce((a, v) => a + v, 0) / 4;
    const area = across * down;
    const lying = liesDown(corners, across, down, w, h);
    const shaped = (ratio >= DETECT.minRatio && ratio <= DETECT.maxRatio && skew <= DETECT.skew)
      || (skew <= TILT.skew && offCard(corners, lying, w, h) <= TILT.off);
    const ok = area >= DETECT.minArea * w * h && shaped
      && Math.min(...support) >= DETECT.support && mean >= DETECT.meanSupport;
    return { ok, area, mean, landscape: lying };
  }

  // Black-bordered cards on any lighter surface, patterned or not: look for the
  // border's outer edge itself, a long straight step from lighter outside to
  // darker inside on all four sides. Steps are ratios, so lamp light and
  // shadows do not matter, and the sign rules out the frame's inner edge.
  const FRAME = {
    step: 0.3, reach: 5, angles: 27, lines: 14, minVotes: 0.16, // edge strength (log), search range, candidates per side
    support: 0.74, meanSupport: 0.86, tolerance: 2, size: 0.15, shape: 0.5, // how much of each side must be border; what settles close calls
    minRatio: 1.3, maxRatio: 1.5, skew: 9, depth: 0.03, dark: 0.22, luma: 120, chroma: 55, // the border itself: this deep, this much darker than outside, nearly black
    past: [0.015, 0.045], // a border that goes on this far past a corner (shares of the side) shows the corner is not one
    night: 3.6, hidden: 0.6, // darker than this (log) the table is lost in shadow; at most this share of a side may be
    weak: 0.4, strong: 0.93, close: 0.03, // one side washed out by glare may be this weak if the other three are this good and the shape is this close to a card
    hue: 0.08, lampHue: 0.13, even: 0.7, grain: 0.35, // a clearly grained table may differ more, since a lamp's shine pales it; just outside must look like the table at the photo's edge: its hue, and this share of its grain
  };

  // The table's hue and grain in a set of [x, y] points of the small copy.
  function surface(d, w, h, G, points) {
    const reds = [], blues = [], grain = [];
    for (const [px, py] of points) {
      const x = Math.min(w - 4, Math.max(3, Math.round(px))), y = Math.min(h - 4, Math.max(3, Math.round(py))), i = y * w + x, p = i * 4, sum = d[p] + d[p + 1] + d[p + 2] + 1;
      reds.push(d[p] / sum); blues.push(d[p + 2] / sum);
      grain.push(Math.max(Math.abs(G[i + 3] - G[i - 3]), Math.abs(G[i + 3 * w] - G[i - 3 * w])));
    }
    return { red: median(reds), blue: median(blues), grain: median(grain) };
  }

  function findFrameQuad(d, w, h) {
    const n = w * h, G = new Float32Array(n), inky = new Uint8Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const l = 0.2126 * d[p] + 0.7152 * d[p + 1] + 0.0722 * d[p + 2];
      G[i] = Math.log(l + 6);
      inky[i] = l < FRAME.luma && Math.max(d[p], d[p + 1], d[p + 2]) - Math.min(d[p], d[p + 1], d[p + 2]) < FRAME.chroma ? 1 : 0;
    }
    // step[s][i]: how much darker it gets going inward across side s at pixel i.
    const R = FRAME.reach, dirs = [[0, 1], [-1, 0], [0, -1], [1, 0]]; // inward for top, right, bottom, left
    const step = dirs.map(([dx, dy]) => {
      const o = new Float32Array(n), k = dy * w + dx;
      for (let y = R; y < h - R; y++) for (let x = R; x < w - R; x++) {
        const i = y * w + x;
        o[i] = (G[i - 2 * k] + G[i - 3 * k] + G[i - 4 * k] + G[i - 5 * k] - G[i + k] - G[i + 2 * k] - G[i + 3 * k] - G[i + 4 * k]) / 4;
      }
      return o;
    });
    // Candidate lines per side, from votes of the strongest step pixels.
    const candidates = dirs.map(([dx, dy], s) => {
      const flat = dy !== 0, len = flat ? w : h, span = flat ? h : w, k = dy * w + dx, o = step[s];
      const A = 2 * FRAME.angles + 1, B = Math.ceil((span + len * 0.5) / 2), off = len * 0.25, votes = new Float32Array(A * B);
      const tans = Array.from({ length: A }, (_, a) => Math.tan((a - FRAME.angles) * Math.PI / 180));
      for (let y = R; y < h - R; y += flat ? 1 : 2) for (let x = R; x < w - R; x += flat ? 2 : 1) {
        const i = y * w + x;
        if (o[i] < FRAME.step || o[i] < o[i - k] || o[i] < o[i + k] || o[i] < o[i - 2 * k] || o[i] < o[i + 2 * k]) continue;
        if (!inky[i + 2 * k] || !inky[i + 3 * k] || !inky[i + 4 * k]) continue; // a border has black behind its edge, grain rarely does
        const along = (flat ? x : y) - len / 2, across = flat ? y : x;
        for (let a = 0; a < A; a++) { const b = Math.floor((across - along * tans[a] + off) / 2); if (b >= 0 && b < B) votes[a * B + b]++; }
      }
      const lines = [];
      for (let c = 0; c < FRAME.lines; c++) {
        let best = 0, at = -1;
        for (let i = 0; i < votes.length; i++) if (votes[i] > best) { best = votes[i]; at = i; }
        if (best < FRAME.minVotes * len / 2) break;
        const a = Math.floor(at / B), b = at % B, t = tans[a], c0 = b * 2 + 1 - off; // across = c0 + along·t
        lines.push(flat ? { t, c0, line: [-t, 1, c0 - t * len / 2] } : { t, c0, line: [1, -t, c0 - t * len / 2] });
        for (let a2 = Math.max(0, a - 3); a2 <= Math.min(A - 1, a + 3); a2++) for (let b2 = Math.max(0, b - 3); b2 <= Math.min(B - 1, b + 3); b2++) votes[a2 * B + b2] = 0;
      }
      return lines;
    });
    const T = FRAME.tolerance;
    // Share of a side's straight part (corners are round) that really has the step.
    // and a band of black behind it, as deep as a printed border.
    const sideSupport = (s, p, q, width, from = 0.06, to = 0.94) => {
      const len = dist(p, q), [dx, dy] = dirs[s], deep = Math.max(4, Math.round(width * FRAME.depth));
      let hit = 0, all = 0, hidden = 0;
      for (let t = from; t <= to; t += Math.min(3 / len, (to - from) / 6)) {
        const x = Math.round(p[0] + (q[0] - p[0]) * t), y = Math.round(p[1] + (q[1] - p[1]) * t);
        all++;
        const before = hit;
        for (let k = -T; k <= T; k++) {
          const X = x + dx * k, Y = y + dy * k, X1 = X + dx * deep, Y1 = Y + dy * deep;
          if (X < R || X >= w - R || Y < R || Y >= h - R || X1 < 0 || X1 >= w || Y1 < 0 || Y1 >= h) continue;
          const i = Y * w + X;
          if (step[s][i] < FRAME.step) continue;
          const outside = (G[i - 3 * (dy * w + dx)] + G[i - 5 * (dy * w + dx)]) / 2;
          let black = 0;
          for (let j = 2; j <= deep; j++) { const m = i + j * (dy * w + dx); if (inky[m] && G[m] < outside - FRAME.dark) black++; }
          if (black >= 0.8 * (deep - 1)) { hit++; break; }
        }
        // In deep shadow the table is as black as the border: no edge can show
        // there, so it counts neither for nor against.
        if (hit === before) {
          const X = Math.min(w - 1, Math.max(0, x - 5 * dx)), Y = Math.min(h - 1, Math.max(0, y - 5 * dy)), X1 = Math.min(w - 1, Math.max(0, x + 4 * dx)), Y1 = Math.min(h - 1, Math.max(0, y + 4 * dy));
          if (G[Y * w + X] < FRAME.night && G[Y1 * w + X1] < FRAME.night) hidden++;
        }
      }
      return hidden > FRAME.hidden * all ? 0 : hit / Math.max(1, all - hidden);
    };
    // Four good sides, or three very good ones and a card's exact shape.
    const holds = (support, off, slack) => {
      const v = [...support].sort((a, b) => a - b), mean = (v[0] + v[1] + v[2] + v[3]) / 4;
      return (v[0] >= FRAME.support - slack && mean >= FRAME.meanSupport - slack)
        || (v[0] >= FRAME.weak && (v[1] + v[2] + v[3]) / 3 >= FRAME.strong - slack / 2 && v[1] >= FRAME.support && off <= FRAME.close + slack / 10);
    };
    // True when a side is a line across the card, not its edge: the border then
    // carries on past both of its ends.
    const cutsAcross = (c, width) => [0, 1, 2, 3].some(s => {
      const a = (s + 3) % 4, b = (s + 1) % 4, [out0, out1] = FRAME.past;
      return sideSupport(a, c[a], c[s], width, 1 + out0, 1 + out1) >= 0.7 && sideSupport(b, c[b], c[(b + 1) % 4], width, -out1, -out0) >= 0.7;
    });
    const passed = [];
    let hunch = null; // the most card-like shape seen, for the corner handles when nothing passes
    const heading = (p, q) => Math.atan2(q[1] - p[1], q[0] - p[0]) * 180 / Math.PI;
    for (const t of candidates[0]) for (const b of candidates[2]) {
      if (b.c0 - t.c0 < 0.25 * h) continue;
      for (const l of candidates[3]) for (const r of candidates[1]) {
        if (r.c0 - l.c0 < 0.25 * w) continue;
        const rough = (b.c0 - t.c0) / (r.c0 - l.c0), ratio0 = Math.max(rough, 1 / rough);
        if (ratio0 < TILT.minRatio * 0.9 || ratio0 > TILT.maxRatio * 1.1) continue;
        const c = [crossing(t.line, l.line), crossing(t.line, r.line), crossing(b.line, r.line), crossing(b.line, l.line)];
        if (c.some(p => !p || p[0] < -2 || p[0] > w + 2 || p[1] < -2 || p[1] > h + 2)) continue;
        const across = (dist(c[0], c[1]) + dist(c[3], c[2])) / 2, down = (dist(c[0], c[3]) + dist(c[1], c[2])) / 2, ratio = Math.max(across, down) / Math.min(across, down);
        if (ratio < TILT.minRatio || ratio > TILT.maxRatio || across * down < DETECT.minArea * n) continue;
        const skew = Math.max(Math.abs(heading(c[0], c[1]) - heading(c[3], c[2])), Math.abs(heading(c[0], c[3]) - heading(c[1], c[2])), Math.abs(heading(c[0], c[3]) - heading(c[0], c[1]) - 90));
        const flat = skew <= FRAME.skew && ratio >= FRAME.minRatio && ratio <= FRAME.maxRatio;
        const lying = liesDown(c, across, down, w, h), off = offCard(c, lying, w, h);
        if (skew > TILT.skew || off > (flat ? 1 : 2 * TILT.off)) continue;
        const support = [];
        for (let s = 0; s < 4; s++) { support[s] = sideSupport(s, c[s], c[(s + 1) % 4], Math.min(across, down)); if (support[s] < FRAME.weak && support.filter(v => v < FRAME.weak).length > 1) break; }
        if (support.length < 4) continue;
        const like = support.reduce((a, v) => a + v, 0) / 4 - 2 * off + FRAME.size * Math.log(across * down / n);
        if ((!hunch || like > hunch.mean) && !cutsAcross(c, Math.min(across, down))) hunch = { corners: c, mean: like, landscape: lying, ok: false };
        if ((!flat && off > TILT.off) || Math.min(...support) < FRAME.weak || !holds(support, off, 0.1) || cutsAcross(c, Math.min(across, down))) continue;
        const mean = support.reduce((a, v) => a + v, 0) / 4;
        passed.push({ corners: c, support, mean, area: across * down, off, landscape: lying });
      }
    }
    if (!passed.length) return hunch;
    // Best supported wins; size and a card's proportions only settle close calls.
    for (const p of passed) p.score = p.mean + FRAME.size * Math.log(p.area / n) - FRAME.shape * Math.min(0.2, p.off);
    const best = passed.reduce((a, p) => (p.score > a.score ? p : a));
    // Straighten each side through its own step pixels.
    for (let pass = 0; pass < 2; pass++) {
      const lines = best.corners.map((p, s) => {
        const q = best.corners[(s + 1) % 4], [dx, dy] = dirs[s], pts = [];
        const len = dist(p, q);
        for (let t = 0.06; t <= 0.94; t += 1.5 / len) {
          const x = Math.round(p[0] + (q[0] - p[0]) * t), y = Math.round(p[1] + (q[1] - p[1]) * t);
          let m = FRAME.step, hit = null;
          for (let k = -4; k <= 4; k++) { const X = x + dx * k, Y = y + dy * k; if (X < 0 || X >= w || Y < 0 || Y >= h) continue; const v = step[s][Y * w + X]; if (v > m) { m = v; hit = [X, Y]; } }
          if (hit) pts.push(hit);
        }
        const f = dominantLine(pts);
        return f && f.line;
      });
      if (lines.some(l => !l)) break;
      const c = [crossing(lines[0], lines[3]), crossing(lines[0], lines[1]), crossing(lines[2], lines[1]), crossing(lines[2], lines[3])];
      if (c.some(p => !p) || !isConvex(c)) break;
      const width = Math.min(dist(c[0], c[1]), dist(c[0], c[3])), mean = c.reduce((a, p, s) => a + sideSupport(s, p, c[(s + 1) % 4], width), 0) / 4;
      if (mean < best.mean - 0.02) break; // never trade a well-supported line for a worse one
      best.corners = c; best.mean = Math.max(best.mean, mean);
    }
    // The surface just outside must be the table, not a light card around dark art.
    const rim = [], beside = [];
    for (let t = 0.02; t < 1; t += 0.02) for (const e of [0.015, 0.03]) rim.push([t * w, e * h], [t * w, (1 - e) * h], [e * w, t * h], [(1 - e) * w, t * h]);
    const table = surface(d, w, h, G, rim);
    const alien = best.corners.filter((p, s) => {
      const q = best.corners[(s + 1) % 4], [dx, dy] = dirs[s];
      beside.length = 0;
      for (let t = 0.08; t <= 0.92; t += 0.02) for (const k of [9, 12]) {
        const x = p[0] + (q[0] - p[0]) * t - dx * k, y = p[1] + (q[1] - p[1]) * t - dy * k;
        if (x > 3 && x < w - 4 && y > 3 && y < h - 4) beside.push([x, y]);
      }
      if (beside.length < 12) return false; // the card runs up to the photo's edge here
      const near = surface(d, w, h, G, beside), hue = near.grain > FRAME.even * table.grain ? FRAME.lampHue : FRAME.hue;
      return Math.abs(near.red - table.red) > hue || Math.abs(near.blue - table.blue) > hue || near.grain < FRAME.grain * table.grain;
    }).length > 1; // one odd side may be a gap between boards or a shine
    const width = Math.min(dist(best.corners[0], best.corners[1]), dist(best.corners[0], best.corners[3]));
    best.support = best.corners.map((p, s) => sideSupport(s, p, best.corners[(s + 1) % 4], width));
    best.mean = best.support.reduce((a, v) => a + v, 0) / 4;
    const [c0, c1, c2, c3] = best.corners;
    best.landscape = liesDown(best.corners, (dist(c0, c1) + dist(c3, c2)) / 2, (dist(c0, c3) + dist(c1, c2)) / 2, w, h);
    best.off = offCard(best.corners, best.landscape, w, h);
    best.ok = !alien && !cutsAcross(best.corners, width) && holds(best.support, best.off, 0);
    return best;
  }

  // { corners: [tl, tr, br, bl] in source pixels, landscape, sure }, or null.
  // sure is false when a card-like shape was seen but its edges did not check
  // out: use it as a starting point for the corner handles, never as a crop.
  function findCardQuad(img) {
    const { w: iw, h: ih } = sourceSize(img);
    const w = Math.min(DETECT.width, iw), h = Math.max(2, Math.round(ih * (w / iw)));
    const id = drawScaled(img, 0, 0, iw, ih, w, h).getContext('2d').getImageData(0, 0, w, h);
    const d = smooth(id.data, w, h);
    const { field, noise } = fitBackground(d, w, h);
    let best = null, guess = null;
    for (const step of DETECT.steps) {
      if (step < noise * DETECT.noise) break;
      let mask = new Uint8Array(w * h);
      for (let i = 0; i < mask.length; i++) mask[i] = field[i] > step ? 1 : 0;
      mask = morph(morph(mask, w, h, false), w, h, true); // open
      mask = morph(morph(mask, w, h, true), w, h, false); // close
      const { labels, label, size } = largestComponent(mask, w, h);
      if (size < DETECT.minBlob * w * h) continue;
      const quad = blobQuad(labels, label, w, h);
      if (!quad) continue;
      const grade = gradeQuad(quad, w, h);
      if (grade.ok) grade.ok = strayShare(mask, quad.corners, grade.landscape, w, h) <= DETECT.stray;
      // Prefer the largest shape that checks out: looser steps add the frame.
      if (grade.ok) { if (!best || grade.area > best.area * 1.05) best = { ...quad, ...grade }; }
      else if (!guess || grade.mean > guess.mean) guess = { ...quad, ...grade };
    }
    // A patterned table hides a card from the color steps above. A black border
    // still shows there.
    if (!best) {
      const frame = findFrameQuad(d, w, h);
      if (frame && frame.ok) best = frame;
      else if (frame) guess = frame;
    }
    const found = best || guess;
    if (!found) return null;
    const sx = iw / w, sy = ih / h;
    return { corners: found.corners.map(([x, y]) => [(x + 0.5) * sx, (y + 0.5) * sy]), landscape: found.landscape, sure: !!best };
  }

  // 5×5 box blur of the RGB channels: a woven mat or table grain averages out.
  function smooth(src, w, h) {
    const out = new Float32Array(w * h * 4), tmp = new Float32Array(w * h * 4), r = 2;
    for (const [from, to, dx, dy] of [[src, tmp, 1, 0], [tmp, out, 0, 1]]) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          for (let c = 0; c < 3; c++) {
            let a = 0;
            for (let k = -r; k <= r; k++) a += from[(Math.min(h - 1, Math.max(0, y + k * dy)) * w + Math.min(w - 1, Math.max(0, x + k * dx))) * 4 + c];
            to[(y * w + x) * 4 + c] = a / (2 * r + 1);
          }
        }
      }
    }
    return out;
  }

  // Homography taking the w×h rectangle onto quad [tl, tr, br, bl] (8×8 Gaussian elimination).
  function rectToQuad(w, h, quad) {
    const rect = [[0, 0], [w, 0], [w, h], [0, h]];
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = rect[i], [u, v] = quad[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    for (let c = 0; c < 8; c++) {
      let p = c;
      for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
      for (let r = c + 1; r < 8; r++) {
        const f = A[r][c] / A[c][c];
        for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
        b[r] -= f * b[c];
      }
    }
    const m = new Array(8);
    for (let r = 7; r >= 0; r--) {
      let s = b[r];
      for (let k = r + 1; k < 8; k++) s -= A[r][k] * m[k];
      m[r] = s / A[r][r];
    }
    return m;
  }

  // Inverse-map every output pixel into the photo and sample bilinearly. The
  // photo is first reduced so the card is at most ~2× the output size.
  function warpQuad(img, quad, dw, dh) {
    const { w: iw, h: ih } = sourceSize(img);
    const longSide = Math.max(dist(quad[0], quad[3]), dist(quad[1], quad[2]), dist(quad[0], quad[1]), dist(quad[3], quad[2]));
    const s = Math.min(1, (2 * Math.max(dw, dh)) / longSide);
    const sw = Math.max(1, Math.round(iw * s)), sh = Math.max(1, Math.round(ih * s));
    let src;
    if (s < 1) src = drawScaled(img, 0, 0, iw, ih, sw, sh);
    else { src = makeCanvas(sw, sh); src.getContext('2d').drawImage(img, 0, 0); }
    const sd = src.getContext('2d').getImageData(0, 0, sw, sh).data;
    const m = rectToQuad(dw, dh, quad.map(([x, y]) => [x * (sw / iw), y * (sh / ih)]));
    const out = makeCanvas(dw, dh), g = out.getContext('2d');
    const id = g.createImageData(dw, dh), o = id.data;
    for (let y = 0, p = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++, p += 4) {
        const X = x + 0.5, Y = y + 0.5, z = m[6] * X + m[7] * Y + 1;
        const u = Math.min(sw - 1, Math.max(0, (m[0] * X + m[1] * Y + m[2]) / z - 0.5));
        const v = Math.min(sh - 1, Math.max(0, (m[3] * X + m[4] * Y + m[5]) / z - 0.5));
        const x0 = Math.floor(u), y0 = Math.floor(v), x1 = Math.min(x0 + 1, sw - 1), y1 = Math.min(y0 + 1, sh - 1);
        const fx = u - x0, fy = v - y0;
        const p00 = (y0 * sw + x0) * 4, p10 = (y0 * sw + x1) * 4, p01 = (y1 * sw + x0) * 4, p11 = (y1 * sw + x1) * 4;
        for (let c = 0; c < 3; c++) {
          const top = sd[p00 + c] + (sd[p10 + c] - sd[p00 + c]) * fx;
          const bottom = sd[p01 + c] + (sd[p11 + c] - sd[p01 + c]) * fx;
          o[p + c] = top + (bottom - top) * fy;
        }
        o[p + 3] = 255;
      }
    }
    g.putImageData(id, 0, 0);
    return out;
  }

  // Straightened, upright card canvas from four corners [tl, tr, br, bl] in
  // image pixels: 900×1200 for a portrait card, 1200×900 for a landscape one
  // (SWU leaders and bases). null when the corners cross, mirror the
  // card, or enclose next to nothing.
  function straightenCard(img, corners) {
    const { w: iw, h: ih } = sourceSize(img), [tl, tr, br, bl] = corners;
    const across = dist(tl, tr) + dist(bl, br), down = dist(tl, bl) + dist(tr, br);
    const turn = corners.reduce((a, p, i) => a + p[0] * corners[(i + 1) % 4][1] - corners[(i + 1) % 4][0] * p[1], 0);
    if (!isConvex(corners) || turn <= 0 || across * down < 0.02 * iw * ih) return null;
    return across > down ? warpQuad(img, corners, CARD_H, CARD_W) : warpQuad(img, corners, CARD_W, CARD_H);
  }

  // The straightened card, or null when no card was found with clean edges.
  // Pass found to reuse a findCardQuad result.
  function detectCard(img, found = findCardQuad(img)) {
    return found && found.sure ? straightenCard(img, found.corners) : null;
  }

  // 90° counterclockwise: the card's top-left ends up bottom-left.
  function rotateCounterclockwise(src) {
    const c = makeCanvas(src.height, src.width), g = c.getContext('2d');
    g.translate(0, c.height); g.rotate(-Math.PI / 2);
    g.drawImage(src, 0, 0);
    return c;
  }

  // Remove a solid dark frame. Each side scans inward (allowing ~1% of stray
  // edge lines first), caps at 7%, skips anything under 1.5% (borderless
  // cards), and gives 1.5% back so art that bleeds into the frame is kept.
  function trimBorder(canvas) {
    const w = canvas.width, h = canvas.height;
    const d = canvas.getContext('2d').getImageData(0, 0, w, h).data;
    const rowDark = new Uint32Array(h), colDark = new Uint32Array(w);
    for (let y = 0, p = 0; y < h; y++) {
      for (let x = 0; x < w; x++, p += 4) {
        if (0.2126 * d[p] + 0.7152 * d[p + 1] + 0.0722 * d[p + 2] < TRIM.dark) { rowDark[y]++; colDark[x]++; }
      }
    }
    const side = (n, across, darkAt) => {
      const slack = Math.round(n * TRIM.slack), max = Math.round(n * TRIM.max);
      const border = k => darkAt(k) >= TRIM.share * across;
      let k = 0;
      while (k <= slack && !border(k)) k++;
      if (k > slack) return 0;
      while (k < max && border(k)) k++;
      if (k < n * TRIM.min) return 0;
      return Math.max(0, k - Math.round(n * TRIM.margin));
    };
    const top = side(h, w, k => rowDark[k]), bottom = side(h, w, k => rowDark[h - 1 - k]);
    const left = side(w, h, k => colDark[k]), right = side(w, h, k => colDark[w - 1 - k]);
    if (!top && !bottom && !left && !right) return canvas;
    const out = makeCanvas(w - left - right, h - top - bottom);
    out.getContext('2d').drawImage(canvas, left, top, out.width, out.height, 0, 0, out.width, out.height);
    return out;
  }

  // Cover-fit to 3:4 by cropping the long axis, at most 4%. Any mismatch left
  // after that is letterboxed in white rather than stretched.
  function fitToCard(canvas) {
    const w = canvas.width, h = canvas.height, target = 3 / 4;
    let cw = w, ch = h;
    if (w / h > target) cw = Math.max(Math.round(h * target), Math.round(w * (1 - FIT_MAX_CROP)));
    else ch = Math.max(Math.round(w / target), Math.round(h * (1 - FIT_MAX_CROP)));
    const ow = Math.max(cw, Math.round(ch * target)), oh = Math.max(ch, Math.round(cw / target));
    const out = makeCanvas(ow, oh), g = out.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, ow, oh);
    g.drawImage(canvas, Math.floor((w - cw) / 2), Math.floor((h - ch) / 2), cw, ch, Math.floor((ow - cw) / 2), Math.floor((oh - ch) / 2), cw, ch);
    return out;
  }

  function ditherRegion(img, r, straight = false) {
    const c = drawScaled(img, r.x, r.y, r.w, r.h, W, H);
    const g = c.getContext('2d'), id = g.getImageData(0, 0, W, H);
    if (straight) cleanPaper(id);
    g.putImageData(convertForPanel(id), 0, 0);
    return c;
  }

  // Photo → 300×400 palette image. crop 'auto': detect → trim → fit → dither,
  // falling back to the center crop when no card is found. crop 'full': the
  // center crop (port of ImageProcessor.preparePhoto). Pass `card` to reuse a
  // detectCard result, and trim: false to keep the card's edge as marked.
  const PAPER = {
    wide: 0.55, tall: 9, most: 0.45, bar: 0.09, fill: 0.72, straight: 0.7, frame: 0.12, // a text box: at least this share of the width, this many rows, at most this share of the height (and a title bar), this much of its rectangle
    light: 0.42, chroma: 48, step: 7, // paper: this light next to the card's own white, this gray, this even
    ink: 0.66, inkMin: 0.008, inkMax: 0.4, // print this dark next to the paper shows it is a text box: some, not too much
    cut: 0.42, faint: 0.22, // print starts this far down toward the darkest stroke nearby; anything fainter is not print
    run: 36, frameRun: 110, gap: 14, notch: 18, line: 0.78, // a frame line: this many pixels long (for bars, for any box), this dark next to the paper; gaps this tall are print, and the frame may be this far off where a notch cuts the box
    mark: 60, // stronger color than this is a symbol and keeps its color
  };

  // Text boxes on the panel-size card become clean paper with solid print, so
  // shading and noise in them leave no stray dots and thin strokes stay whole.
  // A box is a wide, even, pale rectangle with print in it. Art, and a card
  // where no such rectangle is found, is left exactly as it was.
  function cleanPaper(id) {
    const { width: w, height: h, data: d } = id, n = w * h;
    const y0 = new Float64Array(n), lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
    for (let i = 0, p = 0; i < n; i++, p += 4) y0[i] = lum(d[p], d[p + 1], d[p + 2]);
    const sorted = Float64Array.from(y0).sort(), white = Math.max(120, sorted[Math.floor(n * 0.99)]), black = sorted[Math.floor(n * 0.01)];
    // The paper under the print: a closing fills in strokes, dark on light.
    // slide: each pixel becomes the darkest (or with up, the lightest) one within
    // r pixels, across and then down. Plain compares over whole rows, for speed.
    const slide = (src, r, up) => {
      const across = new Float64Array(n), out = new Float64Array(n);
      for (let y = 0; y < h; y++) for (let x = 0, row = y * w; x < w; x++) {
        let v = src[row + x];
        const end = row + Math.min(w - 1, x + r);
        if (up) { for (let j = row + Math.max(0, x - r); j <= end; j++) if (src[j] > v) v = src[j]; }
        else for (let j = row + Math.max(0, x - r); j <= end; j++) if (src[j] < v) v = src[j];
        across[row + x] = v;
      }
      for (let y = 0; y < h; y++) {
        const row = y * w, last = Math.min(h - 1, y + r);
        for (let x = 0; x < w; x++) out[row + x] = across[row + x];
        for (let k = Math.max(0, y - r); k <= last; k++) {
          const from = k * w;
          if (up) { for (let x = 0; x < w; x++) if (across[from + x] > out[row + x]) out[row + x] = across[from + x]; }
          else for (let x = 0; x < w; x++) if (across[from + x] < out[row + x]) out[row + x] = across[from + x];
        }
      }
      return out;
    };
    const paper = boxBlur2(slide(slide(slide(y0, 1, false), 5, true), 4, false), w, h, 1);
    const wide = boxBlur2(paper, w, h, 3), pale = new Uint8Array(n), chroma = i => Math.max(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]) - Math.min(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
    for (let i = 0; i < n; i++) pale[i] = paper[i] > PAPER.light * white && Math.abs(paper[i] - wide[i]) < PAPER.step ? 1 : 0;
    // Print next to its paper (1 is paper), sharpened, and the darkest stroke within 6 pixels.
    const ratio = y0.map((v, i) => Math.min(1.05, v / Math.max(1, paper[i]))), soft = boxBlur2(ratio, w, h, 1);
    const share = ratio.map((v, i) => v + 0.8 * (v - soft[i])), deep = slide(ratio, 6, false);
    const cleaned = new Uint8Array(n), stack = new Int32Array(n), boxes = [];
    const clean = (pale, tallest) => {
      const seen = new Uint8Array(n);
      for (let s = 0; s < n; s++) {
        if (!pale[s] || seen[s]) continue;
        let top = 0, x0 = w, x1 = 0, t = h, b = 0, count = 0;
        stack[top++] = s; seen[s] = 1;
        const members = [];
        while (top) {
          const i = stack[--top], x = i % w, y = (i - x) / w;
          members.push(i); count++;
          x0 = Math.min(x0, x); x1 = Math.max(x1, x); t = Math.min(t, y); b = Math.max(b, y);
          for (const [q, ok] of [[i - 1, x > 0], [i + 1, x < w - 1], [i - w, y > 0], [i + w, y < h - 1]]) if (ok && pale[q] && !seen[q]) { seen[q] = 1; stack[top++] = q; }
        }
        const bw = x1 - x0 + 1, bh = b - t + 1;
        if (bw < PAPER.wide * w || bh < PAPER.tall || bh > tallest * h || cleaned[s] || count < PAPER.fill * bw * bh) continue;
        const tint = members.map(chroma).sort((a, c) => a - c)[count >> 1];
        const ink = members.filter(i => y0[i] < PAPER.ink * paper[i]).length / count;
        if (tint > PAPER.chroma || ink < PAPER.inkMin || ink > PAPER.inkMax) continue;
        // Gaps inside the box, then its rounded rim and what a notch cut off.
        const mine = new Uint8Array(n), west = new Int32Array(h).fill(w), east = new Int32Array(h).fill(-1), north = new Int32Array(w).fill(h), south = new Int32Array(w).fill(-1);
        const span = () => { for (const i of members) {
          const x = i % w, y = (i - x) / w;
          mine[i] = 1; west[y] = Math.min(west[y], x); east[y] = Math.max(east[y], x); north[x] = Math.min(north[x], y); south[x] = Math.max(south[x], y);
        } };
        const fillGaps = () => { for (let y = 0; y < h; y++) for (let x = west[y]; x <= east[y]; x++) if (!mine[y * w + x] && y >= north[x] && y <= south[x]) { mine[y * w + x] = 1; members.push(y * w + x); } };
        span();
        // Printed boxes have straight tops and bottoms with a frame or other print just past them; a pale sky does not.
        const level = edge => { const v = Array.from(edge.subarray(x0, x1 + 1)).sort((a, c) => a - c), m = v[v.length >> 1]; return v.filter(e => Math.abs(e - m) <= 3).length / v.length; };
        if (level(north) < PAPER.straight || level(south) < PAPER.straight) continue;
        const framed = (edge, dir) => { let hit = 0; for (let x = x0; x <= x1; x++) for (let k = 1; k <= PAPER.notch; k++) { const y = edge[x] + dir * k; if (y < 0 || y >= h || Math.abs(y0[y * w + x] - paper[edge[x] * w + x]) > PAPER.frame * white) { hit++; break; } } return hit / bw; };
        if (framed(north, -1) < PAPER.straight || framed(south, 1) < PAPER.straight) continue;
        boxes.push({ x: x0, y: t, w: bw, h: bh });
        fillGaps();
        for (let grow = 0, from = members; grow < PAPER.notch; grow++) {
          const next = [];
          for (const i of from) for (const q of [i - 1, i + 1, i - w, i + w]) {
            const x = q % w;
            if (q < 0 || q >= n || mine[q] || x < x0 - 3 || x > x1 + 3 || Math.abs(x - i % w) > 1 || Math.abs(paper[q] - paper[i]) >= 6) continue;
            // A few pixels freely, further only over blank paper: a frame stops it.
            if (grow >= 3 && (y0[q] < 0.86 * paper[q] || paper[q] < PAPER.light * white)) continue;
            mine[q] = 1; next.push(q);
          }
          members.push(...next); from = next;
        }
        span(); fillGaps();
        for (const i of members) {
          if (share[i] < 0.92 && chroma(i) > Math.max(PAPER.mark, tint + 30)) continue;
          const depth = 1 - deep[i], v = depth > PAPER.faint && share[i] < 1 - PAPER.cut * depth ? Math.min(black, 20) : white;
          d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v;
        }
        for (const i of members) cleaned[i] = 1;
      }
    };
    clean(pale, PAPER.most);
    // A long thin dark line is the frame of a box, not print, and ends the
    // paper; so do rows where the paper is not wide. This finds boxes and title
    // bars that touch light art. Short lines only count for bars: a row of
    // small print can look like one.
    const divide = (from, longest, gap) => {
      const pale = from.slice(), frame = new Uint8Array(n);
      for (let y = 1; y < h - 1; y++) for (let x = 0, run = 0; x <= w; x++) {
        const line = x < w && [-w, 0, w].some(o => y0[y * w + x + o] < PAPER.line * paper[y * w + x]);
        if (line) run++;
        else { if (run >= longest) for (let k = x - run; k < x; k++) { pale[y * w + k] = 0; frame[y * w + k] = 1; } run = 0; }
      }
      for (let y = 0; y < h; y++) for (let x = 0, run = 0; x <= w; x++) {
        if (x < w && pale[y * w + x]) run++;
        else { if (run < PAPER.wide * w) for (let k = x - run; k < x; k++) pale[y * w + k] = 0; run = 0; }
      }
      // Rows of print inside a box may have dropped out: close gaps without a frame line.
      for (let x = 0; x < w; x++) for (let y = 0, last = -1, blocked = false; y < h; y++) {
        const i = y * w + x;
        if (frame[i]) blocked = true;
        if (!pale[i]) continue;
        if (last >= 0 && !blocked && y - last <= gap) for (let k = last + 1; k < y; k++) pale[k * w + x] = 1;
        last = y; blocked = false;
      }
      return pale;
    };
    clean(divide(pale, PAPER.frameRun, PAPER.gap), PAPER.most);
    clean(divide(pale, PAPER.run, 1), PAPER.bar);
    return boxes;
  }

  function preparePhoto(img, { crop = 'auto', card, trim = true } = {}) {
    if (crop === 'auto') {
      const straight = card === undefined ? detectCard(img) : card;
      if (straight) {
        // A landscape card is trimmed upright, then turned counterclockwise into
        // portrait; the Rotate 90° export turns it back for a landscape badge.
        let trimmed = trim ? trimBorder(straight) : straight;
        if (trimmed.width > trimmed.height) trimmed = rotateCounterclockwise(trimmed);
        const fit = fitToCard(trimmed);
        return ditherRegion(fit, { x: 0, y: 0, w: fit.width, h: fit.height }, true);
      }
    }
    return ditherRegion(img, cropRect(img));
  }

  // ---------------------------------------------------------------------------
  // Calibration (used by calibrate.html only): a test pattern for the panel and
  // the measurement of its real red and yellow from a photo of that pattern.
  // ---------------------------------------------------------------------------
  // Two layouts of 50-pixel cells, one per way the display can be set. first is
  // the PALETTE index of each solid row's first cell; the rows below are the detail check.
  const PATTERN = {
    cell: 50,
    sideways: { cols: 8, first: [0, 2, 0, 2, 0], detail: 1 }, // 400×300
    upright: { cols: 6, first: [0, 2, 1, 3, 2, 0], detail: 2 }, // 300×400
  };

  function buildTestPattern(upright = false) {
    const { cell } = PATTERN, { cols, first, detail } = upright ? PATTERN.upright : PATTERN.sideways;
    const w = cols * cell, h = (first.length + detail) * cell;
    const c = makeCanvas(w, h), g = c.getContext('2d'), id = g.createImageData(w, h), d = id.data;
    for (let y = 0, p = 0; y < h; y++) {
      for (let x = 0; x < w; x++, p += 4) {
        const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
        let ink;
        if (cy < first.length) ink = (first[cy] + cx) % 4;
        else { // detail check, must look even and unbroken
          const kind = upright && cy === first.length ? 3 : Math.floor(cx / 2);
          if (kind === 0) ink = (x + y) % 2; // 1 px checkerboard
          else if (kind === 1) ink = x % 2; // 1 px vertical lines
          else if (kind === 2) ink = y % 2; // 1 px horizontal lines
          else ink = (Math.floor(x / 2) + Math.floor(y / 2)) % 2; // 2 px checkerboard
        }
        // Corner mark: a white square in the black top-left cell.
        if (x >= 6 && x < 16 && y >= 6 && y < 16) ink = 1;
        // A red frame, 4 pixels wide because the display's rim hides the outer 2 or
        // 3. A side missing altogether means the image was cropped.
        if (x < 4 || y < 4 || x >= w - 4 || y >= h - 4) ink = 2;
        const q = PALETTE[ink];
        d[p] = q[0]; d[p + 1] = q[1]; d[p + 2] = q[2]; d[p + 3] = 255;
      }
    }
    g.putImageData(id, 0, 0);
    return c;
  }

  // corners: [marked corner, then clockwise] in photo pixels. Returns
  // { red, yellow, contrast } on the INKS scale, or throws with a plain message.
  // The marked corner's first side tells the two layouts apart.
  function measureInks(photo, corners) {
    const upright = dist(corners[0], corners[1]) + dist(corners[2], corners[3]) < dist(corners[1], corners[2]) + dist(corners[3], corners[0]);
    const { cell } = PATTERN, { cols, first, detail } = upright ? PATTERN.upright : PATTERN.sideways;
    const w = cols * cell, h = (first.length + detail) * cell;
    const flat = warpQuad(photo, corners, w, h);
    const d = flat.getContext('2d').getImageData(0, 0, w, h).data;
    const linear = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    const sums = [0, 1, 2, 3].map(() => [0, 0, 0]), counts = [0, 0, 0, 0];
    for (let cy = 0; cy < first.length; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        const ink = (first[cy] + cx) % 4;
        for (let ch = 0; ch < 3; ch++) {
          const values = [];
          for (let y = cy * cell + 18; y < (cy + 1) * cell - 10; y++) {
            for (let x = cx * cell + 18; x < (cx + 1) * cell - 10; x++) values.push(d[(y * w + x) * 4 + ch]);
          }
          sums[ink][ch] += linear(median(values));
        }
        counts[ink]++;
      }
    }
    const [black, white, red, yellow] = sums.map((s, i) => s.map(v => v / counts[i]));
    if (white.some((v, ch) => v - black[ch] < 0.05)) throw new Error('Black and white look too alike. Retake the photo in brighter, even light and tap the corners again.');
    const scale = ink => ink.map((v, ch) => Math.round(Math.min(1.2, Math.max(-0.1, (v - black[ch]) / (white[ch] - black[ch]))) * 1000) / 1000);
    const inks = { red: scale(red), yellow: scale(yellow), contrast: Math.round(white[1] / Math.max(0.001, black[1]) * 10) / 10 };
    if (inks.red[0] - inks.red[1] < 0.1 || inks.yellow[1] - inks.yellow[2] < 0.1) throw new Error('Red or yellow did not read as a color. Start from the corner with the white mark and go clockwise.');
    return inks;
  }

  // Grayscale, contrast-stretched crop at OCR-friendly resolution.
  function prepareForOcr(img) {
    const r = cropRect(img);
    const maxH = 1600;
    const scale = Math.min(1, maxH / r.h);
    const dw = Math.max(1, Math.round(r.w * scale)), dh = Math.max(1, Math.round(r.h * scale));
    return grayStretch(drawScaled(img, r.x, r.y, r.w, r.h, dw, dh));
  }

  // P/T corner of a straightened portrait card: bottom 12%, right 35%, scaled
  // 2× with smoothing, for a single-line OCR pass. Taken from the border-trimmed
  // card, since a black frame in the crop reads as stray marks.
  function prepareCorner(straight) {
    const card = trimBorder(straight);
    const x = Math.round(card.width * 0.65), y = Math.round(card.height * 0.88);
    const w = card.width - x, h = card.height - y;
    const c = makeCanvas(w * 2, h * 2), g = c.getContext('2d');
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(card, x, y, w, h, 0, 0, w * 2, h * 2);
    return grayStretch(c);
  }

  // Grayscale and stretch contrast to the full 0–255 range, in place.
  function grayStretch(c) {
    const dw = c.width, dh = c.height;
    const g = c.getContext('2d');
    const id = g.getImageData(0, 0, dw, dh);
    const d = id.data;
    let min = 255, max = 0;
    const gray = new Uint8ClampedArray(dw * dh);
    for (let p = 0, i = 0; p < d.length; p += 4, i++) {
      const v = Math.round(0.2126 * d[p] + 0.7152 * d[p + 1] + 0.0722 * d[p + 2]);
      gray[i] = v;
      if (v < min) min = v; if (v > max) max = v;
    }
    const range = Math.max(1, max - min);
    for (let p = 0, i = 0; p < d.length; p += 4, i++) {
      const v = Math.round(((gray[i] - min) / range) * 255);
      d[p] = v; d[p + 1] = v; d[p + 2] = v; d[p + 3] = 255;
    }
    g.putImageData(id, 0, 0);
    return c;
  }

  // ---------------------------------------------------------------------------
  // Text-only Copy Card (port of buildTextOnlyCard, wrapping by measured width)
  // ---------------------------------------------------------------------------
  const FONT_STACK = '"IBM Plex Sans", "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  function ellipsizeToWidth(g, text, maxWidth) {
    const clean = text.trim();
    if (g.measureText(clean).width <= maxWidth) return clean;
    let s = clean;
    while (s.length > 1 && g.measureText(s + '…').width > maxWidth) s = s.slice(0, -1);
    return s.trimEnd() + '…';
  }

  function wrapToWidth(g, text, maxWidth) {
    const out = [];
    for (const paragraph of text.replace(/\r/g, '').split('\n')) {
      const words = paragraph.trim().split(/\s+/);
      let line = '';
      for (const word of words) {
        if (!word) continue;
        const candidate = line ? line + ' ' + word : word;
        if (g.measureText(candidate).width <= maxWidth) line = candidate;
        else {
          if (line) out.push(line);
          if (g.measureText(word).width <= maxWidth) line = word;
          else {
            let chunk = '';
            for (const ch of word) {
              if (g.measureText(chunk + ch).width <= maxWidth) chunk += ch;
              else { out.push(chunk); chunk = ch; }
            }
            line = chunk;
          }
        }
      }
      if (line) out.push(line);
      if (!paragraph.trim()) out.push('');
    }
    return out;
  }

  function buildTextCard({ title, typeLine, rulesText, sourceCardName, pt }) {
    const hasPt = !!(pt && pt.trim());
    const c = makeCanvas(W, H);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
    g.fillStyle = '#ff0'; g.fillRect(0, 0, W, 47);
    g.fillStyle = '#f00'; g.fillRect(0, 47, W, 5);
    g.fillStyle = '#000';
    g.fillRect(1, 1, 298, 3); g.fillRect(1, 396, 298, 3); g.fillRect(1, 1, 3, 398); g.fillRect(296, 1, 3, 398);
    g.textBaseline = 'top';
    g.font = `700 24px ${FONT_STACK}`;
    g.fillStyle = '#000';
    g.fillText(ellipsizeToWidth(g, title || 'Copied card', 280), 10, 10);
    let y = 62;
    g.font = `500 14px ${FONT_STACK}`;
    if (sourceCardName && sourceCardName.trim()) {
      g.fillStyle = '#f00';
      g.fillText(ellipsizeToWidth(g, 'Copied by: ' + sourceCardName.trim(), 280), 10, y);
      y += 23;
    }
    g.fillStyle = '#000';
    for (const line of wrapToWidth(g, typeLine || '', 280)) { g.fillText(line, 10, y); y += 18; }
    y += 7;
    g.fillRect(10, y, 280, 2);
    y += 10;
    for (const line of wrapToWidth(g, rulesText || '', 280)) {
      if (y > (hasPt ? 356 : 376)) break; // leave the bottom-right corner to P/T
      g.fillText(line, 10, y); y += 18;
    }
    if (hasPt) {
      g.font = `700 14px ${FONT_STACK}`;
      g.textAlign = 'right'; g.textBaseline = 'alphabetic';
      g.fillText(ellipsizeToWidth(g, pt.trim(), 140), 290, 386);
      g.textAlign = 'left';
    }
    g.putImageData(snapToPalette(g.getImageData(0, 0, W, H)), 0, 0);
    return c;
  }

  function rotateCanvas(src) { // 300×400 → 400×300, clockwise
    const c = makeCanvas(src.height, src.width);
    const g = c.getContext('2d');
    g.translate(c.width, 0); g.rotate(Math.PI / 2);
    g.drawImage(src, 0, 0);
    return c;
  }

  function canvasToPngBytes(c) {
    return new Promise((resolve, reject) => {
      c.toBlob(b => b ? b.arrayBuffer().then(resolve, reject) : reject(new Error('PNG encode failed')), 'image/png');
    });
  }

  async function bytesToCanvas(bytes) {
    const blob = new Blob([bytes], { type: 'image/png' });
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = makeCanvas(img.naturalWidth, img.naturalHeight);
      c.getContext('2d').drawImage(img, 0, 0);
      return c;
    } finally { URL.revokeObjectURL(url); }
  }

  window.CDPipeline = { W, H, PALETTE, INKS, convertForPanel, buildTestPattern, measureInks, snapToPalette, makeCanvas, drawScaled, inspectImage, detectCard, straightenCard, findCardQuad, trimBorder, fitToCard, cleanPaper, preparePhoto, prepareForOcr, prepareCorner, buildTextCard, rotateCanvas, canvasToPngBytes, bytesToCanvas };
})();
