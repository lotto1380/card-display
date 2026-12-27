// End-to-end verification of the Card Display web app in headless Chromium.
// Serves ./web over local HTTP (the OCR worker and service worker need http),
// then checks the output contract, storage, OCR parse, live OCR, and the UI flow.
//
//   cd web && npm install && npm test
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile, stat, mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const outDir = resolve(here, 'out');
await mkdir(outDir, { recursive: true });

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.gz': 'application/gzip', '.wasm': 'application/wasm' };
const server = createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = join(root, path);
    if (!file.startsWith(root)) { res.writeHead(403); res.end(); return; }
    const s = await stat(file);
    if (!s.isFile()) throw new Error('not a file');
    res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream', 'content-length': s.size });
    res.end(await readFile(file));
  } catch (e) { res.writeHead(404); res.end('not found'); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 400, height: 800 }, deviceScaleFactor: 2 });
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error' && !/fonts\.g|ERR_TUNNEL|net::ERR/.test(m.text())) errors.push('console: ' + m.text()); });
await page.goto(base);
await page.waitForFunction(() => window.__cardDisplay);
await page.waitForTimeout(300);

const failures = [];
const check = (name, ok, detail) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); if (!ok) failures.push(name); };

const core = await page.evaluate(async () => {
  const cd = window.__cardDisplay;
  const set = new Set(cd.PALETTE.map(c => c.join(',')));
  const inPalette = d => { for (let p = 0; p < d.length; p += 4) if (!set.has(`${d[p]},${d[p + 1]},${d[p + 2]}`) || d[p + 3] !== 255) return false; return true; };
  const colors = d => { const s = new Set(); for (let p = 0; p < d.length; p += 4) s.add(`${d[p]},${d[p + 1]},${d[p + 2]}`); return s.size; };
  const data = c => c.getContext('2d').getImageData(0, 0, c.width, c.height).data;

  const photo = document.createElement('canvas'); photo.width = 1200; photo.height = 1600;
  const g = photo.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 1200, 1600); grad.addColorStop(0, '#f3e9c8'); grad.addColorStop(1, '#2b1d0e');
  g.fillStyle = grad; g.fillRect(0, 0, 1200, 1600);
  g.fillStyle = '#c62828'; g.fillRect(100, 100, 400, 300);
  g.fillStyle = '#ffd600'; g.fillRect(700, 900, 350, 450);
  const dithered = cd.preparePhoto(photo);
  const wide = document.createElement('canvas'); wide.width = 1600; wide.height = 1200;
  wide.getContext('2d').fillStyle = '#888'; wide.getContext('2d').fillRect(0, 0, 1600, 1200);
  const wideOut = cd.preparePhoto(wide);
  const text = cd.buildTextCard({ title: 'Copied Card With A Long Title That Needs Ellipsis', typeLine: 'Creature — Test Shapeshifter', rulesText: 'This is editable game text.\n\nIt wraps across lines.', sourceCardName: 'Copy Source', pt: '3/3' });
  const white = document.createElement('canvas'); white.width = 800; white.height = 1000;
  white.getContext('2d').fillStyle = '#fff'; white.getContext('2d').fillRect(0, 0, 800, 1000);

  const parsed = cd.parseOcrText('Ember Courier\nCreature — Goblin Scout\nHaste\nWhenever Ember Courier attacks, draw a card.\n2/2\nIllus. Someone\n© 2026 Publisher');

  const bytes = await new Promise(r => text.toBlob(b => b.arrayBuffer().then(r), 'image/png'));
  const rec = await cd.repo.save({ game: 'mtg', name: 'Round Trip', typeLine: 'Artifact', rulesText: 'Tap: test.', pngBytes: bytes });
  const back = await cd.repo.imageBytes(rec);
  const saved = (await cd.repo.all('mtg')).length;
  await cd.repo.saveCorrection('mtg', 'Round Trip', { name: 'Round Trip', typeLine: 'Artifact', rulesText: 'Tap: test.' });
  const correction = await cd.repo.correctionFor('mtg', '  round   trip ');
  await cd.repo.remove(rec.id);
  const afterDelete = (await cd.repo.all('mtg')).length;

  return {
    photo: { w: dithered.width, h: dithered.height, palette: inPalette(data(dithered)), colors: colors(data(dithered)) },
    wide: { w: wideOut.width, h: wideOut.height, palette: inPalette(data(wideOut)) },
    text: { w: text.width, h: text.height, palette: inPalette(data(text)), colors: colors(data(text)) },
    inspectWhite: cd.inspectImage(white).warnings.length,
    parsed,
    storage: { mode: cd.store.mode, saved, sameLength: back.byteLength === bytes.byteLength, header: Array.from(new Uint8Array(back).slice(0, 4)), afterDelete, correctionOk: !!correction && correction.typeLine === 'Artifact' },
  };
});

check('photo output is 300×400', core.photo.w === 300 && core.photo.h === 400);
check('photo output is palette-only', core.photo.palette, `${core.photo.colors} colors`);
check('landscape source crops to 300×400 palette-only', core.wide.w === 300 && core.wide.h === 400 && core.wide.palette);
check('text card is 300×400 palette-only', core.text.w === 300 && core.text.h === 400 && core.text.palette, `${core.text.colors} colors`);
check('flat white photo raises glare + blur warnings', core.inspectWhite === 2);
check('OCR parse: name', core.parsed.name === 'Ember Courier');
check('OCR parse: type line', core.parsed.typeLine === 'Creature — Goblin Scout');
check('OCR parse: rules drop P/T, illus., ©', core.parsed.rulesText === 'Haste\nWhenever Ember Courier attacks, draw a card.', JSON.stringify(core.parsed.rulesText));
check('OCR parse: P/T kept as pt', core.parsed.pt === '2/2', JSON.stringify(core.parsed.pt));
check('storage encrypted', core.storage.mode === 'encrypted', core.storage.mode);
check('storage round trip', core.storage.saved === 1 && core.storage.sameLength && core.storage.header.join(',') === '137,80,78,71' && core.storage.afterDelete === 0);
check('correction lookup normalizes names', core.storage.correctionOk);

// Copy merge: each except-clause pattern on its own, then whole-card fixtures.
// Every name and line of rules text here is invented.
const merge = await page.evaluate(() => {
  const cd = window.__cardDisplay, P = cd.copyPatterns;
  const run = (key, clause, target) => { const d = cd.mergeDraft(target); const rest = P[key](clause, d); return { ...d, rest: rest.replace(/\0/g, '') }; };
  const courier = { name: 'Ember Courier', typeLine: 'Creature — Goblin Scout', rulesText: 'Haste\nWhenever Ember Courier attacks, draw a card.', pt: '2/2' };
  const elder = { name: 'Thornwood Elder', typeLine: 'Legendary Creature — Elf Druid', rulesText: 'Reach', pt: '1/3' };
  const beacon = { name: 'Brass Beacon', typeLine: 'Artifact', rulesText: 'Tap: Scry 1.', pt: '' };
  const copier = (name, rulesText) => ({ name, typeLine: 'Creature — Shapeshifter', rulesText, pt: '0/0' });
  return {
    patterns: {
      quoted: run('quoted', `it has 'Draw a card.' and "Gain 1 life."`, courier).abilities,
      name: run('name', 'with the name Quiet Echo', courier).name,
      cardType: run('cardType', "it's an artifact in addition to its other types", { typeLine: 'Creature — Golem' }).typeLine,
      subtype: run('subtype', "it's a Spirit Warrior in addition to its other types", { typeLine: 'Creature' }).typeLine,
      legendaryAdd: run('legendary', "it's legendary", { typeLine: 'Creature — Elf' }).typeLine,
      legendaryRemove: run('legendary', "it's not legendary", elder).typeLine,
      keyword: run('keyword', 'it has first strike, trample and lifelink', courier).keywords,
      gets: (d => [d.power, d.toughness, d.boosted])(run('counters', 'it gets +2/+2', courier)),
      enters: (d => [d.power, d.toughness])(run('counters', 'it enters with two +1/+1 counters on it', courier)),
      color: run('color', "it's colorless", courier).color,
      clause: cd.exceptClause('Twin Lantern enters as a copy of an artifact, except it has “Tap: Add one mana.” and “Gain 1 life.” When it leaves, draw a card.'),
    },
    fixtures: {
      plain: cd.mergeCopy(copier('Glass Mimic', 'You may have Glass Mimic enter as a copy of any creature on the battlefield.'), courier),
      subtypeQuoted: cd.mergeCopy(copier('Mirror Wisp', 'You may have Mirror Wisp enter as a copy of a creature you control, except it\'s a Spirit in addition to its other types and it has "When this enters, look at the top card of your deck."'), courier),
      legendaryCounter: cd.mergeCopy(copier('Echo Sapling', 'Echo Sapling enters as a copy of a creature you control, except it isn\'t legendary and it enters with an additional +1/+1 counter on it.'), elder),
      twoQuoted: cd.mergeCopy(copier('Twin Lantern', 'Twin Lantern enters as a copy of an artifact, except it has “Tap: Add one mana.” and “At the beginning of your upkeep, gain 1 life.” When Twin Lantern leaves, draw a card.'), beacon),
      unknown: cd.mergeCopy(copier('Odd Reflection', 'Odd Reflection enters as a copy of any creature, except its power is equal to the number of cards in your hand.'), courier),
      nameColorKeywords: cd.mergeCopy(copier('Prism Double', 'Prism Double enters as a copy of a creature, except it\'s named Shard Twin, it\'s blue and it has flying and haste.'), courier),
    },
    courier,
  };
});
const mp = merge.patterns, mf = merge.fixtures, same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
check('copy pattern: quoted abilities', same(mp.quoted, ['Draw a card.', 'Gain 1 life.']), JSON.stringify(mp.quoted));
check('copy pattern: name', mp.name === 'Quiet Echo', mp.name);
check('copy pattern: card type before the dash', mp.cardType === 'Artifact Creature — Golem', mp.cardType);
check('copy pattern: subtypes after the dash', mp.subtype === 'Creature — Spirit Warrior', mp.subtype);
check('copy pattern: legendary add / remove', mp.legendaryAdd === 'Legendary Creature — Elf' && mp.legendaryRemove === 'Creature — Elf Druid', `${mp.legendaryAdd} | ${mp.legendaryRemove}`);
check('copy pattern: keywords', same(mp.keyword, ['First strike', 'Trample', 'Lifelink']), JSON.stringify(mp.keyword));
check('copy pattern: gets +N/+N and +1/+1 counters', same(mp.gets, [2, 2, true]) && same(mp.enters, [2, 2]), JSON.stringify([mp.gets, mp.enters]));
check('copy pattern: color', mp.color === 'colorless', mp.color);
check('except clause ends at the sentence, not inside quotes', mp.clause === 'it has “Tap: Add one mana.” and “Gain 1 life.”', mp.clause);
check('merge: plain copy is the target unchanged', same(mf.plain, { ...merge.courier, notes: '' }), JSON.stringify(mf.plain));
check('merge: subtype + quoted ability', mf.subtypeQuoted.typeLine === 'Creature — Goblin Scout Spirit' && mf.subtypeQuoted.rulesText === merge.courier.rulesText + '\n\nWhen this enters, look at the top card of your deck.' && !mf.subtypeQuoted.notes, JSON.stringify(mf.subtypeQuoted));
check('merge: legendary removed + counter', mf.legendaryCounter.typeLine === 'Creature — Elf Druid' && mf.legendaryCounter.pt === '1/3 (+1/+1)' && !mf.legendaryCounter.notes, JSON.stringify(mf.legendaryCounter));
check('merge: two quoted abilities', mf.twoQuoted.rulesText === 'Tap: Scry 1.\n\nTap: Add one mana.\n\nAt the beginning of your upkeep, gain 1 life.' && !mf.twoQuoted.notes, JSON.stringify(mf.twoQuoted));
check('merge: unrecognized clause lands in notes', mf.unknown.notes === 'its power is equal to the number of cards in your hand' && mf.unknown.rulesText.endsWith('\n\nExcept: its power is equal to the number of cards in your hand'), JSON.stringify(mf.unknown));
check('merge: name, color and keywords', mf.nameColorKeywords.name === 'Shard Twin' && mf.nameColorKeywords.rulesText === merge.courier.rulesText + '\nFlying\nHaste\nColor: blue' && !mf.nameColorKeywords.notes, JSON.stringify(mf.nameColorKeywords));

