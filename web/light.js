/* Card Display — light: evens out lamp falloff and shadows, combines two photos
   of one card so each fills in the other's glare, and says where glare or a
   shadow is still a problem. Works on the straightened card, before conversion.
   Loads right after pipeline.js. */
(() => {
  'use strict';
  const { makeCanvas, drawScaled } = window.CDPipeline;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const pixels = c => c.getContext('2d').getImageData(0, 0, c.width, c.height);

  const LIGHT = {
    width: 160, near: 1.05, minSide: 40, // small copy of the photo; skip a sliver next to the card (its own shadow)
    minLuma: 24, maxLuma: 250, noise: 0.16, // a surface too dark, blown out or patterned to read light from
    ignore: 1.15, maxGain: 2.6, // leave near-even light alone; never brighten by more than this
    tint: 0.2, tintLuma: 150, // a surface this close to white also shows the light's color
    bins: 16, reach: 1.45, grain: 0.045, // finer steps along the card's sides, read from close by, to follow a shadow's edge
    hue: 0.03, deepest: 0.9, // leave out other things around the card: another hue, or darker than any shadow
    blown: 250, over: 1.12, share: 0.012, white: 0.1, // glare: blown out, or brighter than white paper beside it, over this much of the card;
    // white: how far from gray that paper may be
    sharp: 0.2, // fine detail as a share of coarser detail; a sharp photo reaches 0.3 or more
  };

  // Least squares through a small dense system (Gaussian elimination).
  function solve(A, b) {
    const n = b.length;
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      if (Math.abs(A[p][c]) < 1e-9) return null;
      [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
      for (let r = c + 1; r < n; r++) {
        const f = A[r][c] / A[c][c];
        for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
        b[r] -= f * b[c];
      }
    }
    const x = new Array(n);
    for (let r = n - 1; r >= 0; r--) { let s = b[r]; for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k]; x[r] = s / A[r][r]; }
    return x;
  }

  // Robust fit of value = sum of weights × terms. rows: [[terms], value].
  // Points far from the fit lose their say, so a cable, a second card or a
  // patch of glare does not bend it.
  function robustFit(rows, scale, passes = 12) {
    const n = rows[0][0].length;
    let x = null;
    for (let pass = 0; pass < passes; pass++) {
      const A = Array.from({ length: n }, () => new Array(n).fill(0)), b = new Array(n).fill(0);
      for (const [t, v] of rows) {
        let w = 1;
        if (x) { let e = -v; for (let i = 0; i < n; i++) e += x[i] * t[i]; w = 1 / (1 + (e / scale) ** 2) ** 2; }
        for (let i = 0; i < n; i++) { b[i] += w * t[i] * v; for (let j = 0; j < n; j++) A[i][j] += w * t[i] * t[j]; }
      }
      for (let i = 0; i < n; i++) A[i][i] += 1e-6 * rows.length;
      x = solve(A, b);
      if (!x) return null;
    }
    return x;
  }
  const at = (x, t) => x.reduce((s, c, i) => s + c * t[i], 0);

  // Where a card position (u, v from 0 to 1) sits in the photo, near enough for light.
  const spot = ([tl, tr, br, bl], u, v) => [0, 1].map(k => (tl[k] * (1 - u) + tr[k] * u) * (1 - v) + (bl[k] * (1 - u) + br[k] * u) * v);

  // How the light falls, read from the surface AROUND the card, so dark or
  // bright art can never be mistaken for light. Returns { gain(u, v), ratio,
  // tint, dark, white(u, v) } or null when the surface cannot tell (too little of it, too
  // dark, or patterned).
  function readLight(photo, corners) {
    const iw = photo.naturalWidth || photo.width, ih = photo.naturalHeight || photo.height;
    const w = Math.min(LIGHT.width, iw), h = Math.max(2, Math.round(ih * w / iw));
    const d = pixels(drawScaled(photo, 0, 0, iw, ih, w, h)).data;
    const q = corners.map(([x, y]) => [x / iw, y / ih]);
    const cx = q.reduce((s, c) => s + c[0], 0) / 4, cy = q.reduce((s, c) => s + c[1], 0) / 4;
    // Which side of the card a point lies beyond (0 top … 3 left), or -1 when on it.
    const beyond = (x, y) => {
      let side = -1, most = 0;
      for (let i = 0; i < 4; i++) {
        const [ax, ay] = q[i].map((v, k) => (k ? cy : cx) + (v - (k ? cy : cx)) * LIGHT.near);
        const [bx, by] = q[(i + 1) % 4].map((v, k) => (k ? cy : cx) + (v - (k ? cy : cx)) * LIGHT.near);
        const out = ((by - ay) * (x - ax) - (bx - ax) * (y - ay)) / Math.hypot(bx - ax, by - ay);
        if (out > most) { most = out; side = i; }
      }
      return side;
    };
    const terms = (x, y) => { const a = x - cx, b = y - cy; return [1, a, b, a * a, a * b, b * b]; };
    const seen = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const px = (x + 0.5) / w, py = (y + 0.5) / h, side = beyond(px, py), p = (y * w + x) * 4;
        const v = luma(d[p], d[p + 1], d[p + 2]), sum = d[p] + d[p + 1] + d[p + 2];
        if (side >= 0 && v >= LIGHT.minLuma && v <= LIGHT.maxLuma) seen.push({ px, py, side, p, v: Math.log(v), r: d[p] / sum, b: d[p + 2] / sum });
      }
    }
    if (!seen.length) return null;
    // Light and shadow keep a surface's hue. A lamp mirrored in the table, the
    // table's edge or something lying next to the card does not: leave those out.
    const middle = key => { const v = seen.map(o => o[key]).sort((a, b) => a - b); return v[v.length >> 1]; };
    const mr = middle('r'), mb = middle('b');
    const rows = [], color = [], where = [], sides = [0, 0, 0, 0];
    for (const { px, py, side, p, v, r, b } of seen) {
      if (Math.abs(r - mr) > LIGHT.hue || Math.abs(b - mb) > LIGHT.hue) continue;
      rows.push([terms(px, py), v]); color.push(p); sides[side]++;
      // Which side, how far along it (0 to 1 as u or v on the card), how far out.
      const s = q[side], e = q[(side + 1) % 4], mx = (s[0] + e[0]) / 2 - cx, my = (s[1] + e[1]) / 2 - cy;
      let t = ((px - s[0]) * (e[0] - s[0]) + (py - s[1]) * (e[1] - s[1])) / ((e[0] - s[0]) ** 2 + (e[1] - s[1]) ** 2);
      if (side > 1) t = 1 - t;
      where.push([side, clamp(Math.floor(t * LIGHT.bins), 0, LIGHT.bins - 1), ((px - cx) * mx + (py - cy) * my) / (mx * mx + my * my)]);
    }
    if (sides.some(n => n < LIGHT.minSide)) return null;
    const fit = robustFit(rows, 0.12);
    if (!fit) return null;
    const errors = rows.map(([t, v]) => Math.abs(v - at(fit, t)));
    const sorted = [...errors].sort((a, b) => a - b);
    if (sorted[Math.floor(sorted.length * 0.7)] > LIGHT.noise) return null;
    // What the smooth fit misses (the edge of a shadow), measured in steps along
    // each side of the card and blended across it.
    const B = LIGHT.bins, steps = [0, 1, 2, 3].map(() => Array.from({ length: B }, () => []));
    rows.forEach(([t], n) => {
      const [side, k, far] = where[n];
      const e = rows[n][1] - at(fit, t);
      if (far <= LIGHT.reach && e > -LIGHT.deepest) steps[side][k].push(e); // darker than any shadow is an object
    });
    const mids = steps.map(side => side.map(v => (v.length < 3 ? 0 : v.sort((a, b) => a - b)[v.length >> 1])));
    // Only on a plain surface: on a patterned one the steps would be the pattern.
    const grain = steps.flatMap((side, i) => side.flatMap((v, k) => v.map(e => Math.abs(e - mids[i][k])))).sort((a, b) => a - b);
    const trust = clamp((LIGHT.grain - (grain[grain.length >> 1] || 0)) / (LIGHT.grain / 2), 0, 1);
    const edge = mids.map(m => m.map((v, k) => trust * clamp((m[Math.max(0, k - 1)] + 2 * v + m[Math.min(B - 1, k + 1)]) / 4, -0.7, 0.7)));
    const along = (side, t) => { const x = clamp(t * B - 0.5, 0, B - 1), k = Math.min(B - 2, Math.floor(x)); return edge[side][k] + (edge[side][k + 1] - edge[side][k]) * (x - k); };
    const corner = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => (along(v ? 2 : 0, u) + along(u ? 1 : 3, v)) / 2);
    const missed = (u, v) => along(0, u) * (1 - v) + along(2, u) * v + along(3, v) * (1 - u) + along(1, v) * u
      - ((corner[0] * (1 - u) + corner[1] * u) * (1 - v) + (corner[3] * (1 - u) + corner[2] * u) * v);
    const level = (u, v) => { const [x, y] = spot(q, u, v); return Math.exp(at(fit, terms(x, y)) + missed(u, v)); };
    let top = 0, low = Infinity, dark = '';
    for (const [name, u, v] of [['top left', 0, 0], ['top', 0.5, 0], ['top right', 1, 0], ['left side', 0, 0.5], ['middle', 0.5, 0.5], ['right side', 1, 0.5], ['bottom left', 0, 1], ['bottom', 0.5, 1], ['bottom right', 1, 1]]) {
      const l = level(u, v);
      if (l > top) top = l;
      if (l < low) { low = l; dark = name; }
    }
    // The light's color, only from a surface that is close to gray or white.
    const mean = [0, 0, 0];
    let kept = 0;
    color.forEach((p, i) => { if (errors[i] < LIGHT.noise) { kept++; for (let c = 0; c < 3; c++) mean[c] += d[p + c]; } });
    for (let c = 0; c < 3; c++) mean[c] /= Math.max(1, kept);
    const most = Math.max(...mean), gray = luma(...mean);
    const cast = most > LIGHT.tintLuma ? (most - Math.min(...mean)) / most : 1;
    const tint = cast <= LIGHT.tint ? mean.map(v => gray / v) : [1, 1, 1];
    return { ratio: top / low, dark, tint, white: cast <= LIGHT.white ? level : null, gain: (u, v) => clamp(top / level(u, v), 1, LIGHT.maxGain) };
  }

  // The straightened card with its light evened out and its color cast removed.
  // Glare is taken off first, where a black border shows how much there is.
  // Near-even, neutral light without glare returns the card untouched.
  function evenLight(shot, light) {
    const card = liftVeil(shot);
    if (!light) return card;
    const uneven = light.ratio >= LIGHT.ignore, tinted = light.tint.some(t => Math.abs(t - 1) > 0.02);
    if (!uneven && !tinted) return card;
    const w = card.width, h = card.height, out = makeCanvas(w, h), id = pixels(card), d = id.data;
    const N = 24, grid = [];
    for (let y = 0; y <= N; y++) for (let x = 0; x <= N; x++) grid.push(uneven ? light.gain(x / N, y / N) : 1);
    for (let y = 0, p = 0; y < h; y++) {
      const gy = Math.min(N - 1e-6, y / (h - 1) * N), j = Math.floor(gy), fy = gy - j;
      for (let x = 0; x < w; x++, p += 4) {
        const gx = Math.min(N - 1e-6, x / (w - 1) * N), i = Math.floor(gx), fx = gx - i, k = j * (N + 1) + i;
        const g = (grid[k] * (1 - fx) + grid[k + 1] * fx) * (1 - fy) + (grid[k + N + 1] * (1 - fx) + grid[k + N + 2] * fx) * fy;
        d[p] *= g * light.tint[0]; d[p + 1] *= g * light.tint[1]; d[p + 2] *= g * light.tint[2];
      }
    }
    out.getContext('2d').putImageData(id, 0, 0);
    if (hazy.has(card)) hazy.set(out, hazy.get(card));
    return out;
  }

  // ---------------------------------------------------------------------------
  // Glare on a black-bordered card
  // ---------------------------------------------------------------------------
  const VEIL = {
    inside: [0.034, 0.075], edge: 22, framed: 0.45, // where the border ends, how much lighter the print there is, along how much of the way
    w: 45, h: 60, band: [0.010, 0.026], // small copy; where in the border to read, as shares of the card's width
    ink: 75, rough: 9, chroma: 34, // a black border: this dark somewhere, this smooth along the edge, this gray
    start: 10, most: 215, reach: 3, wide: 7, trust: 0.9, over: 1.5, thick: 130, // ignore less than this much glare; cap; how far around a point its darkest print may be
  };

  // Glare lays an even white veil over the print. A black border shows exactly
  // how much, all the way around: it should be black. The veil is read there,
  // carried across the card, and never taken to be more than the darkest print
  // nearby. Returns null when the card has no black border or no glare.
  function readVeil(card) {
    const wide = card.width > card.height, w = wide ? VEIL.h : VEIL.w, h = wide ? VEIL.w : VEIL.h;
    const W = card.width, H = card.height, short = Math.min(W, H), d = pixels(card).data;
    const [near, far] = VEIL.band.map(b => Math.round(b * short));
    // The border as a ring of cells: color of its middle, cell by cell.
    const ring = [];
    const cell = (x, y, dx, dy, span) => { // darkest usual color across the band, so a stray light edge does not count
      const best = [255, 255, 255];
      let low = 999;
      for (let k = near; k <= far; k += 2) {
        const sum = [0, 0, 0];
        let n = 0;
        for (let t = -span; t <= span; t += 2) {
          const X = clamp(Math.round(x + dx * k + (dx ? 0 : t)), 0, W - 1), Y = clamp(Math.round(y + dy * k + (dy ? 0 : t)), 0, H - 1), p = (Y * W + X) * 4;
          sum[0] += d[p]; sum[1] += d[p + 1]; sum[2] += d[p + 2]; n++;
        }
        const c = sum.map(v => v / n), l = luma(...c);
        if (l < low) { low = l; best[0] = c[0]; best[1] = c[1]; best[2] = c[2]; }
      }
      return best;
    };
    const sx = W / w, sy = H / h;
    for (let x = 0; x < w; x++) ring.push([x, 0, cell((x + 0.5) * sx, 0, 0, 1, sx)]);
    for (let y = 1; y < h; y++) ring.push([w - 1, y, cell(W - 1, (y + 0.5) * sy, -1, 0, sy)]);
    for (let x = w - 2; x >= 0; x--) ring.push([x, h - 1, cell((x + 0.5) * sx, H - 1, 0, -1, sx)]);
    for (let y = h - 2; y > 0; y--) ring.push([0, y, cell(0, (y + 0.5) * sy, 1, 0, sy)]);
    const N = ring.length, soft = [0, 1, 2].map(c => ring.map((_, i) => { // running median, then mean
      const v = [];
      for (let k = -3; k <= 3; k++) v.push(ring[(i + k + N) % N][2][c]);
      return v.sort((a, b) => a - b)[3];
    }));
    const smooth = soft.map(v => v.map((_, i) => { let a = 0; for (let k = -2; k <= 2; k++) a += v[(i + k + N) % N]; return a / 5; }));
    const light = smooth[0].map((_, i) => luma(smooth[0][i], smooth[1][i], smooth[2][i]));
    const sorted = [...light].sort((a, b) => a - b), ink = sorted[Math.floor(N * 0.1)];
    const rough = ring.map((r, i) => Math.abs(luma(...r[2]) - light[i])).sort((a, b) => a - b)[Math.floor(N * 0.7)];
    const tinted = light.map((_, i) => Math.max(smooth[0][i], smooth[1][i], smooth[2][i]) - Math.min(smooth[0][i], smooth[1][i], smooth[2][i])).sort((a, b) => a - b)[Math.floor(N * 0.7)];
    // A border ends: the print inside differs from it along much of the way.
    const lumaAt = (x, y) => { const p = (clamp(Math.round(y), 0, H - 1) * W + clamp(Math.round(x), 0, W - 1)) * 4; return luma(d[p], d[p + 1], d[p + 2]); };
    const step = ring.filter(([x, y], i) => {
      const gx = (x + 0.5) * sx, gy = (y + 0.5) * sy, dx = x === 0 ? 1 : x === w - 1 ? -1 : 0, dy = dx ? 0 : y === 0 ? 1 : -1;
      for (let k = VEIL.inside[0]; k <= VEIL.inside[1]; k += 0.004) if (lumaAt(dx ? (dx > 0 ? k * short : W - 1 - k * short) : gx, dy ? (dy > 0 ? k * short : H - 1 - k * short) : gy) - light[i] > VEIL.edge) return true;
      return false;
    }).length / N;
    if (step < VEIL.framed || ink > VEIL.ink || rough > VEIL.rough || tinted > VEIL.chroma || sorted[N - 1] - ink < VEIL.start) return null;
    const base = [0, 1, 2].map(c => [...smooth[c]].sort((a, b) => a - b)[Math.floor(N * 0.1)]);
    // Carry the ring's veil across the card (each cell the mean of its neighbors).
    const small = pixels(drawScaled(card, 0, 0, W, H, w, h)).data;
    const veil = [0, 1, 2].map(c => {
      const v = new Float32Array(w * h), fixed = new Uint8Array(w * h);
      let mean = 0;
      ring.forEach(([x, y], i) => { const a = clamp(smooth[c][i] - base[c] - VEIL.start / 2, 0, VEIL.most); v[y * w + x] = a; fixed[y * w + x] = 1; mean += a / N; });
      for (let i = 0; i < v.length; i++) if (!fixed[i]) v[i] = mean;
      for (let pass = 0; pass < 260; pass++) for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        v[i] += 1.88 * ((v[i - 1] + v[i + 1] + v[i - w] + v[i + w]) / 4 - v[i]);
      }
      // Never more than the darkest print close by. Glare is often strongest
      // away from the border: where even a wide patch of print holds nothing
      // dark, most of what is missing is taken as glare too.
      const darkest = reach => {
        const o = new Float32Array(w * h);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          let m = 255;
          for (let j = -reach; j <= reach; j++) for (let k = -reach; k <= reach; k++) {
            const q = small[(clamp(y + j, 0, h - 1) * w + clamp(x + k, 0, w - 1)) * 4 + c];
            if (q < m) m = q;
          }
          o[y * w + x] = m;
        }
        return o;
      };
      const low = darkest(VEIL.reach), far = blur(blur(darkest(VEIL.wide), w, h, 3), w, h, 3), peak = Math.max(...smooth[c]) - base[c];
      for (let i = 0; i < v.length; i++) {
        const inner = Math.min(VEIL.trust * (far[i] - base[c]), VEIL.over * peak);
        v[i] = Math.max(0, Math.min(Math.max(v[i], inner), low[i] - base[c] * 0.5));
      }
      return blur(blur(v, w, h, 2), w, h, 1);
    });
    return { w, h, veil };
  }

  // The card with that veil taken off: what glare lifted goes back to black,
  // white stays white.
  const lifted = new WeakMap(); // the review asks for the same card several times
  const hazy = new WeakMap(); // cleaned card → where the glare was too thick to undo
  function liftVeil(card) {
    if (!lifted.has(card)) {
      const read = readVeil(card), out = takeOff(card, read);
      lifted.set(card, out);
      if (read) hazy.set(out, thickest(read));
    }
    return lifted.get(card);
  }

  function thickest({ w, h, veil }) {
    let n = 0, su = 0, sv = 0;
    for (let i = 0; i < w * h; i++) if (Math.min(veil[0][i], veil[1][i], veil[2][i]) > VEIL.thick) { n++; su += (i % w + 0.5) / w; sv += (Math.floor(i / w) + 0.5) / h; }
    return { share: n / (w * h), u: su / n, v: sv / n };
  }

  function takeOff(card, read) {
    if (!read) return card;
    const { w, h, veil } = read, W = card.width, H = card.height, out = makeCanvas(W, H), id = pixels(card), d = id.data;
    for (let y = 0, p = 0; y < H; y++) {
      const gy = clamp((y + 0.5) * h / H - 0.5, 0, h - 1.001), j = Math.floor(gy), fy = gy - j;
      for (let x = 0; x < W; x++, p += 4) {
        const gx = clamp((x + 0.5) * w / W - 0.5, 0, w - 1.001), i = Math.floor(gx), fx = gx - i, k = j * w + i;
        for (let c = 0; c < 3; c++) {
          const v = veil[c], a = (v[k] * (1 - fx) + v[k + 1] * fx) * (1 - fy) + (v[k + w] * (1 - fx) + v[k + w + 1] * fx) * fy;
          d[p + c] = 255 * (d[p + c] - a) / (255 - a);
        }
      }
    }
    out.getContext('2d').putImageData(id, 0, 0);
    return out;
  }

  // What is still wrong with the light on a card, in plain words. Nothing
  // printed is brighter than white paper in the same light, so on white paper
  // glare shows before it blows out completely. evened and merged say what the
  // card has been through.
  function checkLight(card, light, evened = false, merged = false) {
    const wide = card.width > card.height, w = wide ? 100 : 75, h = wide ? 75 : 100;
    const l = lightness(card, w, h), warnings = [];
    let n = 0, su = 0, sv = 0;
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        const u = (x + 0.5) / w, v = (y + 0.5) / h;
        const gain = light && evened ? light.gain(u, v) : 1;
        if (l[i] / gain >= LIGHT.blown || (light && light.white && l[i] >= light.white(u, v) * gain * LIGHT.over)) { n++; su += u; sv += v; }
      }
    }
    const haze = hazy.get(card);
    if (haze && haze.share * w * h > n) { n = haze.share * w * h; su = haze.u * n; sv = haze.v * n; }
    if (n / (w * h) >= LIGHT.share) {
      const row = sv / n < 0.36 ? 'top' : sv / n > 0.64 ? 'bottom' : '', col = su / n < 0.36 ? 'left' : su / n > 0.64 ? 'right' : '';
      const where = row && col ? `on the ${row} ${col}` : row ? `at the ${row}` : col ? `on the ${col} side` : 'in the middle';
      warnings.push(merged ? `Some glare is left ${where} of the card. Try another second photo, from the other side.`
        : `Glare ${where} of the card. Add a second photo to remove it, or retake this one.`);
    }
    if (light && light.ratio > LIGHT.maxGain) warnings.push(`The ${light.dark} of the card is much darker than the rest. Retake it in more even light.`);
    return warnings;
  }

  // True when a straightened card is too blurry to read. Compares the finest
  // detail with coarser detail where the print is busiest, so plain cards, dark
  // cards and white paper around the card do not count as blur.
  function isBlurry(card) {
    const wide = card.width > card.height, w = wide ? 400 : 300, h = wide ? 300 : 400, l = lightness(card, w, h);
    const fine = blur(l, w, h, 1), coarse = blur(l, w, h, 4), spots = [];
    for (let i = 0; i < l.length; i++) spots.push([Math.abs(l[i] - coarse[i]), Math.abs(l[i] - fine[i])]);
    spots.sort((a, b) => b[0] - a[0]);
    let c = 0, f = 0;
    for (let i = 0; i < l.length * 0.15; i++) { c += spots[i][0]; f += spots[i][1]; }
    return f < LIGHT.sharp * c;
  }

  // ---------------------------------------------------------------------------
  // Two photos of one card
  // ---------------------------------------------------------------------------
  const PAIR = {
    small: 75, tall: 100, reach: 5, // rough match, on tiny copies
    w: 300, h: 400, block: 40, shift: 9, good: 0.6, // fine match, block by block
    same: 0.45, busy: 0.35, print: 0.85, // less alike than this, or fewer of the printed blocks matching: not the same card
    from: 7, to: 18, // borrow from the second photo where the first is this much brighter (0-255)
  };

  // Box blur with clamped edges, running sums.
  function blur(src, w, h, r) {
    let s = src;
    for (const [stride, count, lines, step] of [[1, w, h, w], [w, h, w, 1]]) {
      const o = new Float32Array(w * h);
      for (let l = 0; l < lines; l++) {
        const base = l * step;
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += s[base + clamp(k, 0, count - 1) * stride];
        for (let i = 0; i < count; i++) {
          o[base + i * stride] = sum / (2 * r + 1);
          sum += s[base + Math.min(count - 1, i + r + 1) * stride] - s[base + Math.max(0, i - r) * stride];
        }
      }
      s = o;
    }
    return s;
  }

  const lightness = (canvas, w, h) => {
    const d = pixels(drawScaled(canvas, 0, 0, canvas.width, canvas.height, w, h)).data, o = new Float32Array(w * h);
    for (let i = 0; i < o.length; i++) o[i] = luma(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
    return o;
  };
  // Detail with the light taken out, so two photos compare by print, not by glare.
  function detail(l, w, h, r) {
    const m = blur(l, w, h, r), sq = blur(l.map((v, i) => (v - m[i]) ** 2), w, h, r);
    return l.map((v, i) => (v - m[i]) / Math.sqrt(sq[i] + 16));
  }
  // How alike a[box] and b[box shifted by dx, dy] are, from -1 to 1.
  function alike(a, b, w, h, x0, y0, x1, y1, dx, dy) {
    let ab = 0, aa = 0, bb = 0;
    for (let y = Math.max(y0, -dy); y < Math.min(y1, h - dy); y++) {
      for (let x = Math.max(x0, -dx); x < Math.min(x1, w - dx); x++) {
        const p = a[y * w + x], q = b[(y + dy) * w + x + dx];
        ab += p * q; aa += p * p; bb += q * q;
      }
    }
    return ab / Math.sqrt(aa * bb + 1e-6);
  }
  function turned(card, quarter) {
    if (!quarter) return card;
    const side = quarter % 2, c = makeCanvas(side ? card.height : card.width, side ? card.width : card.height), g = c.getContext('2d');
    g.translate(c.width / 2, c.height / 2); g.rotate(quarter * Math.PI / 2);
    g.drawImage(card, -card.width / 2, -card.height / 2);
    return c;
  }

  // Both cards straightened. Returns { card, filled } with the first photo's
  // glare filled in from the second (filled = share of the card), or null when
  // the two do not show the same card. evened: both went through evenLight.
  function mergeCards(first, second, evened = false) {
    const W = first.width, H = first.height, wide = W > H;
    // 1. Which way up, and roughly how far off.
    const sw = wide ? PAIR.tall : PAIR.small, sh = wide ? PAIR.small : PAIR.tall;
    const a0 = detail(lightness(first, sw, sh), sw, sh, 6);
    let best = { score: -1 };
    for (const quarter of (second.width > second.height) === wide ? [0, 2] : [1, 3]) {
      const card = turned(second, quarter), b0 = detail(lightness(card, sw, sh), sw, sh, 6);
      for (let dy = -PAIR.reach; dy <= PAIR.reach; dy++) {
        for (let dx = -PAIR.reach; dx <= PAIR.reach; dx++) {
          const score = alike(a0, b0, sw, sh, 0, 0, sw, sh, dx, dy);
          if (score > best.score) best = { score, card, dx, dy };
        }
      }
    }
    if (best.score < PAIR.same) return null;
    // 2. Fine match in blocks, then one smooth shift field through the good ones.
    const w = wide ? PAIR.h : PAIR.w, h = wide ? PAIR.w : PAIR.h, k = w / sw;
    const la = lightness(first, w, h), lb0 = lightness(best.card, w, h);
    const a1 = detail(la, w, h, 10), b1 = detail(lb0, w, h, 10);
    const shape = (x, y) => { const u = x / w - 0.5, v = y / h - 0.5; return [1, u, v, u * v, u * u, v * v]; };
    const rowsX = [], rowsY = [];
    let blocks = 0;
    for (let y0 = 0; y0 + PAIR.block <= h; y0 += PAIR.block / 2) {
      for (let x0 = 0; x0 + PAIR.block <= w; x0 += PAIR.block / 2) {
        let busy = 0;
        for (let y = y0; y < y0 + PAIR.block; y++) for (let x = x0; x < x0 + PAIR.block; x++) busy += Math.abs(a1[y * w + x]);
        if (busy < PAIR.busy * PAIR.block ** 2) continue; // nothing printed here to compare
        blocks++;
        const cx = Math.round(best.dx * k), cy = Math.round(best.dy * k), n = 2 * PAIR.shift + 1, s = new Float32Array(n * n);
        let top = 0;
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
          s[j * n + i] = alike(a1, b1, w, h, x0, y0, x0 + PAIR.block, y0 + PAIR.block, cx + i - PAIR.shift, cy + j - PAIR.shift);
          if (s[j * n + i] > s[top]) top = j * n + i;
        }
        const i = top % n, j = (top - i) / n;
        if (s[top] < PAIR.good || !i || !j || i === n - 1 || j === n - 1) continue;
        const peak = (l, m, r) => (l - r) / (2 * (l - 2 * m + r) || 1);
        const t = shape(x0 + PAIR.block / 2, y0 + PAIR.block / 2);
        rowsX.push([t, cx + i - PAIR.shift + peak(s[top - 1], s[top], s[top + 1])]);
        rowsY.push([t, cy + j - PAIR.shift + peak(s[top - n], s[top], s[top + n])]);
      }
    }
    if (rowsX.length < Math.max(20, PAIR.print * blocks)) return null; // the frame may match, the print does not
    const fx = robustFit(rowsX, 0.7), fy = robustFit(rowsY, 0.7);
    if (!fx || !fy) return null;
    // 3. The second card redrawn on the first one's grid.
    const src = pixels(best.card.width === W ? best.card : drawScaled(best.card, 0, 0, best.card.width, best.card.height, W, H)).data;
    const moved = makeCanvas(W, H), mg = moved.getContext('2d'), mid = mg.createImageData(W, H), m = mid.data, K = W / w;
    for (let y = 0, p = 0; y < H; y++) {
      for (let x = 0; x < W; x++, p += 4) {
        const t = shape((x + 0.5) / K, (y + 0.5) / K);
        const X = clamp(x + at(fx, t) * K, 0, W - 1.001), Y = clamp(y + at(fy, t) * K, 0, H - 1.001);
        const x0 = Math.floor(X), y0 = Math.floor(Y), u = X - x0, v = Y - y0, q = (y0 * W + x0) * 4, r = q + W * 4;
        for (let c = 0; c < 3; c++) m[p + c] = (src[q + c] * (1 - u) + src[q + 4 + c] * u) * (1 - v) + (src[r + c] * (1 - u) + src[r + 4 + c] * u) * v;
        m[p + 3] = 255;
      }
    }
    mg.putImageData(mid, 0, 0);
    // 4. Same exposure per channel, judged where both photos agree. With uneven
    // light still in the photos the difference may also tilt across the card.
    const da = pixels(drawScaled(first, 0, 0, W, H, w, h)).data, db = pixels(drawScaled(moved, 0, 0, W, H, w, h)).data;
    const soft = (d, c) => { const o = new Float32Array(w * h); for (let i = 0; i < o.length; i++) o[i] = d[i * 4 + c]; return blur(blur(o, w, h, 3), w, h, 3); };
    const A = [0, 1, 2].map(c => soft(da, c)), B = [0, 1, 2].map(c => soft(db, c));
    const plane = evened ? () => [1] : (x, y) => [1, x / w - 0.5, y / h - 0.5];
    const gains = [0, 1, 2].map(c => {
      const rows = [];
      for (let y = 4; y < h; y += 8) for (let x = 4; x < w; x += 8) {
        const i = y * w + x;
        if (A[c][i] > 20 && B[c][i] > 20 && A[c][i] < 248 && B[c][i] < 248) rows.push([plane(x, y), Math.log(A[c][i] / B[c][i])]);
      }
      return (rows.length >= 40 && robustFit(rows, 0.05, 25)) || plane(0, 0).map(() => 0);
    });
    // 5. Glare only ever adds light: where the first photo is clearly brighter,
    // take the second one, with a soft edge.
    let mask = new Float32Array(w * h);
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        const g = gains.map(f => Math.exp(at(f, plane(x, y))));
        const extra = luma(A[0][i] - B[0][i] * g[0], A[1][i] - B[1][i] * g[1], A[2][i] - B[2][i] * g[2]);
        mask[i] = clamp((extra - PAIR.from) / (PAIR.to - PAIR.from), 0, 1);
      }
    }
    mask = blur(mask, w, h, 4);
    const id = pixels(first), d = id.data;
    let filled = 0;
    for (let y = 0, p = 0; y < H; y++) {
      const my = Math.min(h - 1, Math.floor(y / K));
      for (let x = 0; x < W; x++, p += 4) {
        const f = mask[my * w + Math.min(w - 1, Math.floor(x / K))];
        if (f < 0.004) continue;
        const t = plane(x / K, y / K);
        for (let c = 0; c < 3; c++) d[p + c] += f * (m[p + c] * Math.exp(at(gains[c], t)) - d[p + c]);
        filled += f;
      }
    }
    const out = makeCanvas(W, H);
    out.getContext('2d').putImageData(id, 0, 0);
    return { card: out, filled: filled / (W * H) };
  }

  window.CDLight = { LIGHT, readLight, evenLight, readVeil, liftVeil, checkLight, isBlurry, mergeCards };
})();