// Auto-crop on synthetic photos: a bordered card and a borderless card, each
// rotated 7° with mild keystone on a wood-colored background, and a photo with
// no card at all. Invented content only.
await page.evaluate(() => {
  const canvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
  window.__scenes = {
    card(bordered, { pt } = {}) {
      const c = canvas(700, 980), g = c.getContext('2d');
      if (bordered) {
        g.fillStyle = '#000'; g.fillRect(0, 0, 700, 980);
        g.fillStyle = '#f2eee2'; g.fillRect(40, 40, 620, 900);
      } else {
        g.fillStyle = '#fff'; g.fillRect(0, 0, 700, 980);
        g.strokeStyle = '#ff0'; g.lineWidth = 12; g.strokeRect(26, 26, 648, 928); // covers 20–32 px from each edge
      }
      g.fillStyle = '#7a8fa6'; g.fillRect(80, 150, 540, 400);
      g.fillStyle = '#222'; g.font = 'bold 44px Arial'; g.fillText('Test Card', 80, 110);
      g.font = '30px Arial'; g.fillText('Synthetic face for the crop test.', 80, 640);
      if (pt) { g.font = 'bold 44px Arial'; g.textAlign = 'right'; g.fillText(pt, 640, 915); }
      return c;
    },
    // Landscape card (SWU leader/base shape) with a red marker at its top-left.
    landscapeCard() {
      const c = canvas(980, 700), g = c.getContext('2d');
      g.fillStyle = '#000'; g.fillRect(0, 0, 980, 700);
      g.fillStyle = '#f2eee2'; g.fillRect(40, 40, 900, 620);
      g.fillStyle = '#f00'; g.fillRect(70, 70, 160, 120);
      g.fillStyle = '#7a8fa6'; g.fillRect(300, 150, 600, 380);
      g.fillStyle = '#222'; g.font = 'bold 44px Arial'; g.fillText('Test Base', 300, 110);
      return c;
    },
    scene(card, { degrees = 7, keystone = true } = {}) {
      const c = canvas(1400, 1900), g = c.getContext('2d');
      g.fillStyle = '#8a5a2e'; g.fillRect(0, 0, 1400, 1900);
      for (let i = 0; i < 70; i++) {
        g.fillStyle = i % 2 ? 'rgba(60, 35, 15, 0.12)' : 'rgba(255, 220, 180, 0.06)';
        g.fillRect(0, (i * 977) % 1900, 1400, 3 + (i * 7) % 9);
      }
      if (card) {
        const cw = card.width, ch = card.height;
        let k = card;
        if (keystone) {
          k = canvas(cw, ch);
          const kg = k.getContext('2d');
          for (let y = 0; y < ch; y++) { const w = cw * (0.94 + 0.06 * y / (ch - 1)); kg.drawImage(card, 0, y, cw, 1, (cw - w) / 2, y, w, 1); }
        }
        g.translate(700, 950); g.rotate(degrees * Math.PI / 180); g.drawImage(k, -cw / 2, -ch / 2);
      }
      return c;
    },
  };
});
const crop = await page.evaluate(() => {
  const cd = window.__cardDisplay, S = window.__scenes;
  const set = new Set(cd.PALETTE.map(c => c.join(',')));
  const inPalette = c => { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let p = 0; p < d.length; p += 4) if (!set.has(`${d[p]},${d[p + 1]},${d[p + 2]}`)) return false; return true; };
  const ok = c => c.width === 300 && c.height === 400 && inPalette(c);

  const bordered = S.scene(S.card(true));
  const bOut = cd.preparePhoto(bordered);
  const bd = bOut.getContext('2d').getImageData(0, 0, 300, 400).data;
  let sum = 0, count = 0;
  for (let y = 0; y < 400; y++) for (let x = 0; x < 300; x++) {
    if (x >= 9 && x < 291 && y >= 12 && y < 388) continue;
    const p = (y * 300 + x) * 4; sum += 0.2126 * bd[p] + 0.7152 * bd[p + 1] + 0.0722 * bd[p + 2]; count++;
  }

  const borderless = S.scene(S.card(false));
  const lOut = cd.preparePhoto(borderless);
  const ld = lOut.getContext('2d').getImageData(0, 0, 300, 400).data;
  const yellow = (x, y) => { const p = (y * 300 + x) * 4; return ld[p] === 255 && ld[p + 1] === 255 && ld[p + 2] === 0; };
  const firstRow = order => { for (const y of order) { let n = 0; for (let x = 75; x < 225; x++) n += yellow(x, y); if (n > 75) return y; } return -1; };
  const firstCol = order => { for (const x of order) { let n = 0; for (let y = 100; y < 300; y++) n += yellow(x, y); if (n > 100) return x; } return -1; };
  const up = [...Array(400).keys()], across = [...Array(300).keys()];
  const edges = { top: firstRow(up), bottom: 399 - firstRow([...up].reverse()), left: firstCol(across), right: 299 - firstCol([...across].reverse()) };
  // Zero-trim position of the stroke's outer edge in the 300×400 output.
  const expected = { top: 20 / 980 * 400, bottom: 20 / 980 * 400, left: 20 / 700 * 300, right: 20 / 700 * 300 };

  const wide = S.scene(S.landscapeCard(), { degrees: 5, keystone: false });
  const wOut = cd.preparePhoto(wide);
  const wd = wOut.getContext('2d').getImageData(0, 0, 300, 400).data;
  let wSum = 0, wCount = 0;
  const reds = [0, 0, 0, 0]; // quadrants: top-left, top-right, bottom-left, bottom-right
  for (let y = 0; y < 400; y++) for (let x = 0; x < 300; x++) {
    const p = (y * 300 + x) * 4;
    if (wd[p] === 255 && wd[p + 1] === 0 && wd[p + 2] === 0) reds[(y >= 200 ? 2 : 0) + (x >= 150 ? 1 : 0)]++;
    if (x >= 9 && x < 291 && y >= 12 && y < 388) continue;
    wSum += 0.2126 * wd[p] + 0.7152 * wd[p + 1] + 0.0722 * wd[p + 2]; wCount++;
  }
  const wideCard = cd.detectCard(wide);

  const empty = S.scene(null);
  return {
    bordered: { found: !!cd.detectCard(bordered), ok: ok(bOut), ring: sum / count },
    borderless: { found: !!cd.detectCard(borderless), ok: ok(lOut), edges, off: Object.keys(edges).map(k => Math.abs(edges[k] - expected[k])) },
    empty: { found: cd.detectCard(empty) !== null, ok: ok(cd.preparePhoto(empty)) },
    landscape: { found: !!wideCard, size: wideCard ? `${wideCard.width}×${wideCard.height}` : '', ok: ok(wOut), ring: wSum / wCount, reds },
  };
});
check('auto-crop finds a bordered card', crop.bordered.found);
check('bordered card output is 300×400 palette-only', crop.bordered.ok);
check('black border trimmed (outer ring luminance > 120)', crop.bordered.ring > 120, crop.bordered.ring.toFixed(1));
check('auto-crop finds a borderless card', crop.borderless.found);
check('borderless card output is 300×400 palette-only', crop.borderless.ok);
check('borderless card keeps its edge on all four sides (±5 px)', crop.borderless.off.every(v => v <= 5), JSON.stringify(crop.borderless.edges));
check('landscape card: detectCard finds it upright at 4:3', crop.landscape.found && crop.landscape.size === '1200×900', crop.landscape.size);
check('landscape card output is 300×400 palette-only', crop.landscape.ok);
check('landscape card border trimmed (outer ring luminance > 120)', crop.landscape.ring > 120, crop.landscape.ring.toFixed(1));
check('landscape card turned counterclockwise (top-left marker ends bottom-left)', crop.landscape.reds[2] > 200 && crop.landscape.reds[2] > 4 * Math.max(crop.landscape.reds[0], crop.landscape.reds[1], crop.landscape.reds[3]), JSON.stringify(crop.landscape.reds));
check('no card: detectCard returns null', !crop.empty.found);
check('no card: fallback output is 300×400 palette-only', crop.empty.ok);

// Panel conversion: shared fixture (same input and hash in the mobile test),
// clean text background, dark art lift, and the calibration round trip.
const conv = await page.evaluate(() => {
  const cd = window.__cardDisplay;
  const w = 120, h = 160, d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0, p = 0; y < h; y++) for (let x = 0; x < w; x++, p += 4) {
    let r = Math.floor(x * 255 / (w - 1)) >> 1, g = Math.floor(y * 255 / (h - 1)) >> 1, b = ((x ^ y) * 5) % 256 >> 1;
    if (y >= 100 && y < 140 && x >= 10 && x < 110) { const s = (x * 3 + y * 5) % 11 < 3; r = s ? 30 : 236; g = s ? 26 : 228; b = s ? 24 : 210; }
    d[p] = r; d[p + 1] = g; d[p + 2] = b; d[p + 3] = 255;
  }
  cd.convertForPanel({ width: w, height: h, data: d });
  let hash = 2166136261;
  for (let p = 0; p < d.length; p += 4) hash = Math.imul(hash ^ (d[p] === 0 ? 0 : d[p + 1] === 0 ? 2 : d[p + 2] === 0 ? 3 : 1), 16777619) >>> 0;

  const c = document.createElement('canvas'); c.width = 900; c.height = 1200;
  const g = c.getContext('2d');
  g.fillStyle = '#0c0c0c'; g.fillRect(0, 0, 900, 1200);
  g.fillStyle = '#3a3a3a'; g.fillRect(60, 120, 780, 540); // dark art
  g.fillStyle = '#f2eee2'; g.fillRect(60, 720, 780, 420); // rules box
  g.fillStyle = '#111'; g.font = '40px Arial'; g.fillText('Synthetic rules text.', 90, 790);
  const o = cd.preparePhoto(c, { crop: 'full' }).getContext('2d').getImageData(0, 0, 300, 400).data;
  const share = (x0, y0, x1, y1, test) => {
    let k = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const p = (y * 300 + x) * 4; if (test(o[p], o[p + 1], o[p + 2])) k++; }
    return k / ((x1 - x0) * (y1 - y0));
  };
  const white = (r, g, b) => r === 255 && g === 255 && b === 255, black = r => r === 0;

  const pattern = cd.buildTestPattern();
  const photo = document.createElement('canvas'); photo.width = 1000; photo.height = 800;
  const pg = photo.getContext('2d'); pg.fillStyle = '#ddd'; pg.fillRect(0, 0, 1000, 800);
  const pd = pattern.getContext('2d').getImageData(0, 0, 400, 300);
  const panel = { '0,0,0': [52, 46, 43], '255,255,255': [172, 167, 155], '255,0,0': [140, 45, 38], '255,255,0': [186, 140, 50] };
  for (let p = 0; p < pd.data.length; p += 4) { const q = panel[`${pd.data[p]},${pd.data[p + 1]},${pd.data[p + 2]}`]; pd.data[p] = q[0]; pd.data[p + 1] = q[1]; pd.data[p + 2] = q[2]; }
  const shown = document.createElement('canvas'); shown.width = 400; shown.height = 300; shown.getContext('2d').putImageData(pd, 0, 0);
  pg.drawImage(shown, 100, 100, 800, 600);
  const inks = cd.measureInks(photo, [[100, 100], [900, 100], [900, 700], [100, 700]]);
  const up = cd.buildTestPattern(true);
  return { hash, paper: share(30, 300, 270, 370, white), art: share(30, 60, 270, 200, black), pattern: [pattern.width, pattern.height, up.width, up.height], inks };
});
check('panel conversion matches the shared fixture', conv.hash === 2290165458, String(conv.hash));
check('blank rules box is solid white (≥ 99%)', conv.paper >= 0.99, conv.paper.toFixed(3));
check('dark art is lifted off solid black (20–80% black)', conv.art > 0.2 && conv.art < 0.8, conv.art.toFixed(3));
check('test pattern is 400×300 sideways, 300×400 upright', conv.pattern.join() === '400,300,300,400');
check('calibration recovers red and yellow (±0.02)', [0.602, -0.003, -0.016].every((v, i) => Math.abs(conv.inks.red[i] - v) < 0.02) && [1.2, 0.654, 0.025].every((v, i) => Math.abs(conv.inks.yellow[i] - v) < 0.02), JSON.stringify(conv.inks));

// Calibration page: loads on its own and offers the pattern download.
const calErrors = [];
const calPage = await browser.newPage({ viewport: { width: 400, height: 800 } });
calPage.on('pageerror', e => calErrors.push(e.message));
await calPage.goto(base + 'calibrate.html');
const [patternDownload] = await Promise.all([calPage.waitForEvent('download', { timeout: 10000 }), calPage.click('#btn-pattern')]);
const [uprightDownload] = await Promise.all([calPage.waitForEvent('download', { timeout: 10000 }), calPage.click('#btn-pattern-upright')]);
check('calibrate.html loads cleanly and offers the pattern both ways', calErrors.length === 0 && patternDownload.suggestedFilename() === 'test-pattern_400x300.png' && uprightDownload.suggestedFilename() === 'test-pattern_300x400.png', [patternDownload.suggestedFilename(), uprightDownload.suggestedFilename(), ...calErrors].join(' | '));
await calPage.close();

// Light: evening out, two photos, warnings. Invented card faces only, on made-up tables.
const light = await page.evaluate(() => {
  const cd = window.__cardDisplay, W = 900, H = 1200;
  const make = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
  const face = other => {
    const c = make(630, 880), g = c.getContext('2d');
    g.fillStyle = '#0c0c0c'; g.fillRect(0, 0, 630, 880);
    g.fillStyle = '#d6d8ce'; g.fillRect(30, 30, 570, 56); g.fillRect(30, 500, 570, 50);
    g.fillStyle = '#26241f'; g.fillRect(34, 92, 562, 402); // art that is dark on purpose
    g.fillStyle = '#b3261e'; g.fillRect(60, 380, 150, 90);
    g.fillStyle = '#e8d24a'; g.beginPath(); g.arc(other ? 200 : 430, 230, 90, 0, 7); g.fill();
    g.fillStyle = '#ece8dc'; g.fillRect(34, 556, 562, 290);
    g.fillStyle = '#111'; g.font = 'bold 36px Arial'; g.fillText(other ? 'Another Test' : 'Test Card', 46, 72); g.fillText(other ? 'Second Kind' : 'Test Type Line', 46, 538);
    g.font = '28px Arial';
    for (let i = 0; i < 6; i++) g.fillText(other ? 'Different words here, line ' + i * 7 : 'Synthetic rules text number ' + i, 50, 600 + i * 42);
    return c;
  };
  // A photo of the face on a table: turned by deg, then lit by light(u, v) and
  // given a patch of glare at spot (card position, strength). Returns { photo, corners }.
  const shoot = ({ table = '#e2e0dc', deg = 2, light = () => 1, tint = [1, 1, 1], spot, other, extra, half = 0 } = {}) => {
    const c = make(W, H), g = c.getContext('2d'), a = deg * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a);
    g.fillStyle = table; g.fillRect(0, 0, W, H);
    if (extra) extra(g);
    g.save(); g.translate(W / 2, H / 2); g.rotate(a + half * Math.PI); g.drawImage(face(other), -315, -440); g.restore();
    const id = g.getImageData(0, 0, W, H), d = id.data;
    for (let y = 0, p = 0; y < H; y++) for (let x = 0; x < W; x++, p += 4) {
      const dx = x - W / 2, dy = y - H / 2, u = (dx * cos + dy * sin) / 630 + 0.5, v = (dy * cos - dx * sin) / 880 + 0.5;
      const l = light(x / W, y / H);
      const shine = spot && u > 0 && u < 1 && v > 0 && v < 1 ? 150 * Math.exp(-(((u - spot[0]) / 0.25) ** 2) - ((v - spot[1]) / 0.16) ** 2) : 0;
      for (let k = 0; k < 3; k++) d[p + k] = d[p + k] * l * tint[k] + shine;
    }
    g.putImageData(id, 0, 0);
    return { photo: c, corners: [[-315, -440], [315, -440], [315, 440], [-315, 440]].map(([x, y]) => [W / 2 + x * cos - y * sin, H / 2 + x * sin + y * cos]) };
  };
  window.__shoot = shoot; // the review flow below uses the same photos
  const card = s => cd.straightenCard(s.photo, s.corners);
  const even = s => { const c = card(s); return cd.evenLight(c, cd.readLight(s.photo, s.corners)); };
  // Mean color of a box given in face pixels.
  const mean = (c, x, y, w, h) => {
    const k = c.width / 630, m = c.height / 880, d = c.getContext('2d').getImageData(Math.round(x * k), Math.round(y * m), Math.round(w * k), Math.round(h * m)).data, s = [0, 0, 0];
    for (let p = 0; p < d.length; p += 4) for (let q = 0; q < 3; q++) s[q] += d[p + q];
    return s.map(v => v / (d.length / 4));
  };
  const gap = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  const rules = [470, 570, 110, 260], bar = [330, 36, 250, 44], art = [80, 110, 200, 100], red = [70, 390, 130, 70];
  const off = (c, ref) => Math.max(...[rules, bar, art, red].map(b => gap(mean(c, ...b), mean(ref, ...b))));

  const clean = card(shoot()), out = {};
  const plain = shoot();
  out.untouched = [plain, shoot({ table: '#7a7c80' }), shoot({ table: '#8c5c32' })].every(s => { const c = card(s); return cd.evenLight(c, cd.readLight(s.photo, s.corners)) === c; });
  const falloff = shoot({ light: (x, y) => 1.05 - 0.7 * (0.75 * y + 0.25 * x) });
  const top = card(falloff);
  // Brightest light on the card is just under 1, so compare after matching the title bar.
  const same = c => { const k = mean(clean, ...bar)[1] / mean(c, ...bar)[1]; return Math.max(...[rules, art].map(b => Math.abs(mean(c, ...b)[1] * k - mean(clean, ...b)[1]))); };
  out.falloff = [same(top), same(even(falloff))];
  const shadow = shoot({ light: (x, y) => 1 - 0.5 / (1 + Math.exp(-(y - 0.55) / 0.02)) });
  out.shadow = [same(card(shadow)), same(even(shadow))];
  const blue = shoot({ tint: [0.86, 0.97, 1.08] });
  out.tint = [off(card(blue), clean), off(even(blue), clean)];
  const phone = shoot({ extra: g => { g.fillStyle = '#1e1e22'; g.fillRect(0, 900, 110, 300); } });
  out.object = off(even(phone), clean);

  const a = shoot({ spot: [0.7, 0.8] }), b = shoot({ spot: [0.25, 0.3], deg: -4 });
  const merged = cd.mergeCards(card(a), card(b), true);
  out.merge = [off(card(a), clean), merged ? off(merged.card, clean) : null];
  const flipped = cd.mergeCards(card(a), card(shoot({ spot: [0.75, 0.7], half: 1 })), true);
  out.flipped = flipped ? off(flipped.card, clean) : null;
  out.stranger = cd.mergeCards(card(a), card(shoot({ other: true })), true);

  const warn = s => { const c = card(s), l = cd.readLight(s.photo, s.corners), e = cd.evenLight(c, l); return cd.checkLight(e, l, e !== c); };
  out.warnPlain = warn(plain);
  out.warnGlare = warn(a);
  out.warnDark = warn(shoot({ light: (x, y) => 1.05 - 0.85 * y }));
  const soft = make(90, 120); soft.getContext('2d').drawImage(clean, 0, 0, 90, 120);
  const blurred = make(900, 1200); blurred.getContext('2d').drawImage(soft, 0, 0, 900, 1200);
  out.blurry = [cd.isBlurry(clean), cd.isBlurry(blurred)];
  return out;
});
check('even light leaves the card untouched on white, gray and brown', light.untouched);
check('lamp falloff is evened out, dark art stays dark', light.falloff[0] > 50 && light.falloff[1] < 12, light.falloff.map(v => v.toFixed(1)).join(' → '));
check('a shadow edge across the card is evened out', light.shadow[0] > 60 && light.shadow[1] < 16, light.shadow.map(v => v.toFixed(1)).join(' → '));
check('bluish light on white paper is corrected', light.tint[0] > 20 && light.tint[1] < 15, light.tint.map(v => v.toFixed(1)).join(' → '));
check('something dark next to the card is not read as light', light.object < 6, light.object.toFixed(1));
check('two photos: glare is filled in', light.merge[0] > 25 && light.merge[1] !== null && light.merge[1] < 12, JSON.stringify(light.merge));
check('two photos: an upside-down second photo still works', light.flipped !== null && light.flipped < 12, String(light.flipped));
check('two photos: a different card is refused', light.stranger === null);
check('warnings: none on a good photo, glare named by place, deep shadow named', light.warnPlain.length === 0 && light.warnGlare.length === 1 && /^Glare .*bottom right/.test(light.warnGlare[0]) && /bottom.*much darker/.test(light.warnDark.join()), JSON.stringify([light.warnPlain, light.warnGlare, light.warnDark]));
check('blur check: sharp passes, blurred fails', light.blurry[0] === false && light.blurry[1] === true, JSON.stringify(light.blurry));

// The upright test pattern measures like the sideways one, also when photographed turned.
const upright = await page.evaluate(() => {
  const cd = window.__cardDisplay, pattern = cd.buildTestPattern(true), g = pattern.getContext('2d'), id = g.getImageData(0, 0, 300, 400), d = id.data;
  const frame = [0, 199 * 300, 150, 200 * 300 + 299].every(i => d[i * 4] === 255 && d[i * 4 + 1] === 0);
  const panel = { '0,0,0': [52, 46, 43], '255,255,255': [172, 167, 155], '255,0,0': [140, 45, 38], '255,255,0': [186, 140, 50] };
  for (let p = 0; p < d.length; p += 4) { const q = panel[`${d[p]},${d[p + 1]},${d[p + 2]}`]; d[p] = q[0]; d[p + 1] = q[1]; d[p + 2] = q[2]; }
  const shown = document.createElement('canvas'); shown.width = 300; shown.height = 400; shown.getContext('2d').putImageData(id, 0, 0);
  const photo = document.createElement('canvas'); photo.width = 1000; photo.height = 800;
  const h = photo.getContext('2d'); h.translate(900, 100); h.rotate(Math.PI / 2); h.drawImage(shown, 0, 0, 600, 800);
  return { frame, inks: cd.measureInks(photo, [[900, 100], [900, 700], [100, 700], [100, 100]]) };
});
check('upright pattern has a red frame and measures the same inks', upright.frame && Math.abs(upright.inks.red[0] - 0.602) < 0.02 && Math.abs(upright.inks.yellow[1] - 0.654) < 0.02, JSON.stringify(upright.inks));

// Crop safety: black-framed cards on dark tables. Invented faces only.
await page.evaluate(() => {
  const S = window.__scenes;
  // Tall art, a type line, and a power/toughness box that hangs below it.
  S.tokenCard = () => {
    const c = document.createElement('canvas'); c.width = 700; c.height = 980;
    const g = c.getContext('2d');
    g.fillStyle = '#0c0c0c'; g.fillRect(0, 0, 700, 980);
    g.fillStyle = '#d6d8ce'; g.fillRect(34, 38, 632, 54); g.fillRect(34, 816, 632, 54); g.fillRect(556, 878, 114, 52);
    g.fillStyle = '#9db4c8'; g.fillRect(36, 98, 628, 712);
    g.fillStyle = '#5d7a4a'; g.fillRect(36, 600, 628, 210);
    g.fillStyle = '#111'; g.font = 'bold 34px Arial'; g.fillText('Test Token', 270, 78); g.fillText('Test Type Line', 52, 855); g.fillText('/', 590, 916);
    return c;
  };
  // A light art band between two dark panels: the band alone looks like a landscape card.
  S.bandCard = () => {
    const c = document.createElement('canvas'); c.width = 700; c.height = 980;
    const g = c.getContext('2d');
    g.fillStyle = '#17171b'; g.fillRect(0, 0, 700, 980);
    g.fillStyle = '#c9b39a'; g.fillRect(0, 120, 700, 500);
    g.fillStyle = '#eee'; g.font = 'bold 40px Arial'; g.fillText('Test Card', 40, 75);
    g.font = '30px Arial'; for (let i = 0; i < 6; i++) g.fillText('Synthetic rules text for the crop test.', 40, 700 + i * 40);
    return c;
  };
  // The card on a plain table, turned by degrees. Returns the photo and the true corners.
  S.onTable = (card, color, degrees) => {
    const c = document.createElement('canvas'); c.width = 1200; c.height = 1600;
    const g = c.getContext('2d'), a = degrees * Math.PI / 180;
    g.fillStyle = color; g.fillRect(0, 0, 1200, 1600);
    g.translate(600, 800); g.rotate(a); g.drawImage(card, -350, -490);
    const corners = [[-350, -490], [350, -490], [350, 490], [-350, 490]].map(([x, y]) => [600 + x * Math.cos(a) - y * Math.sin(a), 800 + x * Math.sin(a) + y * Math.cos(a)]);
    return { photo: c, corners };
  };
});

// Black border on a patterned table: wood grain, lamp light, a shadow. Invented faces only.
const wood = await page.evaluate(() => {
  const cd = window.__cardDisplay, S = window.__scenes;
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  // Brown boards with dark streaks and two gaps between boards.
  S.woodTable = () => {
    const c = document.createElement('canvas'); c.width = 1200; c.height = 1600;
    const g = c.getContext('2d');
    g.fillStyle = '#b06a2a'; g.fillRect(0, 0, 1200, 1600);
    for (let i = 0; i < 2600; i++) {
      g.fillStyle = ['#7a4014', '#4a260c', '#dc9440', '#2a170a'][Math.floor(random() * 4)];
      g.fillRect(random() * 1300 - 100, random() * 1600, 60 + random() * 300, 3 + random() * 12);
    }
    g.fillStyle = '#1c120a'; g.fillRect(0, 175, 1200, 9); g.fillRect(0, 1390, 1200, 11);
    return c;
  };
  // Lamp at the upper left, shadow over the bottom, like a phone held over a card.
  S.lampAndShadow = c => {
    const g = c.getContext('2d'), id = g.getImageData(0, 0, c.width, c.height), d = id.data;
    for (let y = 0, p = 0; y < c.height; y++) for (let x = 0; x < c.width; x++, p += 4) {
      const u = x / c.width, v = y / c.height, l = (1.15 - 0.3 * v) * (1 - 0.55 / (1 + Math.exp(-(v - 0.72) / 0.05))), shine = 55 * Math.exp(-((u - 0.3) ** 2 + (v - 0.3) ** 2) * 9);
      for (let k = 0; k < 3; k++) d[p + k] = d[p + k] * l + shine;
    }
    g.putImageData(id, 0, 0);
    return c;
  };
  S.onWood = (card, degrees) => {
    const c = S.woodTable(), g = c.getContext('2d'), a = degrees * Math.PI / 180;
    g.save(); g.translate(600, 800); g.rotate(a); g.drawImage(card, -350, -490); g.restore();
    return { photo: c, corners: [[-350, -490], [350, -490], [350, 490], [-350, 490]].map(([x, y]) => [600 + x * Math.cos(a) - y * Math.sin(a), 800 + x * Math.sin(a) + y * Math.cos(a)]) };
  };
  const off = (s, lit) => {
    const q = cd.findCardQuad(lit ? S.lampAndShadow(s.photo) : s.photo);
    return q && q.sure ? Math.max(...q.corners.map((c, i) => Math.hypot(c[0] - s.corners[i][0], c[1] - s.corners[i][1]))) : null;
  };
  // A light-bordered card whose dark art box has a card's proportions, sideways.
  const light = document.createElement('canvas'); light.width = 700; light.height = 980;
  const g = light.getContext('2d');
  g.fillStyle = '#efece4'; g.fillRect(0, 0, 700, 980); g.fillStyle = '#1d1f22'; g.fillRect(40, 110, 620, 444);
  g.fillStyle = '#111'; g.font = '30px Arial'; for (let i = 0; i < 8; i++) g.fillText('Synthetic rules text line ' + i, 50, 620 + i * 42);
  const art = cd.findCardQuad(S.onWood(light, 2).photo);
  const empty = cd.findCardQuad(S.lampAndShadow(S.woodTable()));
  const dark = cd.findCardQuad(S.onTable(S.tokenCard(), '#0d0d0f', 3).photo);
  return { plain: off(S.onWood(S.tokenCard(), -4)), lit: off(S.onWood(S.tokenCard(), 3), true), card: off(S.onWood(S.card(true), 5), true), art: art && art.sure ? art.landscape : null, empty: !!(empty && empty.sure), dark: !!(dark && dark.sure) };
});
const near = v => v !== null && v < 16;
check('black-bordered card on wood is found', near(wood.plain), String(wood.plain));
check('black-bordered card on wood under a lamp and a shadow is found', near(wood.lit) && near(wood.card), JSON.stringify([wood.lit, wood.card]));
check('dark art inside a light border is not taken for the card', wood.art !== true, String(wood.art));
check('an empty wooden table is not a card', !wood.empty);
check('black border on a black table is left to the corner handles', !wood.dark);
const safety = await page.evaluate(() => {
  const cd = window.__cardDisplay, S = window.__scenes;
  const worst = (found, truth) => Math.max(...found.corners.map((p, i) => Math.hypot(p[0] - truth[i][0], p[1] - truth[i][1]))) / 980;
  const dark = [0, 4, -9].map(deg => { const s = S.onTable(S.tokenCard(), '#2a2a2e', deg), f = cd.findCardQuad(s.photo); return f && f.sure ? worst(f, s.corners) : 1; });
  // Frame and table are the same black, so the true edge cannot be seen.
  const hidden = [0, 4, -9].map(deg => cd.detectCard(S.onTable(S.tokenCard(), '#0c0c0c', deg).photo) === null);
  const band = [0, 4].map(deg => { const f = cd.findCardQuad(S.onTable(S.bandCard(), '#26262a', deg).photo); return !(f && f.sure && f.landscape); });
  const s = S.onTable(S.tokenCard(), '#2a2a2e', 4), card = cd.straightenCard(s.photo, s.corners);
  const out = cd.preparePhoto(s.photo, { card, trim: false });
  const crossed = cd.straightenCard(s.photo, [s.corners[2], s.corners[1], s.corners[0], s.corners[3]]);
  return { dark, hidden, band, manual: [card.width, card.height, out.width, out.height], crossed: crossed === null };
});
check('black-framed card on a dark table: corners within 1.5%', safety.dark.every(v => v <= 0.015), JSON.stringify(safety.dark.map(v => +v.toFixed(4))));
check('no slanted guess when the frame cannot be told from the table', safety.hidden.every(Boolean), JSON.stringify(safety.hidden));
check('an art band is never taken for a sideways card', safety.band.every(Boolean), JSON.stringify(safety.band));
check('marked corners give a 900×1200 card and a 300×400 image', safety.manual.join() === '900,1200,300,400', safety.manual.join());
check('crossed corners are refused', safety.crossed);

// Tilted cards, cards partly in shadow, glare on a black border, clean text boxes. Invented faces only.
const tilt = await page.evaluate(() => {
  const cd = window.__cardDisplay, S = window.__scenes;
  // Lay a flat picture on the wooden table with its corners at q (true perspective).
  S.leaning = (pic, q) => {
    const c = S.woodTable(), g = c.getContext('2d'), id = g.getImageData(0, 0, 1200, 1600), d = id.data;
    const w = pic.width, h = pic.height, src = pic.getContext('2d').getImageData(0, 0, w, h).data;
    const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
    const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2, sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3, det = dx1 * dy2 - dx2 * dy1;
    const k = (sx * dy2 - dx2 * sy) / det, l = (dx1 * sy - sx * dy1) / det;
    const m = [x1 - x0 + k * x1, x3 - x0 + l * x3, x0, y1 - y0 + k * y1, y3 - y0 + l * y3, y0, k, l, 1];
    const inv = [m[4] * m[8] - m[5] * m[7], m[2] * m[7] - m[1] * m[8], m[1] * m[5] - m[2] * m[4], m[5] * m[6] - m[3] * m[8], m[0] * m[8] - m[2] * m[6], m[2] * m[3] - m[0] * m[5], m[3] * m[7] - m[4] * m[6], m[1] * m[6] - m[0] * m[7], m[0] * m[4] - m[1] * m[3]];
    for (let y = 0, p = 0; y < 1600; y++) for (let x = 0; x < 1200; x++, p += 4) {
      const z = inv[6] * x + inv[7] * y + inv[8], u = (inv[0] * x + inv[1] * y + inv[2]) / z, v = (inv[3] * x + inv[4] * y + inv[5]) / z;
      if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
      const s = (Math.floor(v * h) * w + Math.floor(u * w)) * 4;
      for (let j = 0; j < 3; j++) d[p + j] = src[s + j];
    }
    g.putImageData(id, 0, 0);
    return c;
  };
  // A phone over a flat w × h mm shape, leaning by a degrees to one side.
  const seen = (w, h, a) => {
    const f = 1200, far = 140, t = a * Math.PI / 180;
    return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => { const x = i * w / 2, y = j * h / 2, z = far + x * Math.sin(t); return [600 + f * x * Math.cos(t) / z, 800 + f * y / z]; });
  };
  const off = (photo, q) => { const f = cd.findCardQuad(photo); return f && f.sure ? Math.max(...f.corners.map((p, i) => Math.hypot(p[0] - q[i][0], p[1] - q[i][1]))) : null; };
  const shade = c => { // the lower left of the photo in deep shadow
    const g = c.getContext('2d'), id = g.getImageData(0, 0, 1200, 1600), d = id.data;
    for (let y = 0, p = 0; y < 1600; y++) for (let x = 0; x < 1200; x++, p += 4) { const m = 1 - 0.92 / ((1 + Math.exp((x - 420) / 20)) * (1 + Math.exp((1050 - y) / 20))); for (let j = 0; j < 3; j++) d[p + j] *= m; }
    g.putImageData(id, 0, 0);
    return c;
  };
  const card = S.tokenCard(), q = seen(63, 88, 32), r = seen(63, 88, -30), slab = document.createElement('canvas');
  slab.width = 500; slab.height = 1000;
  const g = slab.getContext('2d'); g.fillStyle = '#0c0c0e'; g.fillRect(0, 0, 500, 1000); g.fillStyle = '#c8ccd2'; g.fillRect(24, 50, 452, 900);
  const s = seen(60, 120, 30), phone = cd.findCardQuad(S.leaning(slab, s));
  return { tilted: [off(S.leaning(card, q), q), off(S.leaning(card, r), r)], shaded: off(shade(S.leaning(card, r)), r), phone: !!(phone && phone.sure) };
});
const close = v => v !== null && v < 20;
check('a tilted card is found', tilt.tilted.every(close), JSON.stringify(tilt.tilted));
check('a tilted card with one corner in deep shadow is found', close(tilt.shaded), String(tilt.shaded));
check('a tilted phone-shaped object is not taken for a card', !tilt.phone);
const veil = await page.evaluate(() => {
  const cd = window.__cardDisplay, make = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
  const face = border => {
    const c = make(900, 1200), g = c.getContext('2d');
    g.fillStyle = border; g.fillRect(0, 0, 900, 1200);
    g.fillStyle = '#e6e3da'; g.fillRect(45, 45, 810, 80); g.fillRect(45, 740, 810, 400);
    g.fillStyle = '#23402c'; g.fillRect(45, 135, 810, 595);
    g.fillStyle = '#a03a22'; g.fillRect(120, 260, 260, 300); g.fillStyle = '#101418'; g.fillRect(480, 200, 300, 420);
    g.fillStyle = '#141414'; g.font = '600 44px Arial'; g.fillText('Invented Keeper', 70, 102); g.font = '34px Arial';
    for (let i = 0; i < 5; i++) g.fillText('Synthetic rules text for this check, line ' + (i + 1), 70, 820 + i * 62);
    return c;
  };
  const glare = c => {
    const o = make(900, 1200), g = o.getContext('2d'); g.drawImage(c, 0, 0);
    const id = g.getImageData(0, 0, 900, 1200), d = id.data;
    for (let y = 0, p = 0; y < 1200; y++) for (let x = 0; x < 900; x++, p += 4) { const a = 120 * Math.exp(-(((x - 60) / 420) ** 2) - (((y - 420) / 420) ** 2)); for (let j = 0; j < 3; j++) d[p + j] += a; }
    g.putImageData(id, 0, 0);
    return o;
  };
  const mean = (c, x, y, w, h) => { const d = c.getContext('2d').getImageData(x, y, w, h).data; let a = 0; for (let p = 0; p < d.length; p += 4) a += (d[p] + d[p + 1] + d[p + 2]) / 3; return a / (d.length / 4); };
  const clean = face('#0b0b0c'), washed = glare(clean), spot = [60, 300, 50, 200];
  const lifted = cd.evenLight(washed, null), plain = face('#e9e7e0');
  // Panel size: a shaded, noisy text box, and the same shading over art without print.
  const small = make(300, 400), s = small.getContext('2d'); s.drawImage(clean, 0, 0, 300, 400);
  const id = s.getImageData(0, 0, 300, 400), d = id.data;
  let seed = 5; const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let y = 0, p = 0; y < 400; y++) for (let x = 0; x < 300; x++, p += 4) { const m = 1 - 0.35 * x / 300; for (let j = 0; j < 3; j++) d[p + j] = d[p + j] * m + (random() - 0.5) * 14; }
  const before = d.slice(), boxes = cd.cleanPaper(id);
  let stray = 0, art = 0;
  for (let y = 360; y < 376; y++) for (let x = 24; x < 276; x++) if (d[(y * 300 + x) * 4] < 120) stray++;
  for (let y = 60; y < 230; y++) for (let x = 20; x < 280; x++) if (d[(y * 300 + x) * 4] !== before[(y * 300 + x) * 4]) art++;
  return { before: mean(washed, ...spot) - mean(clean, ...spot), after: mean(lifted, ...spot) - mean(clean, ...spot), same: cd.evenLight(clean, null) === clean && cd.evenLight(plain, null) === plain, boxes: boxes.length, stray, art };
});
check('glare over a black-bordered card is reduced by almost half', veil.before > 60 && veil.after > -10 && veil.after < 0.6 * veil.before, `${veil.before.toFixed(1)} → ${veil.after.toFixed(1)}`);
check('a card without glare, or without a black border, is left alone', veil.same);
check('a shaded text box becomes clean paper, art is untouched', veil.boxes >= 1 && veil.stray === 0 && veil.art === 0, JSON.stringify([veil.boxes, veil.stray, veil.art]));

// Live OCR with the vendored Tesseract files on a rendered card-like image.
const ocrResult = await page.evaluate(async () => {
  const cd = window.__cardDisplay;
  const c = document.createElement('canvas'); c.width = 900; c.height = 1200;
  const g = c.getContext('2d');
  g.fillStyle = '#f4efe2'; g.fillRect(0, 0, 900, 1200);
  g.fillStyle = '#000';
  g.font = 'bold 52px Arial'; g.fillText('Ember Courier', 60, 110);
  g.fillStyle = '#9a8f78'; g.fillRect(60, 160, 780, 520);
  g.fillStyle = '#000';
  g.font = '40px Arial'; g.fillText('Creature - Goblin Scout', 60, 760);
  g.font = '36px Arial'; g.fillText('Haste', 60, 850);
  g.fillText('Whenever Ember Courier attacks,', 60, 910);
  g.fillText('reveal the top card.', 60, 960);
  g.font = 'bold 40px Arial'; g.fillText('2/2', 760, 1140);
  const started = Date.now();
  try {
    const parsed = await cd.ocr.read(cd.prepareForOcr(c));
    return { ok: true, ms: Date.now() - started, parsed, state: cd.ocr.state };
  } catch (e) { return { ok: false, error: String(e && e.message || e), state: cd.ocr.state }; }
});
const ptParse = await page.evaluate(() => {
  const p = window.__cardDisplay.parseOcrText;
  return {
    lenient: p('Ember Courier\nCreature - Goblin Scout\nHaste\n212'),
    strict: p('Ember Courier\nCreature - Goblin Scout\nHaste\n3/3'),
    double: p('Stone Colossus\nArtifact Creature - Golem\nTrample\n10110'),
    damage: p('Spark Thrower\nCreature - Goblin\nTap: deal\n212 damage\nto any target.'),
    none: p('Swift Courier\nCreature - Goblin Scout\nHaste'),
  };
});
check('P/T parse: "212" on the last line is 2/2', ptParse.lenient.pt === '2/2' && ptParse.lenient.rulesText === 'Haste', JSON.stringify(ptParse.lenient));
check('P/T parse: "3/3"', ptParse.strict.pt === '3/3' && ptParse.strict.rulesText === 'Haste', JSON.stringify(ptParse.strict));
check('P/T parse: "10110" is 10/10', ptParse.double.pt === '10/10' && ptParse.double.rulesText === 'Trample', JSON.stringify(ptParse.double));
check('P/T parse: "212 damage" mid-text stays text', ptParse.damage.pt === '' && ptParse.damage.rulesText.includes('212 damage'), JSON.stringify(ptParse.damage));
check('P/T parse: last line "Haste" gives no pt', ptParse.none.pt === '' && ptParse.none.rulesText === 'Haste', JSON.stringify(ptParse.none));

// Corner pass: single-line OCR of the straightened card's bottom-right corner.
const corner = await page.evaluate(async () => {
  const cd = window.__cardDisplay, S = window.__scenes;
  const card = cd.detectCard(S.scene(S.card(true, { pt: '2/2' })));
  if (!card) return { found: false };
  const started = performance.now();
  const pt = await cd.ocr.readCorner(cd.prepareCorner(card));
  const ms = Math.round(performance.now() - started);
  const full = await cd.ocr.read(cd.prepareForOcr(card), null, cd.prepareCorner(card));
  return { found: true, pt, ms, fullPt: full.pt, cornerMs: full.cornerMs };
});
check('corner pass reads the P/T', corner.found && corner.pt === '2/2' && corner.fullPt === '2/2', JSON.stringify(corner));
check('corner pass adds well under a second', corner.found && corner.ms < 1000 && corner.cornerMs < 1000, `${corner.ms} ms alone, ${corner.cornerMs} ms after the main pass`);

check('live OCR runs from vendored files', ocrResult.ok, ocrResult.ok ? `${ocrResult.ms} ms` : ocrResult.error);
if (ocrResult.ok) {
  check('live OCR finds the card name', /ember courier/i.test(ocrResult.parsed.name), JSON.stringify(ocrResult.parsed.name));
  check('live OCR finds the type line', /creature/i.test(ocrResult.parsed.typeLine), JSON.stringify(ocrResult.parsed.typeLine));
  check('live OCR drops the P/T line', !/2\s*\/\s*2/.test(ocrResult.parsed.rulesText), JSON.stringify(ocrResult.parsed.rulesText));
}

// UI flow: MTG → scan → camera screen (no camera in headless) → choose a photo → review → confirm → final → library.
await page.click('[data-game="mtg"]');
await page.waitForSelector('#screen-library:not([hidden])');
const photoPng = await page.evaluate(async () => {
  const c = document.createElement('canvas'); c.width = 900; c.height = 1200;
  const g = c.getContext('2d'); g.fillStyle = '#e0d6b8'; g.fillRect(0, 0, 900, 1200);
  g.fillStyle = '#b71c1c'; g.fillRect(60, 60, 780, 500); g.fillStyle = '#000'; g.font = 'bold 60px Arial'; g.fillText('Elf Warrior', 80, 700);
  g.font = '34px Arial'; g.fillText('Creature - Elf Warrior', 80, 800);
  const b = await new Promise(r => c.toBlob(r, 'image/png'));
  return Array.from(new Uint8Array(await b.arrayBuffer()));
});
const photoPath = resolve(outDir, 'photo.png');
await writeFile(photoPath, Buffer.from(photoPng));
await page.click('#btn-scan');
await page.waitForSelector('#sheet:not([hidden])');
await page.click('#btn-sheet-continue');
await page.waitForSelector('#screen-camera:not([hidden])');
await page.setInputFiles('#file-library', photoPath);
await page.waitForSelector('#screen-review:not([hidden])', { timeout: 15000 });
await page.waitForFunction(() => /Text read|No text|not available/.test(document.getElementById('ocr-label').textContent), null, { timeout: 60000 });
const reviewState = await page.evaluate(() => ({ name: document.getElementById('f-name').value, type: document.getElementById('f-type').value, label: document.getElementById('ocr-label').textContent }));
check('review screen OCR prefilled the name', /elf warrior/i.test(reviewState.name), JSON.stringify(reviewState));
const cropState = () => page.evaluate(() => ({ pressed: document.querySelector('[data-crop][aria-pressed="true"]').dataset.crop, autoDisabled: document.getElementById('btn-crop-auto').disabled, editor: !document.getElementById('corner-editor').hidden, save: !document.getElementById('btn-confirm').disabled, note: document.getElementById('crop-note').textContent }));
const unmarked = await cropState();
check('no card edge: the corner handles open and saving waits', unmarked.pressed === 'manual' && unmarked.autoDisabled && unmarked.editor && !unmarked.save, JSON.stringify(unmarked));
await page.click('#btn-corner-ok');
const accepted = await cropState();
check('accepting the corners allows saving', accepted.save && await page.isHidden('#btn-corner-ok'), JSON.stringify(accepted));
await page.click('#btn-crop-full');
const whole = await cropState();
check('Full frame keeps the whole photo and says so', whole.pressed === 'full' && whole.save && /whole photo/.test(whole.note), JSON.stringify(whole));
await page.screenshot({ path: resolve(outDir, 'review.png'), fullPage: true });
await page.fill('#f-name', 'Elf Warrior');
await page.click('#btn-confirm');
await page.waitForSelector('#screen-final:not([hidden])', { timeout: 10000 });
const finalState = await page.evaluate(() => ({ title: document.getElementById('title').textContent, shareHidden: document.getElementById('btn-share').hidden, img: document.getElementById('final-img').src.slice(0, 14) }));
check('final screen shows the saved card', finalState.title === 'Elf Warrior' && finalState.img === 'data:image/png');
await page.screenshot({ path: resolve(outDir, 'final.png'), fullPage: true });
await page.click('#btn-final-back');
await page.waitForSelector('#screen-library:not([hidden])');
await page.waitForTimeout(300);
check('library lists the saved card', (await page.locator('#list .row').count()) === 1);

// Crop toggle: a photo with a detectable card opens on Auto; Full frame redraws the preview.
const scenePng = await page.evaluate(async () => {
  const c = window.__scenes.scene(window.__scenes.card(true));
  const b = await new Promise(r => c.toBlob(r, 'image/png'));
  return Array.from(new Uint8Array(await b.arrayBuffer()));
});
const scenePath = resolve(outDir, 'scene.png');
await writeFile(scenePath, Buffer.from(scenePng));
await page.click('#btn-scan');
await page.click('#btn-sheet-continue');
await page.waitForSelector('#screen-camera:not([hidden])');
await page.setInputFiles('#file-library', scenePath);
await page.waitForSelector('#screen-review:not([hidden])', { timeout: 15000 });
const previewSig = () => page.evaluate(() => { const d = document.getElementById('review-canvas').getContext('2d').getImageData(0, 0, 300, 400).data; let s = 0; for (let i = 0; i < d.length; i += 4) s = (s * 31 + d[i] + d[i + 1] * 7 + d[i + 2] * 13) % 1000000007; return s; });
const autoState = await page.evaluate(() => ({ auto: document.getElementById('btn-crop-auto').getAttribute('aria-pressed'), note: document.getElementById('crop-note').textContent }));
const autoSig = await previewSig();
await page.screenshot({ path: resolve(outDir, 'review-auto.png'), fullPage: true });
await page.click('#btn-crop-full');
const fullSig = await previewSig();
const toggled = await page.evaluate(() => document.getElementById('btn-crop-full').getAttribute('aria-pressed'));
check('card found: review defaults to Auto', autoState.auto === 'true' && /found/i.test(autoState.note), JSON.stringify(autoState));
check('Crop toggle redraws the preview', toggled === 'true' && autoSig !== fullSig);
await page.click('#btn-back');
await page.waitForSelector('#screen-library:not([hidden])');
// Corner editor: drag a handle, nudge it with a key, cross the corners, save.
const openScene = async p => {
  await p.click('#btn-scan');
  await p.click('#btn-sheet-continue');
  await p.waitForSelector('#screen-camera:not([hidden])');
  const [chooser] = await Promise.all([p.waitForEvent('filechooser'), p.click('#btn-choose')]); // clears the input, so the same photo can be chosen again
  await chooser.setFiles(scenePath);
  await p.waitForSelector('#screen-review:not([hidden])', { timeout: 15000 });
  await p.click('#btn-crop-manual');
  await p.waitForSelector('#corner-editor:not([hidden])');
};
const handlePos = p => p.evaluate(() => [...document.querySelectorAll('.corner')].map(el => el.style.left + ' ' + el.style.top));
const handleCenter = async (p, i) => { const b = await p.locator('.corner').nth(i).boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
const loupeHidden = p => p.evaluate(() => document.getElementById('corner-loupe').hidden);
const confirmDisabled = p => p.evaluate(() => document.getElementById('btn-confirm').disabled);
const mouseDrag = async (i, dx, dy) => {
  await page.locator('.corner').nth(i).scrollIntoViewIfNeeded();
  const [x, y] = await handleCenter(page, i);
  await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + dx, y + dy, { steps: 5 });
  const during = await loupeHidden(page);
  await page.mouse.up();
  return during;
};
await openScene(page);
await page.screenshot({ path: resolve(outDir, 'corners.png'), fullPage: true });
const cornersBefore = await handlePos(page), cornersSig = await previewSig();
const loupeDuring = await mouseDrag(0, 30, 30);
const cornersAfter = await handlePos(page);
check('corner drag redraws the preview', cornersSig !== await previewSig() && cornersAfter[0] !== cornersBefore[0]);
check('corner drag leaves the other three handles alone', same(cornersAfter.slice(1), cornersBefore.slice(1)), JSON.stringify(cornersAfter));
check('magnifier shows during a drag and hides on release', !loupeDuring && await loupeHidden(page));
await page.locator('.corner').nth(0).press('ArrowRight');
const cornersNudged = await handlePos(page);
check('an arrow key moves a handle', cornersNudged[0] !== cornersAfter[0] && same(cornersNudged.slice(1), cornersAfter.slice(1)));
const span = await page.evaluate(() => { const [a, , c] = [...document.querySelectorAll('.corner')].map(el => el.getBoundingClientRect()); return [c.x - a.x, c.y - a.y]; });
await mouseDrag(0, span[0] + 50, span[1] + 50);
const crossedDisabled = await confirmDisabled(page);
await page.click('#btn-crop-full');
check('crossed corners disable Confirm; Full frame enables it again', crossedDisabled && !(await confirmDisabled(page)));
await page.click('#btn-crop-manual');
await mouseDrag(0, -span[0] - 50, -span[1] - 50);
await page.fill('#f-name', 'Manual Crop');
await page.click('#btn-confirm');
await page.waitForSelector('#screen-final:not([hidden])', { timeout: 10000 });
const manualFinal = await page.evaluate(() => ({ title: document.getElementById('title').textContent, photo: document.getElementById('corner-photo').width }));
check('a manual crop saves and opens the final screen', manualFinal.title === 'Manual Crop', JSON.stringify(manualFinal));
check('the editor drops its copy of the photo when the review ends', manualFinal.photo === 0);
await page.click('#btn-final-back');
await page.waitForSelector('#screen-library:not([hidden])');

// The same drag by touch. A swipe on the photo itself scrolls the page (so the
// gesture is real); a drag on a handle must not.
const touchContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
const touchPage = await touchContext.newPage();
touchPage.on('pageerror', e => errors.push('touch pageerror: ' + e.message));
await touchPage.goto(base);
await touchPage.waitForFunction(() => window.__cardDisplay);
await touchPage.click('[data-game="mtg"]');
await openScene(touchPage);
const cdp = await touchContext.newCDPSession(touchPage);
const touchDrag = async (x, y, dx, dy) => {
  const send = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
  await send('touchStart', [{ x, y }]);
  for (let s = 1; s <= 8; s++) { await send('touchMove', [{ x: x + dx * s / 8, y: y + dy * s / 8 }]); await touchPage.waitForTimeout(16); }
  await send('touchEnd', []);
  await touchPage.waitForTimeout(200);
};
const scrollY = () => touchPage.evaluate(() => window.scrollY);
await touchPage.evaluate(() => document.querySelector('.corner-stage').scrollIntoView({ block: 'center' }));
await touchPage.waitForTimeout(200);
await touchPage.screenshot({ path: resolve(outDir, 'corners-touch.png') });
const touchBefore = await handlePos(touchPage), scrollBefore = await scrollY();
const [hx, hy] = await handleCenter(touchPage, 0);
await touchDrag(hx, hy, 20, -60);
const touchAfter = await handlePos(touchPage), scrollAfter = await scrollY();
const stageBox = await touchPage.locator('#corner-photo').boundingBox();
await touchDrag(stageBox.x + stageBox.width / 2, stageBox.y + stageBox.height / 2, 0, -60);
const scrollSwipe = await scrollY();
check('touch: dragging a handle moves it and does not scroll the page', touchAfter[0] !== touchBefore[0] && same(touchAfter.slice(1), touchBefore.slice(1)) && scrollAfter === scrollBefore && scrollSwipe !== scrollAfter, JSON.stringify({ scrollBefore, scrollAfter, scrollSwipe }));
// Every handle, pushed past the photo's edge, stops at the edge and can still be grabbed.
const reachable = [];
for (const [i, dx, dy] of [[0, -400, -600], [1, 400, -600], [2, 400, 600], [3, -400, 600]]) {
  await touchPage.locator('.corner').nth(i).evaluate(el => el.scrollIntoView({ block: 'center' }));
  await touchPage.waitForTimeout(100);
  const [x, y] = await handleCenter(touchPage, i);
  await touchDrag(x, y, dx, dy);
  reachable.push(await touchPage.locator('.corner').nth(i).evaluate(el => {
    el.scrollIntoView({ block: 'center' });
    const b = el.getBoundingClientRect(), hit = (px, py) => document.elementFromPoint(px, py) === el;
    return hit(b.x + b.width / 2, b.y + b.height / 2) && hit(b.x + 2, b.y + b.height / 2) && hit(b.right - 2, b.y + b.height / 2);
  }));
}
const edgePos = await handlePos(touchPage);
check('touch: handles stay reachable at the photo\'s edges', reachable.every(Boolean) && same(edgePos, ['0% 0%', '100% 0%', '100% 100%', '0% 100%']), JSON.stringify([reachable, edgePos]));
await touchPage.evaluate(() => document.querySelector('.corner-stage').scrollIntoView({ block: 'center' }));
await touchPage.screenshot({ path: resolve(outDir, 'corners-touch-edges.png') });
// No card found, at the height a phone browser leaves free: the review opens
// with the whole photo on screen, so every handle shows wherever it sits.
await touchPage.setViewportSize({ width: 390, height: 664 });
await touchPage.click('#btn-back');
await touchPage.waitForSelector('#screen-library:not([hidden])');
await touchPage.click('#btn-scan');
await touchPage.click('#btn-sheet-continue');
await touchPage.waitForSelector('#screen-camera:not([hidden])');
await touchPage.setInputFiles('#file-library', photoPath);
await touchPage.waitForSelector('#corner-editor:not([hidden])', { timeout: 15000 });
await touchPage.waitForTimeout(300);
const opened = await touchPage.evaluate(() => {
  const bar = document.querySelector('.topbar').getBoundingClientRect().bottom, photo = document.getElementById('corner-photo').getBoundingClientRect();
  const shown = [...document.querySelectorAll('.corner')].map(el => { const b = el.getBoundingClientRect(); return b.top >= bar && b.bottom <= innerHeight && document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) === el; });
  return { shown, photo: [Math.round(photo.top), Math.round(photo.bottom)], room: [Math.round(bar), innerHeight] };
});
check('no card found: the review opens with all four handles on a phone screen', opened.shown.length === 4 && opened.shown.every(Boolean) && opened.photo[0] - 22 >= opened.room[0] && opened.photo[1] + 22 <= opened.room[1], JSON.stringify(opened));
const okButton = await touchPage.evaluate(() => { const b = document.getElementById('btn-corner-ok').getBoundingClientRect(), n = document.getElementById('crop-note').getBoundingClientRect(), bar = document.querySelector('.topbar').getBoundingClientRect().bottom; return { note: [Math.round(n.top), Math.round(n.bottom)], button: [Math.round(b.top), Math.round(b.bottom)], room: [Math.round(bar), innerHeight] }; });
check('no card found: the note and The corners are right show fully too', okButton.note[0] >= okButton.room[0] && okButton.button[0] > okButton.note[1] && okButton.button[1] <= okButton.room[1], JSON.stringify(okButton));
await touchPage.screenshot({ path: resolve(outDir, 'corners-opened.png') });
await touchContext.close();

// Copy card from two photos: scan the copier, scan the target, review, save.
const cardPng = async lines => page.evaluate(async lines => {
  const c = document.createElement('canvas'); c.width = 900; c.height = 1200;
  const g = c.getContext('2d'); g.fillStyle = '#f4efe2'; g.fillRect(0, 0, 900, 1200); g.fillStyle = '#000';
  for (const [text, font, x, y] of lines) { g.font = font; g.fillText(text, x, y); }
  const b = await new Promise(r => c.toBlob(r, 'image/png'));
  return Array.from(new Uint8Array(await b.arrayBuffer()));
}, lines);
const copierPath = resolve(outDir, 'copier.png'), targetPath = resolve(outDir, 'target.png');
await writeFile(copierPath, Buffer.from(await cardPng([['Glass Mimic', 'bold 52px Arial', 60, 110], ['Creature - Shapeshifter', '40px Arial', 60, 760], ['Enter as a copy of a creature,', '36px Arial', 60, 850], ['except it has haste.', '36px Arial', 60, 910]])));
await writeFile(targetPath, Buffer.from(await cardPng([['Ember Courier', 'bold 52px Arial', 60, 110], ['Creature - Goblin Scout', '40px Arial', 60, 760], ['Whenever Ember Courier attacks,', '36px Arial', 60, 850], ['draw a card.', '36px Arial', 60, 910], ['2/2', 'bold 40px Arial', 760, 1140]])));
const scanCopyStep = async path => {
  await page.click('#btn-cs-scan');
  await page.click('#btn-sheet-continue');
  await page.waitForSelector('#screen-camera:not([hidden])');
  await page.setInputFiles('#file-library', path);
  await page.waitForSelector('#screen-copystep:not([hidden])', { timeout: 15000 });
  await page.waitForFunction(() => /Text read|No text|not available/.test(document.getElementById('cs-ocr-label').textContent), null, { timeout: 60000 });
  return page.evaluate(() => ({ name: document.getElementById('cs-name').value, rules: document.getElementById('cs-rules').value, pt: document.getElementById('cs-pt').value }));
};
await page.click('#btn-copy');
await page.waitForSelector('#screen-copystep:not([hidden])');
const step1 = await scanCopyStep(copierPath);
check('copy step 1: OCR read the copying card', /glass mimic/i.test(step1.name), JSON.stringify(step1));
await page.fill('#cs-name', 'Glass Mimic');
await page.fill('#cs-rules', 'Enter as a copy of a creature, except it has haste.');
await page.click('#btn-cs-next');
const step2 = await scanCopyStep(targetPath);
check('copy step 2: OCR read the copied card and its P/T', /ember courier/i.test(step2.name) && step2.pt === '2/2', JSON.stringify(step2));
await page.fill('#cs-name', 'Ember Courier');
await page.fill('#cs-type', 'Creature — Goblin Scout');
await page.fill('#cs-rules', 'Whenever Ember Courier attacks, draw a card.');
await page.fill('#cs-pt', '2/2');
await page.click('#btn-cs-next');
await page.waitForSelector('#screen-copy:not([hidden])');
const copyReview = await page.evaluate(() => ({ name: document.getElementById('c-title').value, rules: document.getElementById('c-rules').value, pt: document.getElementById('c-pt').value, source: document.getElementById('c-source').value, target: document.getElementById('c-target').value }));
check('copy review shows the merged card', copyReview.name === 'Ember Courier' && copyReview.rules.endsWith('\nHaste') && copyReview.pt === '2/2' && copyReview.source === 'Glass Mimic' && copyReview.target === 'Ember Courier', JSON.stringify(copyReview));
await page.waitForTimeout(200);
await page.screenshot({ path: resolve(outDir, 'copy-review.png'), fullPage: true });
await page.click('#btn-copy-save');
await page.waitForSelector('#screen-final:not([hidden])', { timeout: 10000 });
const savedCopy = await page.evaluate(async () => {
  const cd = window.__cardDisplay;
  const rec = (await cd.repo.all('mtg')).find(r => r.isCopy);
  if (!rec) return null;
  const bmp = await createImageBitmap(new Blob([await cd.repo.imageBytes(rec)], { type: 'image/png' }));
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
  const g = c.getContext('2d'); g.drawImage(bmp, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data, set = new Set(cd.PALETTE.map(p => p.join(',')));
  let palette = true;
  for (let p = 0; p < d.length; p += 4) if (!set.has(`${d[p]},${d[p + 1]},${d[p + 2]}`) || d[p + 3] !== 255) { palette = false; break; }
  return { isCopy: rec.isCopy, sourceCardName: rec.sourceCardName, copiedCardName: rec.copiedCardName, pt: rec.pt, w: c.width, h: c.height, palette };
});
check('saved copy record has isCopy, sourceCardName, copiedCardName', !!savedCopy && savedCopy.isCopy === true && savedCopy.sourceCardName === 'Glass Mimic' && savedCopy.copiedCardName === 'Ember Courier', JSON.stringify(savedCopy));
check('saved copy image is 300×400 palette-only', !!savedCopy && savedCopy.w === 300 && savedCopy.h === 400 && savedCopy.palette);
const finalMeta = await page.evaluate(() => document.getElementById('final-meta').textContent);
check('final screen lists P/T and Copy of', /P\/T2\/2 \(|P\/T2\/2/.test(finalMeta) && /Copy ofEmber Courier/.test(finalMeta), JSON.stringify(finalMeta));
await page.screenshot({ path: resolve(outDir, 'copy-final.png'), fullPage: true });
await page.click('#btn-final-back');
await page.waitForSelector('#screen-library:not([hidden])');

// Library thumbnails are smooth 96×128 images; the final preview stays pixelated.
// Wait for the redrawn list (one row per saved card): the previous one, already loaded, can still be showing.
const savedCards = await page.evaluate(async () => (await window.__cardDisplay.repo.all('mtg')).length);
await page.waitForFunction(saved => { const t = [...document.querySelectorAll('#list .thumb')]; return t.length === saved && t.every(i => i.complete && i.naturalWidth > 0); }, savedCards, { timeout: 10000 });
const thumbState = await page.evaluate(() => {
  const t = document.querySelector('#list .thumb');
  return { w: t.naturalWidth, h: t.naturalHeight, rendering: getComputedStyle(t).imageRendering, count: document.querySelectorAll('#list .row').length };
});
check('library thumbnails are smooth 96×128', thumbState.w === 96 && thumbState.h === 128 && thumbState.rendering !== 'pixelated', JSON.stringify(thumbState));

// Upright is the default, whatever an older version saved; turning the image is remembered.
await page.evaluate(() => { localStorage.setItem('card_display.rotate', 'true'); localStorage.removeItem('card_display.direction'); });
await page.click('#list .row');
await page.waitForSelector('#screen-final:not([hidden])');
const rotateBefore = await page.evaluate(() => ({ checked: document.getElementById('f-rotate').checked, rendering: getComputedStyle(document.getElementById('final-img')).imageRendering }));
await page.check('#f-rotate');
await page.click('#btn-final-back');
await page.waitForSelector('#screen-library:not([hidden])');
await page.click('#list .row');
await page.waitForSelector('#screen-final:not([hidden])');
const rotateAfter = await page.evaluate(() => ({ checked: document.getElementById('f-rotate').checked, landscape: document.getElementById('final-img').classList.contains('landscape'), stored: localStorage.getItem('card_display.direction') }));
check('final preview stays pixelated', rotateBefore.rendering === 'pixelated', rotateBefore.rendering);
check('images go out upright by default', !rotateBefore.checked, JSON.stringify(rotateBefore));
check('turning Rotate 90° on is remembered', rotateAfter.checked && rotateAfter.landscape && rotateAfter.stored === '"sideways"', JSON.stringify(rotateAfter));
await page.click('#btn-final-back');
await page.waitForSelector('#screen-library:not([hidden])');

// Review with a second photo, then the first export asks which way the display is set.
const shots = await page.evaluate(async () => {
  const out = {};
  for (const [name, options] of Object.entries({ first: { spot: [0.7, 0.8] }, second: { spot: [0.25, 0.3], deg: -4 }, stranger: { other: true } })) {
    const blob = await new Promise(r => window.__shoot(options).photo.toBlob(r, 'image/png'));
    out[name] = Array.from(new Uint8Array(await blob.arrayBuffer()));
  }
  return out;
});
for (const [name, bytes] of Object.entries(shots)) await writeFile(resolve(outDir, `light-${name}.png`), Buffer.from(bytes));
const preview = () => page.evaluate(() => document.getElementById('review-canvas').toDataURL());
const addSecond = async name => {
  await page.click('#btn-second');
  await page.waitForSelector('#screen-camera:not([hidden])');
  await page.setInputFiles('#file-library', resolve(outDir, `light-${name}.png`));
  await page.waitForSelector('#screen-review:not([hidden])', { timeout: 15000 });
};
await page.evaluate(() => localStorage.removeItem('card_display.direction'));
await page.click('#btn-scan');
await page.click('#btn-sheet-continue');
await page.waitForSelector('#screen-camera:not([hidden])');
await page.setInputFiles('#file-library', resolve(outDir, 'light-first.png'));
await page.waitForSelector('#screen-review:not([hidden])', { timeout: 15000 });
const onePhoto = await preview();
check('review names the glare and offers a second photo', /Glare on the bottom right/.test(await page.textContent('#review-warn')) && await page.isVisible('#btn-second'), await page.textContent('#review-warn'));
await page.fill('#f-name', 'Glare Test');
await page.click('#btn-second');
await page.waitForSelector('#screen-camera:not([hidden])');
await page.click('#btn-back');
check('calling off the second photo keeps the review', await page.isVisible('#screen-review') && await preview() === onePhoto && await page.inputValue('#f-name') === 'Glare Test');
await addSecond('stranger');
await page.waitForFunction(() => /does not line up/.test(document.getElementById('toast').textContent), null, { timeout: 15000 });
check('a second photo of another card is refused', await preview() === onePhoto);
await addSecond('second');
await page.waitForFunction(() => /filled in from the second/.test(document.getElementById('second-note').textContent), null, { timeout: 15000 });
check('a second photo removes the glare and the warning', await preview() !== onePhoto && await page.isHidden('#review-warn'));
await page.screenshot({ path: resolve(outDir, 'review-second.png'), fullPage: true });
await page.click('#btn-second');
check('going back to one photo restores it', await preview() === onePhoto);
await page.click('#btn-confirm');
await page.waitForSelector('#screen-final:not([hidden])', { timeout: 10000 });
await page.click('#btn-download');
check('the first export asks which way the display is set', await page.isVisible('#direction-ask'));
await page.screenshot({ path: resolve(outDir, 'final-direction.png'), fullPage: true });
const [uprightExport] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#btn-upright')]);
check('upright export is sent as is and not asked again', uprightExport.suggestedFilename() === 'Glare_Test_card_display.png' && await page.isHidden('#direction-ask'), uprightExport.suggestedFilename());
const [again] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#btn-download')]);
check('the next export goes straight out', again.suggestedFilename() === 'Glare_Test_card_display.png');
await page.click('#btn-final-back');
await page.waitForSelector('#screen-library:not([hidden])');

const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
check('no horizontal overflow at 400px', !overflow);
check('no page errors', errors.length === 0, errors.join(' | '));

await browser.close();
server.close();
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nAll checks passed');
process.exit(failures.length ? 1 : 0);
